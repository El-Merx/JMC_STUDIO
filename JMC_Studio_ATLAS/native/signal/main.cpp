// JMC SIGNAL CORE engine: device discovery + multichannel capture-to-disk with a lock-free ring.
//   jmc-signal-engine devices
//   jmc-signal-engine record --backend synthetic|wasapi-shared|wasapi-exclusive|asio --out-dir D [--arm 0,1,..] [--duration S] ...
//   jmc-signal-engine version
// The "synthetic" backend is an honest test source (unique sine per channel) that exercises the same ring/writer path
// as hardware; it is never reported as a physical device.
#include "capture.h"
#include "ring.h"
#include "wavstream.h"
#include "duplex_exchange.h"
#include "duplex_wake.h"

#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <limits>
#include <map>
#include <sstream>
#include <thread>

#if defined(_WIN32)
#include <fcntl.h>
#include <io.h>
#else
#include <dirent.h>
#include <fstream>
#endif

using jmc::JsonValue;
using namespace jmcsig;

static std::map<std::string, std::string> g_args;
static void parseArgs(int argc, char** argv, int from) {
    for (int i = from; i < argc; ++i) {
        std::string a = argv[i];
        if (a.rfind("--", 0) != 0) continue;
        std::string k = a.substr(2);
        auto eq = k.find('=');
        if (eq != std::string::npos) g_args[k.substr(0, eq)] = k.substr(eq + 1);
        else if (i + 1 < argc && std::string(argv[i + 1]).rfind("--", 0) != 0) g_args[k] = argv[++i];
        else g_args[k] = "1";
    }
}
static std::string arg(const std::string& k, const std::string& d = "") { auto it = g_args.find(k); return it == g_args.end() ? d : it->second; }
static double argNum(const std::string& k, double d) { auto it = g_args.find(k); return it == g_args.end() ? d : std::atof(it->second.c_str()); }

static void emitLine(JsonValue v) {
    std::string s = v.dump();
    std::fwrite(s.data(), 1, s.size(), stdout);
    std::fputc('\n', stdout);
    std::fflush(stdout);
}
static int fail(const std::string& e, int code = 1) {
    JsonValue o = JsonValue::makeObject();
    o.set("ok", JsonValue::makeBool(false));
    o.set("error", JsonValue::makeString(e));
    emitLine(std::move(o));
    return code;
}

// ---------------------------------------------------------------- synthetic source
class SyntheticCapture : public ICapture {
public:
    bool open(const CaptureConfig& cfg, std::string&) override {
        cfg_ = cfg;
        if (cfg_.channels == 0) cfg_.channels = 18;  // UMC1820-shaped virtual interface
        return true;
    }
    bool start(CaptureCallback cb, std::string&) override {
        running_ = true;
        thread_ = std::thread([this, cb] {
            const size_t block = cfg_.bufferFrames ? cfg_.bufferFrames : 256;
            std::vector<float> buf(block * cfg_.channels);
            uint64_t n = 0;
            auto t0 = std::chrono::steady_clock::now();
            while (running_) {
                for (size_t i = 0; i < block; ++i)
                    for (uint32_t c = 0; c < cfg_.channels; ++c)
                        buf[i * cfg_.channels + c] = static_cast<float>((0.1 + 0.04 * c) * std::sin(2.0 * M_PI * frequency(c) * static_cast<double>(n + i) / cfg_.sampleRate));
                cb(buf.data(), block, cfg_.channels);
                n += block;
                if (realtime) {
                    auto due = t0 + std::chrono::microseconds(static_cast<long long>(1e6 * static_cast<double>(n) / cfg_.sampleRate));
                    std::this_thread::sleep_until(due);
                } else if ((n / block) % 64 == 0) {
                    std::this_thread::yield();
                }
            }
        });
        return true;
    }
    void stop() override {
        running_ = false;
        if (thread_.joinable()) thread_.join();
    }
    uint32_t sampleRate() const override { return cfg_.sampleRate; }
    uint32_t channels() const override { return cfg_.channels; }
    uint32_t latencyFrames() const override { return cfg_.bufferFrames; }
    uint32_t bufferFrames() const override { return cfg_.bufferFrames; }
    uint32_t outputChannels() const override { return cfg_.outputChannels; }
    uint32_t availableOutputChannels() const override { return 2; }
    int32_t inputLatencyFrames() const override { return static_cast<int32_t>(cfg_.bufferFrames); }
    int32_t outputLatencyFrames() const override { return cfg_.outputChannels ? static_cast<int32_t>(cfg_.bufferFrames) : -1; }
    bool startDuplex(DuplexCallback cb, std::string& err) override {
        if (!cb || cfg_.outputChannels != 2 || cfg_.outputFirst != 0 || running_) { err = "Fixture duplex requiere salida 1/2"; return false; }
        const size_t block = cfg_.bufferFrames;
        if (!block || !cfg_.sampleRate) { err = "Fixture duplex sin formato"; return false; }
        running_ = true;
        thread_ = std::thread([this, cb, block] {
            std::vector<float> input(block * cfg_.channels), output(block * cfg_.outputChannels);
            uint64_t n = 0;
            const auto t0 = std::chrono::steady_clock::now();
            while (running_) {
                for (size_t i = 0; i < block; ++i)
                    for (uint32_t c = 0; c < cfg_.channels; ++c)
                        input[i * cfg_.channels + c] = static_cast<float>((0.1 + 0.04 * c) * std::sin(2.0 * M_PI * frequency(c) * static_cast<double>(n + i) / cfg_.sampleRate));
                cb(input.data(), output.data(), block, cfg_.channels, cfg_.outputChannels, n);
                n += block;
                const auto due = t0 + std::chrono::microseconds(static_cast<long long>(1e6 * static_cast<double>(n) / cfg_.sampleRate));
                std::this_thread::sleep_until(due);
            }
        });
        return true;
    }
    std::string backendName() const override { return "synthetic"; }
    static double frequency(uint32_t c) { return 110.0 * (c + 1); }
    bool realtime = false;

private:
    CaptureConfig cfg_;
    std::atomic<bool> running_{false};
    std::thread thread_;
};

// ---------------------------------------------------------------- devices
#if !defined(_WIN32)
static void enumerateLinuxDevices(JsonValue& root) {
    JsonValue arr = JsonValue::makeArray();
    std::ifstream cards("/proc/asound/cards");
    std::string line;
    while (std::getline(cards, line)) {
        // " 0 [PCH            ]: HDA-Intel - HDA Intel PCH"
        if (line.size() > 2 && std::isdigit(static_cast<unsigned char>(line[1])) ) {
            JsonValue d = JsonValue::makeObject();
            d.set("backend", JsonValue::makeString("alsa"));
            d.set("name", JsonValue::makeString(line));
            d.set("physical", JsonValue::makeBool(true));
            arr.push(std::move(d));
        }
    }
    JsonValue v = JsonValue::makeObject();
    v.set("backend", JsonValue::makeString("synthetic"));
    v.set("name", JsonValue::makeString("JMC Virtual 18-channel test interface (simulated, not hardware)"));
    v.set("physical", JsonValue::makeBool(false));
    v.set("inputChannels", JsonValue::makeInt(18));
    arr.push(std::move(v));
    root.set("devices", std::move(arr));
}
#endif

static int cmdDevices() {
    JsonValue o = JsonValue::makeObject();
    o.set("ok", JsonValue::makeBool(true));
#if defined(_WIN32)
    o.set("platform", JsonValue::makeString("windows"));
    enumerateWindowsDevices(o);
#else
    o.set("platform", JsonValue::makeString("linux"));
    enumerateLinuxDevices(o);
#endif
    emitLine(std::move(o));
    return 0;
}

// ---------------------------------------------------------------- record
static std::vector<uint32_t> parseList(const std::string& s) {
    std::vector<uint32_t> out;
    std::stringstream ss(s);
    std::string tok;
    while (std::getline(ss, tok, ',')) if (!tok.empty()) out.push_back(static_cast<uint32_t>(std::strtoul(tok.c_str(), nullptr, 10)));
    return out;
}

static int cmdRecord() {
    std::string backend = arg("backend", "synthetic");
    std::string outDir = arg("out-dir");
    if (outDir.empty()) return fail("--out-dir requerido");
    std::string prefix = arg("prefix", "take");
    bool pcm24 = arg("format", "float32") == "pcm24";

    CaptureConfig cfg;
    cfg.deviceId = arg("device");
    cfg.sampleRate = static_cast<uint32_t>(argNum("rate", 48000));
    cfg.channels = static_cast<uint32_t>(argNum("device-channels", backend == "synthetic" ? 18 : 0));
    cfg.bufferFrames = static_cast<uint32_t>(argNum("block", 256));
    cfg.exclusive = backend == "wasapi-exclusive";

    std::unique_ptr<ICapture> cap;
    SyntheticCapture* synth = nullptr;
    if (backend == "synthetic") {
        auto s = std::make_unique<SyntheticCapture>();
        s->realtime = arg("realtime") == "1";
        synth = s.get();
        cap = std::move(s);
    }
#if defined(_WIN32)
    else if (backend == "wasapi-shared" || backend == "wasapi-exclusive") cap = makeWasapiCapture();
    else if (backend == "asio") cap = makeAsioCapture();
#endif
    if (!cap) return fail("backend no disponible en esta plataforma: " + backend);
    (void)synth;
    std::string err;
    if (!cap->open(cfg, err)) return fail(err);

    std::vector<uint32_t> arm = parseList(arg("arm"));
    if (arm.empty()) for (uint32_t c = 0; c < cap->channels(); ++c) arm.push_back(c);
    for (uint32_t c : arm) if (c >= cap->channels()) return fail("canal armado fuera de rango: " + std::to_string(c));

    std::error_code dirError;
    std::filesystem::create_directories(std::filesystem::u8path(outDir), dirError);
    if (dirError) return fail("no se pudo crear directorio de captura");
    const double duration = argNum("duration", 0);
    const uint64_t maxFrames = (uint64_t(UINT32_MAX) - 37) / (pcm24 ? 3u : 4u);
    if (!std::isfinite(duration) || duration < 0 || duration * cap->sampleRate() > maxFrames) return fail("duracion fuera de rango WAV");
    const uint64_t targetFrames = duration > 0 ? std::max<uint64_t>(1, static_cast<uint64_t>(std::llround(duration * cap->sampleRate()))) : maxFrames;
    const bool offlineSynthetic = synth && !synth->realtime;

    const size_t A = arm.size();
    std::vector<WavStreamWriter> writers(A);
    std::vector<std::string> paths(A);
    for (size_t i = 0; i < A; ++i) {
        char name[64];
        std::snprintf(name, sizeof(name), "%s_ch%02u.wav", prefix.c_str(), arm[i] + 1);
        paths[i] = outDir + "/" + name;
        if (!writers[i].open(paths[i], cap->sampleRate(), pcm24)) return fail("no se pudo crear " + paths[i]);
    }

    SpscRing ring(static_cast<size_t>(argNum("ring-sec", 2.0) * cap->sampleRate()), A);
    std::atomic<uint64_t> overrunFrames{0}, capturedFrames{0};
    std::vector<float> scratch(65536 * A);
    std::atomic<bool> stopWriter{false}, writerFailed{false};
    std::vector<double> peaks(A, 0.0), sumSq(A, 0.0);
    std::atomic<uint64_t> writtenFrames{0};
    const long long stallMs = static_cast<long long>(argNum("stall-ms", 0));
    const double stallAtSec = argNum("stall-at-sec", 0.5);

    std::thread writer([&] {
        std::vector<float> in(4096 * A), mono(4096);
        bool stalled = false;
        while (true) {
            size_t n = ring.read(in.data(), 4096);
            if (n == 0) {
                if (stopWriter.load() && ring.readableFrames() == 0) break;
                std::this_thread::sleep_for(std::chrono::milliseconds(2));
                continue;
            }
            if (stallMs > 0 && !stalled && static_cast<double>(writtenFrames.load()) / cap->sampleRate() >= stallAtSec) {
                stalled = true;
                std::this_thread::sleep_for(std::chrono::milliseconds(stallMs));
            }
            for (size_t c = 0; c < A; ++c) {
                for (size_t i = 0; i < n; ++i) {
                    float v = in[i * A + c];
                    mono[i] = v;
                    double a = std::fabs(static_cast<double>(v));
                    if (a > peaks[c]) peaks[c] = a;
                    sumSq[c] += static_cast<double>(v) * v;
                }
                if (!writers[c].write(mono.data(), n)) { writerFailed = true; break; }
            }
            if (writerFailed) break;
            writtenFrames += n;
        }
    });

    const uint32_t devCh = cap->channels();
    auto cb = [&](const float* in, size_t frames, size_t channels) {
        // Physical and realtime capture never wait for disk. Only the offline QA generator
        // can yield until space is available, since it has no hardware clock or deadlines.
        const uint64_t already = capturedFrames.load();
        if (writerFailed || already >= targetFrames) return;
        frames = static_cast<size_t>(std::min<uint64_t>(frames,targetFrames-already));
        size_t done = 0;
        while (done < frames) {
            size_t take = std::min<size_t>(frames - done, 65536);
            for (size_t i = 0; i < take; ++i)
                for (size_t c = 0; c < A; ++c) scratch[i * A + c] = in[(done + i) * channels + arm[c]];
            size_t w = ring.write(scratch.data(), take);
            if (offlineSynthetic) {
                while (w < take && !writerFailed) {
                    std::this_thread::sleep_for(std::chrono::microseconds(200));
                    w += ring.write(scratch.data()+w*A,take-w);
                }
            }
            if (w < take) overrunFrames += take - w;
            done += take;
        }
        capturedFrames += frames;
    };
    (void)devCh;
    if (!cap->start(cb, err)) { stopWriter = true; writer.join(); return fail(err); }

    JsonValue st = JsonValue::makeObject();
    st.set("ok", JsonValue::makeBool(true));
    st.set("event", JsonValue::makeString("started"));
    st.set("backend", JsonValue::makeString(cap->backendName()));
    st.set("sampleRate", JsonValue::makeInt(cap->sampleRate()));
    st.set("deviceChannels", JsonValue::makeInt(cap->channels()));
    st.set("armedChannels", JsonValue::makeInt(static_cast<int64_t>(A)));
    st.set("latencyFrames", JsonValue::makeInt(cap->latencyFrames()));
    st.set("requestedSampleRate", JsonValue::makeInt(cfg.sampleRate));
    st.set("requestedBlockFrames", JsonValue::makeInt(cfg.bufferFrames));
    st.set("blockFrames", JsonValue::makeInt(cap->bufferFrames()));
    st.set("inputLatencyFrames", JsonValue::makeInt(cap->inputLatencyFrames()));
    st.set("outputChannels", JsonValue::makeInt(cap->outputChannels()));
    emitLine(std::move(st));

    std::atomic<bool> stopRequested{false};
    std::thread stdinWatcher([&] {
        char line[64];
        while (std::fgets(line, sizeof(line), stdin)) {
            if (std::strncmp(line, "stop", 4) == 0) break;
        }
        stopRequested = true;
    });
    stdinWatcher.detach();

    auto t0 = std::chrono::steady_clock::now();
    auto lastProgress = t0;
    while (!stopRequested && !cap->needsReopen() && !writerFailed && capturedFrames.load() < targetFrames) {
        cap->serviceEvents();
        std::this_thread::sleep_for(std::chrono::milliseconds(10));
        auto now = std::chrono::steady_clock::now();
        double el = std::chrono::duration<double>(now - t0).count();
        if (capturedFrames.load() >= targetFrames) break;
        if (arg("progress", "1") == "1" && now - lastProgress > std::chrono::milliseconds(500)) {
            lastProgress = now;
            JsonValue p = JsonValue::makeObject();
            p.set("event", JsonValue::makeString("progress"));
            p.set("elapsedSec", JsonValue::makeNumber(el));
            p.set("capturedFrames", JsonValue::makeInt(static_cast<int64_t>(capturedFrames.load())));
            p.set("overrunFrames", JsonValue::makeInt(static_cast<int64_t>(overrunFrames.load())));
            p.set("ringFill", JsonValue::makeNumber(static_cast<double>(ring.readableFrames()) / static_cast<double>(ring.capacityFrames())));
            emitLine(std::move(p));
        }
    }
    cap->stop();
    stopWriter = true;
    writer.join();

    JsonValue files = JsonValue::makeArray();
    bool allOk = !writerFailed && !cap->needsReopen();
    for (size_t i = 0; i < A; ++i) {
        uint64_t fr = writers[i].frames();
        allOk = writers[i].close() && allOk;
        JsonValue f = JsonValue::makeObject();
        f.set("channel", JsonValue::makeInt(arm[i]));
        f.set("path", JsonValue::makeString(paths[i]));
        f.set("frames", JsonValue::makeInt(static_cast<int64_t>(fr)));
        f.set("peak", JsonValue::makeNumber(peaks[i]));
        f.set("rms", JsonValue::makeNumber(fr ? std::sqrt(sumSq[i] / static_cast<double>(fr)) : 0.0));
        files.push(std::move(f));
    }
    JsonValue o = JsonValue::makeObject();
    o.set("ok", JsonValue::makeBool(allOk));
    o.set("event", JsonValue::makeString("done"));
    o.set("backend", JsonValue::makeString(cap->backendName()));
    o.set("sampleRate", JsonValue::makeInt(cap->sampleRate()));
    o.set("capturedFrames", JsonValue::makeInt(static_cast<int64_t>(capturedFrames.load())));
    o.set("writtenFrames", JsonValue::makeInt(static_cast<int64_t>(writtenFrames.load())));
    o.set("overrunFrames", JsonValue::makeInt(static_cast<int64_t>(overrunFrames.load())));
    o.set("deviceXruns", JsonValue::makeInt(static_cast<int64_t>(cap->deviceXruns.load())));
    o.set("interrupted", JsonValue::makeBool(cap->needsReopen() || writerFailed));
    if (writerFailed) o.set("error", JsonValue::makeString("fallo de escritura WAV"));
    o.set("format", JsonValue::makeString(pcm24 ? "pcm24" : "float32"));
    o.set("files", std::move(files));
    emitLine(std::move(o));
    std::fflush(stdout);
    cap.reset(); // release driver even though the stdin watcher is still blocked
    std::_Exit(allOk ? 0 : 2);  // stdin watcher thread may still be blocked in fgets
}

// Experimental duplex transport: one native driver clock, binary float32 blocks on stdout/stdin.
// The callback only touches preallocated queues. JSON lifecycle/telemetry uses stderr.
// No direct or automatic input monitoring. Without a matching render block, hardware output is silent.
static void duplexStatus(JsonValue value) {
    const auto line = value.dump();
    std::fwrite(line.data(), 1, line.size(), stderr); std::fputc('\n', stderr); std::fflush(stderr);
}
static int duplexFail(const std::string& message) {
    auto o = JsonValue::makeObject(); o.set("ok", JsonValue::makeBool(false));
    o.set("event", JsonValue::makeString("error")); o.set("error", JsonValue::makeString(message));
    duplexStatus(std::move(o)); return 1;
}
static int cmdDuplexStream() {
    const auto backend = arg("backend", "asio");
    CaptureConfig cfg;
    cfg.deviceId = arg("device");
    const double rate = argNum("rate", 48000), block = argNum("block", 256),
                 inputs = argNum("device-channels", backend == "synthetic" ? 2 : 0),
                 first = argNum("output-first", 0);
    auto integral = [](double x, double min, double max) { return std::isfinite(x) && x >= min && x <= max && std::floor(x) == x; };
    if (!integral(rate, 8000, 384000) || !integral(block, 16, 32768) ||
        !integral(inputs, 0, 64) || !integral(first, 0, 254)) return duplexFail("Configuracion duplex fuera de rango");
    cfg.sampleRate = static_cast<uint32_t>(rate); cfg.bufferFrames = static_cast<uint32_t>(block);
    cfg.channels = static_cast<uint32_t>(inputs); cfg.outputFirst = static_cast<uint32_t>(first); cfg.outputChannels = 2;
    std::unique_ptr<ICapture> cap;
    if (backend == "synthetic") cap = std::make_unique<SyntheticCapture>();
#if defined(_WIN32)
    else if (backend == "asio") cap = makeAsioCapture();
#endif
    if (!cap) return duplexFail("Backend duplex no disponible: " + backend);
    std::string err;
    if (!cap->open(cfg, err)) return duplexFail(err);
    const auto frames = cap->bufferFrames(), inCh = cap->channels(), outCh = cap->outputChannels();
    if (!frames || frames > 32768 || !inCh || inCh > 64 || outCh != 2) return duplexFail("Formato duplex negociado no soportado");
    DuplexWake wake;
    if (!wake.valid()) return duplexFail("No se pudo crear evento de audio");
    ScopedDuplexTimer timer;
    DuplexExchange exchange(frames, inCh, outCh);
    std::vector<float> readBuffer(static_cast<size_t>(frames) * outCh);
    std::vector<float> writeBuffer(static_cast<size_t>(frames) * inCh);
    std::atomic<bool> stop{false}, invalidPacket{false};
#if defined(_WIN32)
    _setmode(_fileno(stdin), _O_BINARY);
#endif
    if (!cap->startDuplex([&](const float* in, float* out, size_t n, size_t inputs, size_t outputs, uint64_t position) {
        exchange.process(in, out, n, inputs, outputs, position);
        wake.notify();
    }, err)) return duplexFail(err);

    auto ready = JsonValue::makeObject();
    ready.set("ok", JsonValue::makeBool(true)); ready.set("event", JsonValue::makeString("ready"));
    ready.set("backend", JsonValue::makeString(cap->backendName()));
    ready.set("physical", JsonValue::makeBool(backend != "synthetic"));
    ready.set("sampleRate", JsonValue::makeInt(cap->sampleRate()));
    ready.set("blockFrames", JsonValue::makeInt(frames)); ready.set("inputChannels", JsonValue::makeInt(inCh));
    ready.set("outputChannels", JsonValue::makeInt(outCh)); ready.set("outputFirst", JsonValue::makeInt(cfg.outputFirst));
    ready.set("requestedSampleRate", JsonValue::makeInt(cfg.sampleRate)); ready.set("requestedBlockFrames", JsonValue::makeInt(cfg.bufferFrames));
    ready.set("availableInputChannels", JsonValue::makeInt(cap->availableInputChannels()));
    ready.set("availableOutputChannels", JsonValue::makeInt(cap->availableOutputChannels()));
    ready.set("inputLatencyFrames", JsonValue::makeInt(cap->inputLatencyFrames()));
    ready.set("outputLatencyFrames", JsonValue::makeInt(cap->outputLatencyFrames()));
    ready.set("timerResolution1ms", JsonValue::makeBool(timer.active()));
    duplexStatus(std::move(ready));

    std::thread reader([&] {
        uint8_t header[duplexHeaderBytes];
        while (!stop) {
            const auto got = std::fread(header, 1, sizeof(header), stdin);
            if (got == 0) break; // clean EOF means stop
            if (got != sizeof(header) || !validDuplexHeader(header, frames, outCh) ||
                std::fread(readBuffer.data(), sizeof(float), readBuffer.size(), stdin) != readBuffer.size()) {
                invalidPacket = true; break;
            }
            exchange.submitOutput(get64(header + 16), readBuffer.data());
        }
        stop = true;
        wake.notify();
    });
    reader.detach(); // explicit process termination below, after stopping and releasing the driver
    bool outputFailed = false;
    while (!stop && !cap->needsReopen()) {
        cap->serviceEvents();
        uint64_t seq = 0;
        if (!exchange.readCapture(seq, writeBuffer.data())) {
            wake.wait();
            continue;
        }
        uint8_t header[duplexHeaderBytes]; encodeDuplexHeader(header, frames, inCh, seq);
        if (std::fwrite(header, 1, sizeof(header), stdout) != sizeof(header) ||
            std::fwrite(writeBuffer.data(), sizeof(float), writeBuffer.size(), stdout) != writeBuffer.size() ||
            std::fflush(stdout) != 0) { outputFailed = true; break; }
    }
    stop = true;
    cap->stop();
    const bool interrupted = cap->needsReopen();
    const bool ok = !invalidPacket && !outputFailed && !interrupted && exchange.formatFaults == 0;
    auto done = JsonValue::makeObject();
    done.set("ok", JsonValue::makeBool(ok)); done.set("event", JsonValue::makeString("done"));
    done.set("interrupted", JsonValue::makeBool(interrupted));
    done.set("invalidPacket", JsonValue::makeBool(invalidPacket));
    done.set("outputFailed", JsonValue::makeBool(outputFailed));
    done.set("deviceXruns", JsonValue::makeInt(static_cast<int64_t>(cap->deviceXruns.load())));
    auto metric = [&](const char* name, const std::atomic<uint64_t>& n) { done.set(name, JsonValue::makeInt(static_cast<int64_t>(n.load()))); };
    metric("callbackBlocks", exchange.callbackBlocks); metric("renderedBlocks", exchange.renderedBlocks);
    metric("silentBlocks", exchange.silentBlocks); metric("captureDrops", exchange.captureDrops);
    metric("outputDrops", exchange.outputDrops); metric("lateOutput", exchange.lateOutput);
    metric("rejectedOutput", exchange.rejectedOutput); metric("formatFaults", exchange.formatFaults);
    metric("audibleLeftBlocks", exchange.audibleLeftBlocks); metric("audibleRightBlocks", exchange.audibleRightBlocks);
    duplexStatus(std::move(done));
    cap.reset();
    timer.release();
    std::_Exit(ok ? 0 : 2);
}

int main(int argc, char** argv) {
#if defined(_WIN32)
    _setmode(_fileno(stdout), _O_BINARY);
#endif
    if (argc < 2) return fail("uso: jmc-signal-engine <devices|record|duplex-stream|version>");
    std::string cmd = argv[1];
    parseArgs(argc, argv, 2);
    if (cmd == "devices" || cmd == "enumerate") return cmdDevices();
    if (cmd == "record") return cmdRecord();
    if (cmd == "duplex-stream") return cmdDuplexStream();
    if (cmd == "version" || cmd == "--version") {
        JsonValue o = JsonValue::makeObject();
        o.set("ok", JsonValue::makeBool(true));
        o.set("name", JsonValue::makeString("jmc-signal-engine"));
        o.set("version", JsonValue::makeString("3.2.0"));
#if defined(_WIN32)
        o.set("platform", JsonValue::makeString("windows"));
        o.set("backends", JsonValue::makeString("wasapi-shared,wasapi-exclusive,asio,synthetic"));
#else
        o.set("platform", JsonValue::makeString("linux"));
        o.set("backends", JsonValue::makeString("synthetic"));
#endif
        emitLine(std::move(o));
        return 0;
    }
    return fail("comando desconocido: " + cmd);
}
