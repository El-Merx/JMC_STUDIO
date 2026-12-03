// JMC SIGNAL CORE engine: device discovery + multichannel capture-to-disk + FULL-DUPLEX BIDIRECTIONAL AUDIO CORE.
//   jmc-signal-engine devices
//   jmc-signal-engine record --backend synthetic|wasapi-shared|wasapi-exclusive|asio --out-dir D [--arm 0,1,..] [--duration S] ...
//   jmc-signal-engine duplex --backend synthetic|wasapi-shared|wasapi-exclusive|asio [--device ID] [--out-device ID] [--rate 48000] [--block 128] [--out-pair 0,1]
//   jmc-signal-engine version
#if defined(_WIN32)
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#include <fcntl.h>
#include <io.h>
#else
#include <arpa/inet.h>
#include <dirent.h>
#include <fstream>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <sys/socket.h>
#include <unistd.h>
#endif

#include "capture.h"
#include "duplex_dsp.h"
#include "ring.h"
#include "wavstream.h"

#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <iostream>
#include <map>
#include <mutex>
#include <sstream>
#include <thread>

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

static std::mutex g_stdoutMtx;
static void emitLine(JsonValue v) {
    std::string s = v.dump();
    std::lock_guard<std::mutex> lk(g_stdoutMtx);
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

// ---------------------------------------------------------------- synthetic capture source
class SyntheticCapture : public ICapture {
public:
    bool open(const CaptureConfig& cfg, std::string&) override {
        cfg_ = cfg;
        if (cfg_.channels == 0) cfg_.channels = 18;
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
                        buf[i * cfg_.channels + c] = static_cast<float>((0.1 + 0.04 * c) * std::sin(2.0 * kPi * frequency(c) * static_cast<double>(n + i) / cfg_.sampleRate));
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
    std::string backendName() const override { return "synthetic"; }
    static double frequency(uint32_t c) { return 110.0 * (c + 1); }
    bool realtime = false;

private:
    CaptureConfig cfg_;
    std::atomic<bool> running_{false};
    std::thread thread_;
};

// ---------------------------------------------------------------- synthetic full-duplex source (deterministic QA/CI)
class SyntheticDuplex : public IDuplexAudio {
public:
    bool realtime = true;
    int loopbackDelaySamples = 0; // when >0, feeds Out 0 back into In 0 delayed by N samples for loopback calibration tests
    double ch0Freq = 440.0;
    double ch1Freq = 880.0;
    float ch0Amp = 0.5f;
    float ch1Amp = 0.5f;

    bool open(const DuplexConfig& cfg, DuplexInfo& outInfo, std::string&) override {
        cfg_ = cfg;
        uint32_t nIn = cfg.maxInputChannels ? std::min<uint32_t>(cfg.maxInputChannels, 32) : 18;
        uint32_t nOut = cfg.maxOutputChannels ? std::min<uint32_t>(cfg.maxOutputChannels, 16) : 2;
        info_ = {};
        info_.backend = "synthetic";
        info_.requestedDevice = cfg.inputDeviceId.empty() ? "synthetic-duplex" : cfg.inputDeviceId;
        info_.openedDevice = "JMC Synthetic Full-Duplex 18x2 (QA Fixture, not hardware)";
        info_.openedOutputDevice = info_.openedDevice;
        info_.requestedSampleRate = cfg.sampleRate;
        info_.effectiveSampleRate = cfg.sampleRate;
        info_.requestedBuffer = cfg.bufferFrames;
        info_.effectiveBuffer = cfg.bufferFrames ? cfg.bufferFrames : 128;
        info_.minBuffer = 32;
        info_.maxBuffer = 2048;
        info_.preferredBuffer = 128;
        info_.bufferGranularity = -1;
        info_.inputChannels = nIn;
        info_.outputChannels = nOut;
        info_.inputLatencyFrames = info_.effectiveBuffer;
        info_.outputLatencyFrames = info_.effectiveBuffer;
        for (uint32_t c = 0; c < nIn; ++c) info_.inputChannelNames.push_back("Synth In " + std::to_string(c + 1));
        for (uint32_t c = 0; c < nOut; ++c) info_.outputChannelNames.push_back("Synth Out " + std::to_string(c + 1));
        outInfo = info_;
        return true;
    }

    bool start(DuplexCallback cb, std::string&) override {
        running_ = true;
        thread_ = std::thread([this, cb] {
            const size_t block = info_.effectiveBuffer;
            const size_t nIn = info_.inputChannels;
            const size_t nOut = info_.outputChannels;
            std::vector<float> inBuf(block * nIn, 0.0f);
            std::vector<float> outBuf(block * nOut, 0.0f);
            std::vector<float> lbDelay(static_cast<size_t>(std::max(1, loopbackDelaySamples + 1)), 0.0f);
            size_t lbPos = 0;
            uint64_t total = 0;
            auto t0 = std::chrono::steady_clock::now();
            while (running_) {
                for (size_t i = 0; i < block; ++i) {
                    const double t = static_cast<double>(total + i) / info_.effectiveSampleRate;
                    for (size_t c = 0; c < nIn; ++c) {
                        float v = 0.0f;
                        if (loopbackDelaySamples > 0 && c == 0) {
                            v = lbDelay[lbPos];
                        } else if (c == 0) {
                            v = static_cast<float>(ch0Amp * std::sin(2.0 * kPi * ch0Freq * t));
                        } else if (c == 1) {
                            v = static_cast<float>(ch1Amp * std::sin(2.0 * kPi * ch1Freq * t));
                        } else if (c == 2) {
                            v = static_cast<float>(0.45 * std::sin(2.0 * kPi * 660.0 * t));
                        } else if (c == 3) {
                            // Periodic impulse every 4096 samples for channel isolation & timing tests
                            v = ((total + i) % 4096 == 0) ? 0.8f : 0.0f;
                        } else {
                            v = static_cast<float>(0.25 * std::sin(2.0 * kPi * (110.0 * (c + 1)) * t));
                        }
                        inBuf[i * nIn + c] = v;
                    }
                    if (loopbackDelaySamples > 0) {
                        // Delay line advanced after callback fills outBuf below
                        lbPos = (lbPos + 1) % lbDelay.size();
                    }
                }
                if (loopbackDelaySamples > 0) {
                    // Rewind lbPos for the block so read/write align sample-accurately
                    lbPos = (lbPos + lbDelay.size() - (block % lbDelay.size())) % lbDelay.size();
                }
                absSamplePos.store(total, std::memory_order_release);
                cb(inBuf.data(), outBuf.data(), block, nIn, nOut);
                if (loopbackDelaySamples > 0 && nOut > 0) {
                    for (size_t i = 0; i < block; ++i) {
                        size_t writeIdx = (lbPos + static_cast<size_t>(loopbackDelaySamples)) % lbDelay.size();
                        lbDelay[writeIdx] = outBuf[i * nOut];
                        lbPos = (lbPos + 1) % lbDelay.size();
                    }
                }
                total += block;
                if (realtime) {
                    auto due = t0 + std::chrono::microseconds(static_cast<long long>(1e6 * static_cast<double>(total) / info_.effectiveSampleRate));
                    std::this_thread::sleep_until(due);
                } else {
                    std::this_thread::yield();
                }
            }
        });
        return true;
    }

    void stop() override {
        if (running_.exchange(false) && thread_.joinable()) thread_.join();
    }
    const DuplexInfo& info() const override { return info_; }

private:
    DuplexConfig cfg_;
    DuplexInfo info_;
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
        if (line.size() > 2 && std::isdigit(static_cast<unsigned char>(line[1]))) {
            JsonValue d = JsonValue::makeObject();
            d.set("backend", JsonValue::makeString("alsa"));
            d.set("name", JsonValue::makeString(line));
            d.set("physical", JsonValue::makeBool(true));
            arr.push(std::move(d));
        }
    }
    JsonValue v = JsonValue::makeObject();
    v.set("backend", JsonValue::makeString("synthetic"));
    v.set("flow", JsonValue::makeString("duplex"));
    v.set("fullDuplex", JsonValue::makeBool(true));
    v.set("id", JsonValue::makeString("synthetic-duplex"));
    v.set("name", JsonValue::makeString("JMC Virtual 18x2 Full-Duplex test interface (simulated, not hardware)"));
    v.set("physical", JsonValue::makeBool(false));
    v.set("inputChannels", JsonValue::makeInt(18));
    v.set("outputChannels", JsonValue::makeInt(2));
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

// ---------------------------------------------------------------- record (legacy compatible)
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
    if (backend == "synthetic") {
        auto s = std::make_unique<SyntheticCapture>();
        s->realtime = arg("realtime") == "1";
        cap = std::move(s);
    }
#if defined(_WIN32)
    else if (backend == "wasapi-shared" || backend == "wasapi-exclusive") cap = makeWasapiCapture();
    else if (backend == "asio") cap = makeAsioCapture();
#endif
    if (!cap) return fail("backend no disponible en esta plataforma: " + backend);
    std::string err;
    if (!cap->open(cfg, err)) return fail(err);

    std::vector<uint32_t> arm = parseList(arg("arm"));
    if (arm.empty()) for (uint32_t c = 0; c < cap->channels(); ++c) arm.push_back(c);
    for (uint32_t c : arm) if (c >= cap->channels()) return fail("canal armado fuera de rango: " + std::to_string(c));

    std::error_code dirError;
    std::filesystem::create_directories(outDir, dirError);
    if (dirError) return fail("no se pudo crear el directorio: " + dirError.message());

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
    std::atomic<bool> stopWriter{false};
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
                writers[c].write(mono.data(), n);
            }
            writtenFrames += n;
        }
    });

    const bool offlineCapture = backend == "synthetic" && arg("realtime") != "1";
    auto cb = [&](const float* in, size_t frames, size_t channels) {
        size_t done = 0;
        while (done < frames) {
            size_t take = std::min<size_t>(frames - done, 65536);
            if (offlineCapture) {
                take = std::min(take, ring.capacityFrames());
                while (ring.writableFrames() < take)
                    std::this_thread::sleep_for(std::chrono::milliseconds(1));
            }
            for (size_t i = 0; i < take; ++i)
                for (size_t c = 0; c < A; ++c) scratch[i * A + c] = in[(done + i) * channels + arm[c]];
            size_t w = ring.write(scratch.data(), take);
            if (w < take) overrunFrames += take - w;
            done += take;
        }
        capturedFrames += frames;
    };
    if (!cap->start(cb, err)) { stopWriter = true; writer.join(); return fail(err); }

    JsonValue st = JsonValue::makeObject();
    st.set("ok", JsonValue::makeBool(true));
    st.set("event", JsonValue::makeString("started"));
    st.set("backend", JsonValue::makeString(cap->backendName()));
    st.set("sampleRate", JsonValue::makeInt(cap->sampleRate()));
    st.set("deviceChannels", JsonValue::makeInt(cap->channels()));
    st.set("armedChannels", JsonValue::makeInt(static_cast<int64_t>(A)));
    st.set("latencyFrames", JsonValue::makeInt(cap->latencyFrames()));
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

    const double duration = argNum("duration", 0);
    auto t0 = std::chrono::steady_clock::now();
    auto lastProgress = t0;
    while (!stopRequested) {
        std::this_thread::sleep_for(std::chrono::milliseconds(10));
        auto now = std::chrono::steady_clock::now();
        double el = std::chrono::duration<double>(now - t0).count();
        if (duration > 0 && static_cast<double>(capturedFrames.load()) / cap->sampleRate() >= duration) break;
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
    bool allOk = true;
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
    o.set("format", JsonValue::makeString(pcm24 ? "pcm24" : "float32"));
    o.set("files", std::move(files));
    emitLine(std::move(o));
    std::fflush(stdout);
    std::_Exit(allOk ? 0 : 2);
}

// ---------------------------------------------------------------- local binary PCM socket for VSTi -> ASIO/WASAPI direct injection
#if defined(_WIN32)
using SockT = SOCKET;
constexpr SockT kInvalidSock = INVALID_SOCKET;
static void closeSock(SockT s) { if (s != INVALID_SOCKET) closesocket(s); }
#else
using SockT = int;
constexpr SockT kInvalidSock = -1;
static void closeSock(SockT s) { if (s >= 0) ::close(s); }
#endif

static bool recvExactSock(SockT s, void* dst, size_t n) {
    char* p = static_cast<char*>(dst);
    size_t got = 0;
    while (got < n) {
        int r = static_cast<int>(recv(s, p + got, static_cast<int>(n - got), 0));
        if (r <= 0) return false;
        got += static_cast<size_t>(r);
    }
    return true;
}

static JsonValue duplexInfoToJson(const DuplexInfo& info, int pcmPort, int32_t outL, int32_t outR) {
    JsonValue o = JsonValue::makeObject();
    o.set("backend", JsonValue::makeString(info.backend));
    o.set("requestedDevice", JsonValue::makeString(info.requestedDevice));
    o.set("openedDevice", JsonValue::makeString(info.openedDevice));
    o.set("openedOutputDevice", JsonValue::makeString(info.openedOutputDevice));
    o.set("requestedSampleRate", JsonValue::makeInt(info.requestedSampleRate));
    o.set("effectiveSampleRate", JsonValue::makeInt(info.effectiveSampleRate));
    o.set("requestedBuffer", JsonValue::makeInt(info.requestedBuffer));
    o.set("effectiveBuffer", JsonValue::makeInt(info.effectiveBuffer));
    o.set("minBuffer", JsonValue::makeInt(info.minBuffer));
    o.set("maxBuffer", JsonValue::makeInt(info.maxBuffer));
    o.set("preferredBuffer", JsonValue::makeInt(info.preferredBuffer));
    o.set("bufferGranularity", JsonValue::makeInt(info.bufferGranularity));
    o.set("inputChannels", JsonValue::makeInt(info.inputChannels));
    o.set("outputChannels", JsonValue::makeInt(info.outputChannels));
    o.set("inputLatencyFrames", JsonValue::makeInt(info.inputLatencyFrames));
    o.set("outputLatencyFrames", JsonValue::makeInt(info.outputLatencyFrames));
    o.set("mainOutputPairLeft", JsonValue::makeInt(outL));
    o.set("mainOutputPairRight", JsonValue::makeInt(outR));
    o.set("pcmPort", JsonValue::makeInt(pcmPort));
    o.set("discrepancyReason", JsonValue::makeString(info.discrepancyReason));
    JsonValue inNames = JsonValue::makeArray();
    for (const auto& s : info.inputChannelNames) inNames.push(JsonValue::makeString(s));
    JsonValue outNames = JsonValue::makeArray();
    for (const auto& s : info.outputChannelNames) outNames.push(JsonValue::makeString(s));
    o.set("inputChannelNames", std::move(inNames));
    o.set("outputChannelNames", std::move(outNames));
    return o;
}

// ---------------------------------------------------------------- duplex daemon (ATLAS UNIFIED AUDIO CORE)
static int cmdDuplex() {
#if defined(_WIN32)
    WSADATA wsa = {};
    WSAStartup(MAKEWORD(2, 2), &wsa);
#endif
    std::string backend = arg("backend", "synthetic");
    DuplexConfig cfg;
    cfg.inputDeviceId = arg("device");
    cfg.outputDeviceId = arg("out-device");
    cfg.sampleRate = static_cast<uint32_t>(argNum("rate", 48000));
    cfg.bufferFrames = static_cast<uint32_t>(argNum("block", 128));
    cfg.exclusive = (backend == "wasapi-exclusive");

    std::unique_ptr<IDuplexAudio> dev;
    if (backend == "synthetic") {
        auto s = std::make_unique<SyntheticDuplex>();
        s->realtime = arg("realtime", "1") != "0";
        s->loopbackDelaySamples = static_cast<int>(argNum("synthetic-loopback-delay", 0));
        s->ch0Freq = argNum("ch0-freq", 440.0);
        s->ch1Freq = argNum("ch1-freq", 880.0);
        s->ch0Amp = static_cast<float>(argNum("ch0-amp", 0.5));
        s->ch1Amp = static_cast<float>(argNum("ch1-amp", 0.5));
        dev = std::move(s);
    }
#if defined(_WIN32)
    else if (backend == "asio") dev = makeAsioDuplex();
    else if (backend == "wasapi-exclusive" || backend == "wasapi-shared") dev = makeWasapiDuplex();
#endif
    if (!dev) return fail("Backend duplex no disponible en esta plataforma: " + backend);

    DuplexInfo info;
    std::string err;
    if (!dev->open(cfg, info, err)) return fail(err);

    RealtimeMonitorMixer mixer;
    mixer.reset(static_cast<double>(info.effectiveSampleRate));
    auto outPair = parseList(arg("out-pair", "0,1"));
    int32_t outPairL = outPair.size() >= 1 ? static_cast<int32_t>(outPair[0]) : 0;
    int32_t outPairR = outPair.size() >= 2 ? static_cast<int32_t>(outPair[1]) : (info.outputChannels > 1 ? 1 : 0);
    mixer.outPairL.store(outPairL, std::memory_order_relaxed);
    mixer.outPairR.store(outPairR, std::memory_order_relaxed);

    // Preallocated lock-free ring for incoming VSTi/playback stereo PCM (strictly SPSC: netThread writes, rtCallback reads!)
    const size_t extRingCap = std::max<size_t>(4096, static_cast<size_t>(info.effectiveBuffer) * 8);
    const size_t extMaxQueued = std::max<size_t>(2048, static_cast<size_t>(info.effectiveBuffer) * 6);
    SpscRing extPcmRing(extRingCap, 2);
    std::atomic<uint64_t> extUnderruns{0}, extOverruns{0}, extFramesPushed{0};

    // Multi-track lock-free physical input tap array (ASIO mics -> Node VST3 FX chains e.g. MANTRA, Section 30)
    static constexpr size_t kMaxInputTaps = 8;
    struct InputTapSlot {
        std::unique_ptr<SpscRing> ring;
        std::atomic<bool> enabled{false};
        std::atomic<uint32_t> trackId{0};
        std::atomic<int32_t> chL{0};
        std::atomic<int32_t> chR{1};
        std::atomic<bool> stereo{false};
        std::atomic<bool> monoSum{false};
        std::atomic<bool> invalidChannel{false};
    };
    std::array<InputTapSlot, kMaxInputTaps> tapSlots;
    for (size_t i = 0; i < kMaxInputTaps; ++i) {
        tapSlots[i].ring = std::make_unique<SpscRing>(extRingCap, 2);
    }

    // ASIO/WASAPI hardware clock tick counters (32-byte JMCK packets with sessionId, clockEpoch & 64-bit absSamplePos)
    const uint32_t duplexSessionId = static_cast<uint32_t>(
        std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now().time_since_epoch()).count() & 0x7FFFFFFFu);
    std::atomic<uint32_t> clockSeq{0};
    std::atomic<uint32_t> clockFrames{info.effectiveBuffer};
    std::atomic<uint32_t> clockReadable{0};
    std::atomic<uint64_t> clockAbsSample{0};
    std::atomic<uint32_t> clockEpochAtom{dev->clockEpoch.load(std::memory_order_relaxed)};

    // Optional output dump ring for deterministic automated QA verification (Cases A-I)
    const std::string dumpOutPath = arg("dump-out-wav");
    std::unique_ptr<SpscRing> dumpRing;
    std::atomic<bool> stopDump{false};
    std::thread dumpThread;
    if (!dumpOutPath.empty()) {
        dumpRing = std::make_unique<SpscRing>(65536, 2);
        dumpThread = std::thread([&] {
            std::vector<float> buf(4096 * 2);
            std::vector<float> allL, allR;
            while (true) {
                size_t n = dumpRing->read(buf.data(), 4096);
                if (n == 0) {
                    if (stopDump.load() && dumpRing->readableFrames() == 0) break;
                    std::this_thread::sleep_for(std::chrono::milliseconds(2));
                    continue;
                }
                for (size_t i = 0; i < n; ++i) {
                    allL.push_back(buf[i * 2]);
                    allR.push_back(buf[i * 2 + 1]);
                }
            }
            FILE* f = std::fopen(dumpOutPath.c_str(), "wb");
            if (f) {
                uint32_t totalFr = static_cast<uint32_t>(allL.size());
                uint32_t dataBytes = totalFr * 8;
                uint32_t riffSz = 36 + dataBytes;
                uint16_t fmt = 3, ch = 2, align = 8, bits = 32;
                uint32_t sr = info.effectiveSampleRate, byteRate = sr * 8, fmtSz = 16;
                std::fwrite("RIFF", 1, 4, f); std::fwrite(&riffSz, 4, 1, f);
                std::fwrite("WAVEfmt ", 1, 8, f); std::fwrite(&fmtSz, 4, 1, f);
                std::fwrite(&fmt, 2, 1, f); std::fwrite(&ch, 2, 1, f);
                std::fwrite(&sr, 4, 1, f); std::fwrite(&byteRate, 4, 1, f);
                std::fwrite(&align, 2, 1, f); std::fwrite(&bits, 2, 1, f);
                std::fwrite("data", 1, 4, f); std::fwrite(&dataBytes, 4, 1, f);
                for (uint32_t i = 0; i < totalFr; ++i) {
                    std::fwrite(&allL[i], 4, 1, f);
                    std::fwrite(&allR[i], 4, 1, f);
                }
                std::fclose(f);
            }
        });
    }

    // Hardened live recording state inside the single authoritative full-duplex session (Capture Core Integrity)
    struct LiveRecState {
        std::atomic<bool> active{false};
        std::atomic<bool> inCallback{false};
        std::atomic<bool> stopFlag{false};
        std::atomic<bool> storageError{false};
        std::string format = "float32";
        std::vector<uint32_t> arm;
        std::vector<std::string> paths;
        std::unique_ptr<SpscRing> ring;
        std::vector<float> cbScratch;
        std::thread writerThread;
        std::atomic<int64_t> firstSamplePos{-1};
        std::atomic<int64_t> lastSamplePos{-1};
        std::atomic<uint64_t> receivedFrames{0};
        std::atomic<uint64_t> capturedFrames{0};   // frames actually written to ring
        std::atomic<uint64_t> overrunFrames{0};    // frames dropped due to ring full
        std::atomic<uint64_t> pendingGapPad{0};    // dropped frames to pad with silence in WAV so timeline never shortens
        std::atomic<uint64_t> gapCount{0};
        std::vector<uint64_t> writtenPerCh;
        std::vector<double> peakPerCh;
        std::vector<double> sumSqPerCh;
    };
    LiveRecState liveRec;
    std::mutex recCtrlMtx;

    auto stopLiveRec = [&]() -> JsonValue {
        std::lock_guard<std::mutex> lk(recCtrlMtx);
        JsonValue res = JsonValue::makeObject();
        if (!liveRec.active.load()) {
            res.set("ok", JsonValue::makeBool(true));
            res.set("recording", JsonValue::makeBool(false));
            return res;
        }
        // Safe stop: clear active first, wait for any in-flight RT callback to exit capture section, then signal writer drain
        liveRec.active.store(false, std::memory_order_release);
        for (int spin = 0; spin < 200 && liveRec.inCallback.load(std::memory_order_acquire); ++spin) {
            std::this_thread::sleep_for(std::chrono::milliseconds(1));
        }
        liveRec.stopFlag.store(true, std::memory_order_release);
        if (liveRec.writerThread.joinable()) liveRec.writerThread.join();
        uint64_t minWritten = 0;
        JsonValue files = JsonValue::makeArray();
        for (size_t i = 0; i < liveRec.arm.size(); ++i) {
            uint64_t wf = i < liveRec.writtenPerCh.size() ? liveRec.writtenPerCh[i] : 0;
            if (i == 0 || wf < minWritten) minWritten = wf;
            double pk = i < liveRec.peakPerCh.size() ? liveRec.peakPerCh[i] : 0.0;
            double sq = i < liveRec.sumSqPerCh.size() ? liveRec.sumSqPerCh[i] : 0.0;
            double rmsVal = wf > 0 ? std::sqrt(sq / static_cast<double>(wf)) : 0.0;
            JsonValue f = JsonValue::makeObject();
            f.set("channel", JsonValue::makeInt(liveRec.arm[i]));
            f.set("path", JsonValue::makeString(liveRec.paths[i]));
            f.set("frames", JsonValue::makeInt(static_cast<int64_t>(wf)));
            f.set("peak", JsonValue::makeNumber(pk));
            f.set("rms", JsonValue::makeNumber(rmsVal));
            files.push(std::move(f));
        }
        bool hadStorageErr = liveRec.storageError.load();
        res.set("ok", JsonValue::makeBool(!hadStorageErr));
        if (hadStorageErr) res.set("error", JsonValue::makeString("disk_write_error"));
        res.set("event", JsonValue::makeString("record_done"));
        res.set("backend", JsonValue::makeString(info.backend));
        res.set("sessionId", JsonValue::makeInt(static_cast<int64_t>(duplexSessionId)));
        res.set("clockEpoch", JsonValue::makeInt(static_cast<int64_t>(dev->clockEpoch.load())));
        res.set("sampleRate", JsonValue::makeInt(info.effectiveSampleRate));
        res.set("format", JsonValue::makeString(liveRec.format));
        res.set("firstSamplePos", JsonValue::makeInt(liveRec.firstSamplePos.load()));
        res.set("lastSamplePos", JsonValue::makeInt(liveRec.lastSamplePos.load()));
        res.set("receivedFrames", JsonValue::makeInt(static_cast<int64_t>(liveRec.receivedFrames.load())));
        res.set("capturedFrames", JsonValue::makeInt(static_cast<int64_t>(liveRec.capturedFrames.load())));
        res.set("writtenFrames", JsonValue::makeInt(static_cast<int64_t>(minWritten)));
        res.set("droppedFrames", JsonValue::makeInt(static_cast<int64_t>(liveRec.overrunFrames.load())));
        res.set("overrunFrames", JsonValue::makeInt(static_cast<int64_t>(liveRec.overrunFrames.load())));
        res.set("gapCount", JsonValue::makeInt(static_cast<int64_t>(liveRec.gapCount.load())));
        res.set("deviceXruns", JsonValue::makeInt(static_cast<int64_t>(dev->deviceXruns.load())));
        res.set("storageError", JsonValue::makeBool(hadStorageErr));
        res.set("files", std::move(files));
        return res;
    };

    auto sendExactSock = [](SockT s, const void* src, size_t n) -> bool {
        const char* p = static_cast<const char*>(src);
        size_t done = 0;
        while (done < n) {
#if defined(_WIN32)
            int w = send(s, p + done, static_cast<int>(n - done), 0);
#else
            ssize_t w = send(s, p + done, n - done, MSG_NOSIGNAL);
#endif
            if (w <= 0) return false;
            done += static_cast<size_t>(w);
        }
        return true;
    };

    // Start local-only 127.0.0.1 full-duplex binary TCP socket:
    //   RX (Node -> C++): JMCP [0x50434d4a, frames, f32 L/R interleaved] (VSTi/FX Master -> ASIO output)
    //   TX (C++ -> Node): JMCK [0x4b434d4a, frames, extReadable, seq, sessionId, clockEpoch, absSampleLo, absSampleHi] (32 bytes)
    //                     JMCI [0x49434d4a, trackId, frames, f32 L/R interleaved] (ASIO physical mics -> VST3 FX chains)
    SockT listenSock = socket(AF_INET, SOCK_STREAM, 0);
    int pcmPort = 0;
    std::atomic<bool> stopNet{false};
    std::thread netThread;
    if (listenSock != kInvalidSock) {
        sockaddr_in addr = {};
        addr.sin_family = AF_INET;
        addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        addr.sin_port = 0;
        if (bind(listenSock, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) == 0 && listen(listenSock, 2) == 0) {
            socklen_t alen = sizeof(addr);
            if (getsockname(listenSock, reinterpret_cast<sockaddr*>(&addr), &alen) == 0) {
                pcmPort = ntohs(addr.sin_port);
            }
            netThread = std::thread([&] {
                std::vector<float> rxBuf(8192 * 2);
                auto waitReadable = [&](SockT s, int ms) -> int {
                    fd_set rfds;
                    FD_ZERO(&rfds);
                    FD_SET(s, &rfds);
                    timeval tv = {ms / 1000, (ms % 1000) * 1000};
                    int nfds =
#if defined(_WIN32)
                        0;
#else
                        static_cast<int>(s) + 1;
#endif
                    return select(nfds, &rfds, nullptr, nullptr, &tv);
                };
                while (!stopNet.load()) {
                    int rdy = waitReadable(listenSock, 25);
                    if (rdy == 0) continue;
                    if (rdy < 0) break;
                    SockT cli = accept(listenSock, nullptr, nullptr);
                    if (cli == kInvalidSock) break;
                    int one = 1;
                    setsockopt(cli, IPPROTO_TCP, TCP_NODELAY, reinterpret_cast<const char*>(&one), sizeof(one));

                    // Dedicated TX thread on same local TCP socket for 32-byte JMCK clock ticks + multi-track JMCI mic taps
                    std::atomic<bool> cliClosed{false};
                    std::thread txThread([&, cli] {
                        uint32_t lastSentSeq = clockSeq.load(std::memory_order_acquire);
                        std::vector<float> tapBuf(4096 * 2);
                        while (!stopNet.load() && !cliClosed.load()) {
                            bool didWork = false;
                            uint32_t curSeq = clockSeq.load(std::memory_order_acquire);
                            if (curSeq != lastSentSeq) {
                                lastSentSeq = curSeq;
                                const uint64_t absPos = clockAbsSample.load(std::memory_order_relaxed);
                                uint32_t pkt[8] = {
                                    0x4b434d4au, // "JMCK"
                                    clockFrames.load(std::memory_order_relaxed),
                                    clockReadable.load(std::memory_order_relaxed),
                                    curSeq,
                                    duplexSessionId,
                                    clockEpochAtom.load(std::memory_order_relaxed),
                                    static_cast<uint32_t>(absPos & 0xFFFFFFFFu),
                                    static_cast<uint32_t>((absPos >> 32) & 0xFFFFFFFFu),
                                };
                                if (!sendExactSock(cli, pkt, sizeof(pkt))) break;
                                didWork = true;
                            }
                            bool txFailed = false;
                            for (size_t s = 0; s < kMaxInputTaps; ++s) {
                                auto& slot = tapSlots[s];
                                if (!slot.enabled.load(std::memory_order_acquire) || !slot.ring) continue;
                                size_t avail = slot.ring->readableFrames();
                                size_t minChunk = std::min<size_t>(64, info.effectiveBuffer);
                                size_t chunk = std::min<size_t>(avail, std::max<size_t>(64, info.effectiveBuffer));
                                if (chunk >= minChunk) {
                                    size_t got = slot.ring->read(tapBuf.data(), chunk);
                                    if (got > 0) {
                                        uint32_t hdr[3] = {
                                            0x49434d4au, // "JMCI"
                                            slot.trackId.load(std::memory_order_relaxed),
                                            static_cast<uint32_t>(got),
                                        };
                                        if (!sendExactSock(cli, hdr, sizeof(hdr)) || !sendExactSock(cli, tapBuf.data(), got * 8)) {
                                            txFailed = true;
                                            break;
                                        }
                                        didWork = true;
                                    }
                                }
                            }
                            if (txFailed) break;
                            if (!didWork) std::this_thread::sleep_for(std::chrono::milliseconds(1));
                        }
                    });

                    while (!stopNet.load()) {
                        int crdy = waitReadable(cli, 25);
                        if (crdy == 0) continue;
                        if (crdy < 0) break;
                        uint32_t hdr[2] = {0, 0}; // [magic 0x50434d4a ("JMCP"), frames]
                        if (!recvExactSock(cli, hdr, sizeof(hdr))) break;
                        if (hdr[0] != 0x50434d4au || hdr[1] == 0 || hdr[1] > 8192) break;
                        size_t fr = hdr[1];
                        if (!recvExactSock(cli, rxBuf.data(), fr * 8)) break;
                        // BUG-015 STRICT SPSC INVARIANT: Producer NEVER calls extPcmRing.read()!
                        if (extPcmRing.readableFrames() + fr > extMaxQueued) {
                            ++extOverruns;
                            continue;
                        }
                        size_t w = extPcmRing.write(rxBuf.data(), fr);
                        if (w < fr) ++extOverruns;
                        extFramesPushed += w;
                    }
                    cliClosed.store(true, std::memory_order_release);
                    if (txThread.joinable()) txThread.join();
                    closeSock(cli);
                }
            });
        } else {
            closeSock(listenSock);
            listenSock = kInvalidSock;
        }
    }

    // Preallocated scratch buffers used EXCLUSIVELY by the real-time audio callback (ZERO heap allocs!)
    const size_t maxCbFrames = std::max<size_t>(4096, info.effectiveBuffer * 4);
    std::vector<float> extScratch(maxCbFrames * 2, 0.0f);
    std::vector<float> tapScratch(maxCbFrames * 2, 0.0f);
    std::vector<float> dumpScratch(maxCbFrames * 2, 0.0f);
    std::atomic<uint64_t> callbackCount{0};
    std::atomic<uint64_t> lastCallbackUs{0};
    std::atomic<float> dspLoadPct{0.0f};
    const double blockBudgetUs = (static_cast<double>(info.effectiveBuffer) / std::max<uint32_t>(8000, info.effectiveSampleRate)) * 1e6;

    auto rtCallback = [&](const float* inInterleaved, float* outInterleaved, size_t frames, size_t nIn, size_t nOut) {
        auto cbT0 = std::chrono::steady_clock::now();
        const size_t clamped = std::min(frames, maxCbFrames);
        const uint64_t blockSamplePos = dev->absSamplePos.load(std::memory_order_acquire);

        // 1. Optional live raw pre-FX capture to lock-free disk ring (true mono WAV per armed channel, Capture Core Integrity)
        if (liveRec.active.load(std::memory_order_acquire)) {
            liveRec.inCallback.store(true, std::memory_order_release);
            if (liveRec.active.load(std::memory_order_acquire) && liveRec.ring && inInterleaved && nIn > 0) {
                const size_t A = liveRec.arm.size();
                if (A > 0 && liveRec.cbScratch.size() >= clamped * A) {
                    int64_t expectedFirst = -1;
                    liveRec.firstSamplePos.compare_exchange_strong(expectedFirst, static_cast<int64_t>(blockSamplePos), std::memory_order_acq_rel);
                    for (size_t i = 0; i < clamped; ++i) {
                        for (size_t c = 0; c < A; ++c) {
                            uint32_t srcCh = liveRec.arm[c];
                            liveRec.cbScratch[i * A + c] = srcCh < nIn ? inInterleaved[i * nIn + srcCh] : 0.0f;
                        }
                    }
                    size_t w = liveRec.ring->write(liveRec.cbScratch.data(), clamped);
                    liveRec.receivedFrames.fetch_add(clamped, std::memory_order_relaxed);
                    liveRec.capturedFrames.fetch_add(w, std::memory_order_relaxed);
                    if (w < clamped) {
                        const uint64_t dropped = static_cast<uint64_t>(clamped - w);
                        liveRec.overrunFrames.fetch_add(dropped, std::memory_order_relaxed);
                        liveRec.pendingGapPad.fetch_add(dropped, std::memory_order_release);
                        liveRec.gapCount.fetch_add(1, std::memory_order_relaxed);
                    }
                    liveRec.lastSamplePos.store(static_cast<int64_t>(blockSamplePos + clamped), std::memory_order_release);
                }
            }
            liveRec.inCallback.store(false, std::memory_order_release);
        }

        // 1b. Multi-track physical ASIO/WASAPI mic taps -> lock-free rings -> Node VST3 FX chains (MANTRA + multi-track FX)
        if (inInterleaved && nIn > 0) {
            for (size_t s = 0; s < kMaxInputTaps; ++s) {
                auto& slot = tapSlots[s];
                if (!slot.enabled.load(std::memory_order_acquire) || !slot.ring) continue;
                const int32_t rawL = slot.chL.load(std::memory_order_relaxed);
                const int32_t rawR = slot.chR.load(std::memory_order_relaxed);
                const bool isStereo = slot.stereo.load(std::memory_order_relaxed);
                const bool isMonoSum = slot.monoSum.load(std::memory_order_relaxed);
                const bool validL = rawL >= 0 && static_cast<size_t>(rawL) < nIn;
                const bool validR = rawR >= 0 && static_cast<size_t>(rawR) < nIn;
                const bool chValid = (isStereo || isMonoSum) ? (validL && validR) : validL;
                slot.invalidChannel.store(!chValid, std::memory_order_relaxed);
                if (!chValid) {
                    std::memset(tapScratch.data(), 0, clamped * 2 * sizeof(float));
                } else {
                    for (size_t i = 0; i < clamped; ++i) {
                        const float* row = inInterleaved + i * nIn;
                        if (isStereo) {
                            tapScratch[i * 2] = row[static_cast<size_t>(rawL)];
                            tapScratch[i * 2 + 1] = row[static_cast<size_t>(rawR)];
                        } else if (isMonoSum) {
                            float m = (row[static_cast<size_t>(rawL)] + row[static_cast<size_t>(rawR)]) * 0.70710678f;
                            tapScratch[i * 2] = m;
                            tapScratch[i * 2 + 1] = m;
                        } else {
                            float m = row[static_cast<size_t>(rawL)];
                            tapScratch[i * 2] = m;
                            tapScratch[i * 2 + 1] = m;
                        }
                    }
                }
                slot.ring->write(tapScratch.data(), clamped);
            }
        }

        // 2. Pull any queued VSTi/playback/FX stereo PCM (zero blocking, strictly consumer side!)
        size_t extGot = 0;
        if (extPcmRing.readableFrames() > 0) {
            extGot = extPcmRing.read(extScratch.data(), clamped);
            if (extGot < clamped) {
                std::memset(extScratch.data() + extGot * 2, 0, (clamped - extGot) * 2 * sizeof(float));
                ++extUnderruns;
            }
        }

        // 3. Process real-time software monitor DSP + pan law + mix external PCM -> physical outputs (single Master gain!)
        mixer.processBlock(inInterleaved, nIn, extGot > 0 ? extScratch.data() : nullptr, extGot, outInterleaved, nOut, clamped);

        // 4. Optional output WAV dump for deterministic CI verification
        if (dumpRing && nOut > 0) {
            size_t oL = static_cast<size_t>(std::max<int32_t>(0, std::min<int32_t>(static_cast<int32_t>(nOut) - 1, mixer.outPairL.load(std::memory_order_relaxed))));
            size_t oR = static_cast<size_t>(std::max<int32_t>(0, std::min<int32_t>(static_cast<int32_t>(nOut) - 1, mixer.outPairR.load(std::memory_order_relaxed))));
            for (size_t i = 0; i < clamped; ++i) {
                dumpScratch[i * 2] = outInterleaved[i * nOut + oL];
                dumpScratch[i * 2 + 1] = outInterleaved[i * nOut + oR];
            }
            dumpRing->write(dumpScratch.data(), clamped);
        }

        // 5. Publish 64-bit hardware clock tick to pace Node SIGNAL LIVE engine
        clockFrames.store(static_cast<uint32_t>(clamped), std::memory_order_relaxed);
        clockReadable.store(static_cast<uint32_t>(extPcmRing.readableFrames()), std::memory_order_relaxed);
        clockAbsSample.store(blockSamplePos + clamped, std::memory_order_relaxed);
        clockEpochAtom.store(dev->clockEpoch.load(std::memory_order_relaxed), std::memory_order_relaxed);
        clockSeq.fetch_add(1, std::memory_order_release);

        auto cbUs = static_cast<uint64_t>(std::chrono::duration_cast<std::chrono::microseconds>(std::chrono::steady_clock::now() - cbT0).count());
        lastCallbackUs.store(cbUs, std::memory_order_relaxed);
        dspLoadPct.store(static_cast<float>(blockBudgetUs > 0.0 ? (cbUs / blockBudgetUs) * 100.0 : 0.0), std::memory_order_relaxed);
        callbackCount.fetch_add(1, std::memory_order_relaxed);
    };

    if (!dev->start(rtCallback, err)) {
        stopNet = true;
        closeSock(listenSock);
        if (netThread.joinable()) netThread.join();
        return fail(err);
    }

    JsonValue started = duplexInfoToJson(info, pcmPort, outPairL, outPairR);
    started.set("ok", JsonValue::makeBool(true));
    started.set("event", JsonValue::makeString("started"));
    started.set("sessionId", JsonValue::makeInt(static_cast<int64_t>(duplexSessionId)));
    started.set("clockEpoch", JsonValue::makeInt(static_cast<int64_t>(dev->clockEpoch.load())));
    started.set("supportsHardwareTimeInfo", JsonValue::makeBool(dev->supportsHardwareTimeInfo.load()));
    emitLine(std::move(started));

    auto buildStatus = [&]() -> JsonValue {
        JsonValue st = duplexInfoToJson(info, pcmPort, mixer.outPairL.load(), mixer.outPairR.load());
        st.set("ok", JsonValue::makeBool(true));
        st.set("event", JsonValue::makeString("status"));
        st.set("running", JsonValue::makeBool(true));
        st.set("sessionId", JsonValue::makeInt(static_cast<int64_t>(duplexSessionId)));
        st.set("clockEpoch", JsonValue::makeInt(static_cast<int64_t>(dev->clockEpoch.load())));
        st.set("absSamplePos", JsonValue::makeInt(static_cast<int64_t>(clockAbsSample.load())));
        st.set("clockDiscontinuities", JsonValue::makeInt(static_cast<int64_t>(dev->clockDiscontinuities.load())));
        st.set("supportsHardwareTimeInfo", JsonValue::makeBool(dev->supportsHardwareTimeInfo.load()));
        st.set("disconnected", JsonValue::makeBool(dev->disconnected.load()));
        st.set("resetRequested", JsonValue::makeBool(dev->resetRequested.load()));
        st.set("bufferSizeChanged", JsonValue::makeBool(dev->bufferSizeChanged.load()));
        st.set("resyncRequested", JsonValue::makeBool(dev->resyncRequested.load()));
        st.set("latenciesChanged", JsonValue::makeBool(dev->latenciesChanged.load()));
        st.set("lastAsioSelector", JsonValue::makeInt(dev->lastAsioSelector.load()));
        st.set("callbackCount", JsonValue::makeInt(static_cast<int64_t>(callbackCount.load())));
        st.set("lastCallbackUs", JsonValue::makeInt(static_cast<int64_t>(lastCallbackUs.load())));
        st.set("dspLoadPct", JsonValue::makeNumber(dspLoadPct.load()));
        st.set("xruns", JsonValue::makeInt(static_cast<int64_t>(dev->deviceXruns.load())));
        st.set("underruns", JsonValue::makeInt(static_cast<int64_t>(dev->underruns.load() + extUnderruns.load())));
        st.set("overruns", JsonValue::makeInt(static_cast<int64_t>(dev->overruns.load() + extOverruns.load())));
        st.set("extUnderruns", JsonValue::makeInt(static_cast<int64_t>(extUnderruns.load())));
        st.set("extOverruns", JsonValue::makeInt(static_cast<int64_t>(extOverruns.load())));
        st.set("extRingFrames", JsonValue::makeInt(static_cast<int64_t>(extPcmRing.readableFrames())));
        st.set("extRingCapacity", JsonValue::makeInt(static_cast<int64_t>(extRingCap)));
        st.set("extFramesPushed", JsonValue::makeInt(static_cast<int64_t>(extFramesPushed.load())));
        st.set("masterPeakL", JsonValue::makeNumber(mixer.masterPeakL.load()));
        st.set("masterPeakR", JsonValue::makeNumber(mixer.masterPeakR.load()));
        st.set("recording", JsonValue::makeBool(liveRec.active.load()));
        st.set("firstSamplePos", JsonValue::makeInt(liveRec.firstSamplePos.load()));
        st.set("receivedFrames", JsonValue::makeInt(static_cast<int64_t>(liveRec.receivedFrames.load())));
        st.set("capturedFrames", JsonValue::makeInt(static_cast<int64_t>(liveRec.capturedFrames.load())));
        st.set("recordOverrunFrames", JsonValue::makeInt(static_cast<int64_t>(liveRec.overrunFrames.load())));
        st.set("recordGapCount", JsonValue::makeInt(static_cast<int64_t>(liveRec.gapCount.load())));
        JsonValue activeTapsArr = JsonValue::makeArray();
        bool anyTap = false;
        uint32_t firstTapId = 0;
        for (size_t s = 0; s < kMaxInputTaps; ++s) {
            if (tapSlots[s].enabled.load(std::memory_order_relaxed)) {
                if (!anyTap) firstTapId = tapSlots[s].trackId.load(std::memory_order_relaxed);
                anyTap = true;
                JsonValue tj = JsonValue::makeObject();
                tj.set("trackId", JsonValue::makeInt(static_cast<int64_t>(tapSlots[s].trackId.load())));
                tj.set("inputChL", JsonValue::makeInt(tapSlots[s].chL.load()));
                tj.set("inputChR", JsonValue::makeInt(tapSlots[s].chR.load()));
                tj.set("stereo", JsonValue::makeBool(tapSlots[s].stereo.load()));
                tj.set("monoSum", JsonValue::makeBool(tapSlots[s].monoSum.load()));
                tj.set("invalidChannel", JsonValue::makeBool(tapSlots[s].invalidChannel.load()));
                activeTapsArr.push(std::move(tj));
            }
        }
        st.set("tapEnabled", JsonValue::makeBool(anyTap));
        st.set("tapTrackId", JsonValue::makeInt(static_cast<int64_t>(firstTapId)));
        st.set("activeTaps", std::move(activeTapsArr));
        JsonValue inPks = JsonValue::makeArray();
        for (uint32_t c = 0; c < std::min<uint32_t>(info.inputChannels, static_cast<uint32_t>(kMaxPhysicalChannels)); ++c) {
            inPks.push(JsonValue::makeNumber(mixer.inputPeaks[c].load()));
        }
        st.set("inputPeaks", std::move(inPks));
        JsonValue lb = JsonValue::makeObject();
        lb.set("running", JsonValue::makeBool(mixer.loopback().running.load()));
        lb.set("completed", JsonValue::makeBool(mixer.loopback().completed.load()));
        int64_t msmp = mixer.loopback().measuredSamples.load();
        lb.set("measuredSamples", JsonValue::makeInt(msmp));
        lb.set("measuredMs", JsonValue::makeNumber(msmp >= 0 ? (static_cast<double>(msmp) * 1000.0 / info.effectiveSampleRate) : -1.0));
        lb.set("measuredPeak", JsonValue::makeNumber(mixer.loopback().measuredPeak.load()));
        st.set("loopback", std::move(lb));
        return st;
    };

    // Control loop on stdin NDJSON
    std::string line;
    while (std::getline(std::cin, line)) {
        if (line.empty()) continue;
        if (line == "stop") break;
        JsonValue cmd;
        try { cmd = jmc::parseJson(line); } catch (...) { continue; }
        const JsonValue* c = cmd.get("cmd");
        if (!c || !c->isString()) continue;
        const std::string& op = c->strVal;

        if (op == "stop") {
            break;
        } else if (op == "status") {
            emitLine(buildStatus());
        } else if (op == "set_monitor") {
            size_t slot = static_cast<size_t>(std::max<int64_t>(0, std::min<int64_t>(static_cast<int64_t>(kMaxMonitorChannels) - 1, cmd.getInt("slot", 0))));
            auto& ch = mixer.channel(slot);
            if (cmd.get("enabled")) ch.enabled.store(cmd.getBool("enabled", false), std::memory_order_relaxed);
            if (cmd.get("stereo")) ch.stereo.store(cmd.getBool("stereo", false), std::memory_order_relaxed);
            if (cmd.get("monoSum")) ch.monoSum.store(cmd.getBool("monoSum", false), std::memory_order_relaxed);
            if (cmd.get("inputChL")) ch.inputChL.store(static_cast<int32_t>(cmd.getInt("inputChL", 0)), std::memory_order_relaxed);
            if (cmd.get("inputChR")) ch.inputChR.store(static_cast<int32_t>(cmd.getInt("inputChR", 1)), std::memory_order_relaxed);
            if (cmd.get("gain")) ch.gain.store(static_cast<float>(cmd.getNumber("gain", 1.0)), std::memory_order_relaxed);
            if (cmd.get("inputTrim")) ch.inputTrim.store(static_cast<float>(cmd.getNumber("inputTrim", 1.0)), std::memory_order_relaxed);
            if (cmd.get("pan")) ch.pan.store(static_cast<float>(cmd.getNumber("pan", 0.0)), std::memory_order_relaxed);
            if (cmd.get("muted")) ch.muted.store(cmd.getBool("muted", false), std::memory_order_relaxed);
            if (cmd.get("solo")) ch.solo.store(cmd.getBool("solo", false), std::memory_order_relaxed);
            if (cmd.get("extFxBypass")) ch.extFxBypass.store(cmd.getBool("extFxBypass", false), std::memory_order_relaxed);
            bool eqChanged = false;
            if (cmd.get("eqLow")) { ch.eqLowDb.store(static_cast<float>(cmd.getNumber("eqLow", 0.0)), std::memory_order_relaxed); eqChanged = true; }
            if (cmd.get("eqMid")) { ch.eqMidDb.store(static_cast<float>(cmd.getNumber("eqMid", 0.0)), std::memory_order_relaxed); eqChanged = true; }
            if (cmd.get("eqHigh")) { ch.eqHighDb.store(static_cast<float>(cmd.getNumber("eqHigh", 0.0)), std::memory_order_relaxed); eqChanged = true; }
            if (eqChanged) ch.eqVersion.fetch_add(1, std::memory_order_release);
            if (cmd.get("comp")) ch.compEnabled.store(cmd.getBool("comp", false), std::memory_order_relaxed);
            if (cmd.get("reverb")) ch.reverbSend.store(static_cast<float>(cmd.getNumber("reverb", 0.0)), std::memory_order_relaxed);
            JsonValue ack = JsonValue::makeObject();
            ack.set("ok", JsonValue::makeBool(true));
            ack.set("event", JsonValue::makeString("monitor_updated"));
            ack.set("slot", JsonValue::makeInt(static_cast<int64_t>(slot)));
            emitLine(std::move(ack));
        } else if (op == "set_input_taps") {
            const JsonValue* tapsArr = cmd.get("taps");
            size_t count = 0;
            if (tapsArr && tapsArr->isArray()) {
                for (size_t i = 0; i < tapsArr->arrVal.size() && count < kMaxInputTaps; ++i) {
                    const JsonValue& t = tapsArr->arrVal[i];
                    if (!t.isObject()) continue;
                    auto& slot = tapSlots[count];
                    slot.enabled.store(false, std::memory_order_release);
                    slot.trackId.store(static_cast<uint32_t>(std::max<int64_t>(0, t.getInt("trackId", 0))), std::memory_order_relaxed);
                    slot.chL.store(static_cast<int32_t>(t.getInt("inputChL", 0)), std::memory_order_relaxed);
                    slot.chR.store(static_cast<int32_t>(t.getInt("inputChR", 0)), std::memory_order_relaxed);
                    slot.stereo.store(t.getBool("stereo", false), std::memory_order_relaxed);
                    slot.monoSum.store(t.getBool("monoSum", false), std::memory_order_relaxed);
                    slot.enabled.store(t.getBool("enabled", true), std::memory_order_release);
                    ++count;
                }
            }
            for (size_t i = count; i < kMaxInputTaps; ++i) {
                tapSlots[i].enabled.store(false, std::memory_order_release);
            }
            JsonValue ack = JsonValue::makeObject();
            ack.set("ok", JsonValue::makeBool(true));
            ack.set("event", JsonValue::makeString("input_taps_updated"));
            ack.set("count", JsonValue::makeInt(static_cast<int64_t>(count)));
            emitLine(std::move(ack));
        } else if (op == "set_input_tap") {
            auto& slot = tapSlots[0];
            if (cmd.get("trackId")) slot.trackId.store(static_cast<uint32_t>(std::max<int64_t>(0, cmd.getInt("trackId", 0))), std::memory_order_relaxed);
            if (cmd.get("inputChL")) slot.chL.store(static_cast<int32_t>(cmd.getInt("inputChL", 0)), std::memory_order_relaxed);
            if (cmd.get("inputChR")) slot.chR.store(static_cast<int32_t>(cmd.getInt("inputChR", 0)), std::memory_order_relaxed);
            if (cmd.get("stereo")) slot.stereo.store(cmd.getBool("stereo", false), std::memory_order_relaxed);
            if (cmd.get("monoSum")) slot.monoSum.store(cmd.getBool("monoSum", false), std::memory_order_relaxed);
            if (cmd.get("enabled")) slot.enabled.store(cmd.getBool("enabled", false), std::memory_order_release);
            for (size_t i = 1; i < kMaxInputTaps; ++i) tapSlots[i].enabled.store(false, std::memory_order_release);
            JsonValue ack = JsonValue::makeObject();
            ack.set("ok", JsonValue::makeBool(true));
            ack.set("event", JsonValue::makeString("input_tap_updated"));
            ack.set("enabled", JsonValue::makeBool(slot.enabled.load()));
            ack.set("trackId", JsonValue::makeInt(static_cast<int64_t>(slot.trackId.load())));
            emitLine(std::move(ack));
        } else if (op == "set_master") {
            if (cmd.get("gain")) mixer.masterGain.store(static_cast<float>(cmd.getNumber("gain", 1.0)), std::memory_order_relaxed);
            if (cmd.get("muted")) mixer.masterMuted.store(cmd.getBool("muted", false), std::memory_order_relaxed);
            if (cmd.get("outPairL")) mixer.outPairL.store(static_cast<int32_t>(cmd.getInt("outPairL", 0)), std::memory_order_relaxed);
            if (cmd.get("outPairR")) mixer.outPairR.store(static_cast<int32_t>(cmd.getInt("outPairR", 1)), std::memory_order_relaxed);
            JsonValue ack = JsonValue::makeObject();
            ack.set("ok", JsonValue::makeBool(true));
            ack.set("event", JsonValue::makeString("master_updated"));
            emitLine(std::move(ack));
        } else if (op == "loopback_pulse") {
            int32_t inCh = static_cast<int32_t>(cmd.getInt("inputCh", 0));
            mixer.loopback().trigger(inCh, info.effectiveSampleRate);
            JsonValue ack = JsonValue::makeObject();
            ack.set("ok", JsonValue::makeBool(true));
            ack.set("event", JsonValue::makeString("loopback_started"));
            ack.set("inputCh", JsonValue::makeInt(inCh));
            emitLine(std::move(ack));
        } else if (op == "start_record") {
            std::lock_guard<std::mutex> lk(recCtrlMtx);
            if (liveRec.active.load()) {
                JsonValue e = JsonValue::makeObject();
                e.set("ok", JsonValue::makeBool(false));
                e.set("event", JsonValue::makeString("record_error"));
                e.set("error", JsonValue::makeString("record_already_active"));
                emitLine(std::move(e));
                continue;
            }
            std::string outDir = cmd.getString("outDir");
            std::string prefix = cmd.getString("prefix", "take");
            std::string fmtStr = cmd.getString("format", "float32");
            bool pcm24 = fmtStr == "pcm24";
            liveRec.format = pcm24 ? "pcm24" : "float32";
            liveRec.arm.clear();
            const JsonValue* armArr = cmd.get("arm");
            if (armArr && armArr->isArray()) {
                for (const auto& v : armArr->arrVal) {
                    int64_t chIdx = static_cast<int64_t>(v.numVal);
                    if (chIdx >= 0 && static_cast<uint32_t>(chIdx) < std::max<uint32_t>(1, info.inputChannels)) {
                        liveRec.arm.push_back(static_cast<uint32_t>(chIdx));
                    }
                }
            }
            if (liveRec.arm.empty()) {
                JsonValue e = JsonValue::makeObject();
                e.set("ok", JsonValue::makeBool(false));
                e.set("event", JsonValue::makeString("record_error"));
                e.set("error", JsonValue::makeString("no_valid_armed_channels"));
                emitLine(std::move(e));
                continue;
            }
            const size_t A = liveRec.arm.size();
            liveRec.paths.resize(A);
            liveRec.writtenPerCh.assign(A, 0);
            liveRec.peakPerCh.assign(A, 0.0);
            liveRec.sumSqPerCh.assign(A, 0.0);
            liveRec.storageError.store(false);
            auto writers = std::make_shared<std::vector<WavStreamWriter>>(A);
            bool openOk = true;
            for (size_t i = 0; i < A; ++i) {
                char nm[64];
                std::snprintf(nm, sizeof(nm), "%s_ch%02u.wav", prefix.c_str(), liveRec.arm[i] + 1);
                liveRec.paths[i] = outDir + "/" + nm;
                if (!(*writers)[i].open(liveRec.paths[i], info.effectiveSampleRate, pcm24)) openOk = false;
            }
            if (!openOk) {
                for (size_t i = 0; i < A; ++i) (*writers)[i].close();
                JsonValue e = JsonValue::makeObject();
                e.set("ok", JsonValue::makeBool(false));
                e.set("event", JsonValue::makeString("record_error"));
                e.set("error", JsonValue::makeString("cannot_open_wav"));
                emitLine(std::move(e));
                continue;
            }
            liveRec.ring = std::make_unique<SpscRing>(static_cast<size_t>(info.effectiveSampleRate * 2), A);
            liveRec.cbScratch.assign(maxCbFrames * A, 0.0f);
            liveRec.firstSamplePos.store(-1);
            liveRec.lastSamplePos.store(-1);
            liveRec.receivedFrames.store(0);
            liveRec.capturedFrames.store(0);
            liveRec.overrunFrames.store(0);
            liveRec.pendingGapPad.store(0);
            liveRec.gapCount.store(0);
            liveRec.stopFlag.store(false);
            liveRec.writerThread = std::thread([&, writers, A] {
                std::vector<float> tmp(4096 * A), mono(4096), zeros(4096, 0.0f);
                while (true) {
                    size_t n = liveRec.ring->read(tmp.data(), 4096);
                    if (n == 0) {
                        uint64_t pad = liveRec.pendingGapPad.exchange(0, std::memory_order_acq_rel);
                        if (pad > 0) {
                            while (pad > 0) {
                                size_t chunk = static_cast<size_t>(std::min<uint64_t>(pad, zeros.size()));
                                for (size_t c = 0; c < A; ++c) {
                                    if (!(*writers)[c].write(zeros.data(), chunk)) {
                                        liveRec.storageError.store(true, std::memory_order_release);
                                    } else {
                                        liveRec.writtenPerCh[c] += chunk;
                                    }
                                }
                                pad -= chunk;
                            }
                            continue;
                        }
                        if (liveRec.stopFlag.load(std::memory_order_acquire) && liveRec.ring->readableFrames() == 0) break;
                        std::this_thread::sleep_for(std::chrono::milliseconds(2));
                        continue;
                    }
                    for (size_t c = 0; c < A; ++c) {
                        double pk = liveRec.peakPerCh[c];
                        double sq = liveRec.sumSqPerCh[c];
                        for (size_t i = 0; i < n; ++i) {
                            float v = tmp[i * A + c];
                            mono[i] = v;
                            double av = std::fabs(static_cast<double>(v));
                            if (av > pk) pk = av;
                            sq += static_cast<double>(v) * static_cast<double>(v);
                        }
                        liveRec.peakPerCh[c] = pk;
                        liveRec.sumSqPerCh[c] = sq;
                        if (!(*writers)[c].write(mono.data(), n)) {
                            liveRec.storageError.store(true, std::memory_order_release);
                        } else {
                            liveRec.writtenPerCh[c] += n;
                        }
                    }
                }
                for (size_t c = 0; c < A; ++c) (*writers)[c].close();
            });
            const int64_t armSamplePos = static_cast<int64_t>(clockAbsSample.load(std::memory_order_acquire));
            liveRec.active.store(true, std::memory_order_release);
            JsonValue ack = JsonValue::makeObject();
            ack.set("ok", JsonValue::makeBool(true));
            ack.set("event", JsonValue::makeString("record_started"));
            ack.set("sessionId", JsonValue::makeInt(static_cast<int64_t>(duplexSessionId)));
            ack.set("clockEpoch", JsonValue::makeInt(static_cast<int64_t>(dev->clockEpoch.load())));
            ack.set("armSamplePos", JsonValue::makeInt(armSamplePos));
            ack.set("armedChannels", JsonValue::makeInt(static_cast<int64_t>(A)));
            ack.set("sampleRate", JsonValue::makeInt(info.effectiveSampleRate));
            ack.set("effectiveBuffer", JsonValue::makeInt(info.effectiveBuffer));
            emitLine(std::move(ack));
        } else if (op == "stop_record") {
            emitLine(stopLiveRec());
        }
    }

    stopLiveRec();
    dev->stop();
    stopNet = true;
    closeSock(listenSock);
    if (netThread.joinable()) netThread.join();
    if (dumpRing) {
        stopDump = true;
        if (dumpThread.joinable()) dumpThread.join();
    }
    JsonValue bye = JsonValue::makeObject();
    bye.set("ok", JsonValue::makeBool(true));
    bye.set("event", JsonValue::makeString("stopped"));
    emitLine(std::move(bye));
#if defined(_WIN32)
    WSACleanup();
#endif
    return 0;
}

int main(int argc, char** argv) {
#if defined(_WIN32)
    _setmode(_fileno(stdout), _O_BINARY);
#endif
    if (argc < 2) return fail("uso: jmc-signal-engine <devices|record|duplex|version>");
    std::string cmd = argv[1];
    parseArgs(argc, argv, 2);
    if (cmd == "devices" || cmd == "enumerate") return cmdDevices();
    if (cmd == "record") return cmdRecord();
    if (cmd == "duplex") return cmdDuplex();
    if (cmd == "version" || cmd == "--version") {
        JsonValue o = JsonValue::makeObject();
        o.set("ok", JsonValue::makeBool(true));
        o.set("name", JsonValue::makeString("jmc-signal-engine"));
        o.set("version", JsonValue::makeString("3.5.5-unified-core"));
        o.set("fullDuplex", JsonValue::makeBool(true));
#if defined(_WIN32)
        o.set("platform", JsonValue::makeString("windows"));
        o.set("backends", JsonValue::makeString("asio,wasapi-exclusive,wasapi-shared,synthetic"));
#else
        o.set("platform", JsonValue::makeString("linux"));
        o.set("backends", JsonValue::makeString("synthetic"));
#endif
        emitLine(std::move(o));
        return 0;
    }
    return fail("comando desconocido: " + cmd);
}
