// JMC SIGNAL HOST - out-of-process VST3 / VSTi host (clean-room; Steinberg pluginterfaces are MIT).
// Commands (all JSON on stdout, diagnostics on stderr):
//   scan <dir|bundle>...           list Audio Module classes of every .vst3 found (one crash never kills the scan of others when run per-plugin)
//   info --plugin P [--class N]    buses, parameters, latency, tail, instrument flag
//   render --plugin P ...          offline processing with exact PDC trimming (--compensate), MIDI notes, params, state in/out
//   stream --plugin P ...          binary block protocol on stdin/stdout for the live Node bridge
//   gui --plugin P ...             Win32 IPlugView editor window (Windows only)
#include "host_core.h"

#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <map>
#include <thread>

#if defined(_WIN32)
#include <fcntl.h>
#include <io.h>
#endif

using namespace jmchost;
using jmc::JsonValue;

static std::map<std::string, std::string> g_args;
static std::vector<std::string> g_positional;

static void parseArgs(int argc, char** argv, int from) {
    for (int i = from; i < argc; ++i) {
        std::string a = argv[i];
        if (a.rfind("--", 0) == 0) {
            std::string k = a.substr(2);
            auto eq = k.find('=');
            if (eq != std::string::npos) {
                g_args[k.substr(0, eq)] = k.substr(eq + 1);
            } else if (i + 1 < argc && std::string(argv[i + 1]).rfind("--", 0) != 0) {
                g_args[k] = argv[++i];
            } else {
                g_args[k] = "1";
            }
        } else {
            g_positional.push_back(a);
        }
    }
}
static std::string arg(const std::string& k, const std::string& def = "") {
    auto it = g_args.find(k);
    return it == g_args.end() ? def : it->second;
}
static double argNum(const std::string& k, double def) {
    auto it = g_args.find(k);
    return it == g_args.end() ? def : std::atof(it->second.c_str());
}

static int emit(JsonValue v, int code = 0) {
    std::string s = v.dump();
    std::fwrite(s.data(), 1, s.size(), stdout);
    std::fputc('\n', stdout);
    std::fflush(stdout);
    return code;
}
static int fail(const std::string& err, int code = 1) {
    JsonValue o = JsonValue::makeObject();
    o.set("ok", JsonValue::makeBool(false));
    o.set("error", JsonValue::makeString(err));
    return emit(o, code);
}

static std::vector<uint8_t> readFileBytes(const std::string& p) {
    std::vector<uint8_t> out;
    FILE* f = jmc::detail::openFileUtf8(p, "rb");
    if (!f) return out;
    uint8_t buf[65536];
    size_t n;
    while ((n = std::fread(buf, 1, sizeof(buf), f)) > 0) out.insert(out.end(), buf, buf + n);
    std::fclose(f);
    return out;
}
static bool writeFileBytes(const std::string& p, const std::vector<uint8_t>& d) {
    FILE* f = jmc::detail::openFileUtf8(p, "wb");
    if (!f) return false;
    bool ok = d.empty() || std::fwrite(d.data(), 1, d.size(), f) == d.size();
    std::fclose(f);
    return ok;
}

// ---------------------------------------------------------------- watchdog + crash reporting
static std::atomic<long long> g_deadlineMs{0};
static long long nowMs() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now().time_since_epoch()).count();
}
static void touchDeadline(long long ms) { g_deadlineMs = ms > 0 ? nowMs() + ms : 0; }
static void startWatchdog() {
    std::thread([] {
        for (;;) {
            std::this_thread::sleep_for(std::chrono::milliseconds(25));
            long long d = g_deadlineMs.load();
            if (d > 0 && nowMs() > d) {
                static const char msg[] = "{\"ok\":false,\"error\":\"plugin_timeout\",\"isolated\":true}\n";
                std::fwrite(msg, 1, sizeof(msg) - 1, stdout);
                std::fflush(stdout);
                std::_Exit(124);
            }
        }
    }).detach();
}

#if defined(_WIN32)
static LONG WINAPI crashFilter(EXCEPTION_POINTERS* ep) {
    char buf[160];
    int n = std::snprintf(buf, sizeof(buf), "{\"ok\":false,\"error\":\"plugin_crashed\",\"code\":%lu,\"isolated\":true}\n",
                          static_cast<unsigned long>(ep->ExceptionRecord->ExceptionCode));
    std::fwrite(buf, 1, static_cast<size_t>(n), stdout);
    std::fflush(stdout);
    std::_Exit(139);
    return EXCEPTION_EXECUTE_HANDLER;
}
static void installCrashHandlers() { SetUnhandledExceptionFilter(crashFilter); }
#else
#include <csignal>
#include <unistd.h>
static void crashSignal(int sig) {
    char buf[96];
    int n = std::snprintf(buf, sizeof(buf), "{\"ok\":false,\"error\":\"plugin_crashed\",\"signal\":%d,\"isolated\":true}\n", sig);
    ssize_t w = write(1, buf, static_cast<size_t>(n));
    (void)w;
    _exit(139);
}
static void installCrashHandlers() {
    for (int s : {SIGSEGV, SIGBUS, SIGFPE, SIGILL, SIGABRT}) std::signal(s, crashSignal);
}
#endif

// ---------------------------------------------------------------- commands
static JsonValue classToJson(const ClassInfoLite& c, int index) {
    JsonValue o = JsonValue::makeObject();
    o.set("index", JsonValue::makeInt(index));
    o.set("name", JsonValue::makeString(c.name));
    o.set("vendor", JsonValue::makeString(c.vendor));
    o.set("version", JsonValue::makeString(c.version));
    o.set("subCategories", JsonValue::makeString(c.subCategories));
    o.set("cid", JsonValue::makeString(c.cidHex));
    o.set("instrument", JsonValue::makeBool(c.subCategories.find("Instrument") != std::string::npos));
    return o;
}

static int cmdScan() {
    JsonValue plugins = JsonValue::makeArray();
    for (const std::string& root : g_positional) {
        std::vector<std::string> found = findVst3Modules(root);
        for (const std::string& path : found) {
            JsonValue p = JsonValue::makeObject();
            p.set("path", JsonValue::makeString(path));
            Module m;
            std::string err;
            if (!m.open(path, err)) {
                p.set("ok", JsonValue::makeBool(false));
                p.set("error", JsonValue::makeString(err));
                plugins.push(std::move(p));
                continue;
            }
            std::vector<ClassInfoLite> cls = m.audioClasses();
            JsonValue arr = JsonValue::makeArray();
            for (size_t i = 0; i < cls.size(); ++i) arr.push(classToJson(cls[i], static_cast<int>(i)));
            p.set("ok", JsonValue::makeBool(true));
            p.set("classes", std::move(arr));
            plugins.push(std::move(p));
            m.close();
        }
    }
    JsonValue o = JsonValue::makeObject();
    o.set("ok", JsonValue::makeBool(true));
    o.set("plugins", std::move(plugins));
    return emit(std::move(o));
}

static bool loadHosted(Hosted& h, std::string& err) {
    std::string path = arg("plugin");
    if (path.empty()) {
        err = "--plugin requerido";
        return false;
    }
    double sr = argNum("sr", 48000);
    int block = static_cast<int>(argNum("block", 512));
    std::string stateIn = arg("state-in");
    std::vector<uint8_t> initialState;
    const std::vector<uint8_t>* initialStatePtr = nullptr;
    if (!stateIn.empty()) {
        initialState = readFileBytes(stateIn);
        if (initialState.empty()) {
            err = "No se pudo leer el estado: " + stateIn;
            return false;
        }
        initialStatePtr = &initialState;
    }
    if (!arg("output-bus-mask").empty()) h.setOutputBusMask(static_cast<uint32_t>(std::strtoul(arg("output-bus-mask").c_str(), nullptr, 10)));
    if (!h.load(path, static_cast<int>(argNum("class", 0)), sr, block, arg("mode") == "realtime", err, initialStatePtr)) return false;
    std::string params = arg("params");  // "id=plain,id=plain"
    size_t pos = 0;
    while (pos < params.size()) {
        size_t comma = params.find(',', pos);
        std::string tok = params.substr(pos, comma == std::string::npos ? std::string::npos : comma - pos);
        auto eq = tok.find('=');
        if (eq != std::string::npos) h.setParamPlain(static_cast<Steinberg::Vst::ParamID>(std::strtoul(tok.substr(0, eq).c_str(), nullptr, 10)),
                                                    std::atof(tok.substr(eq + 1).c_str()));
        if (comma == std::string::npos) break;
        pos = comma + 1;
    }
    return true;
}

static int cmdInfo() {
    Hosted h;
    std::string err;
    if (!loadHosted(h, err)) return fail(err);
    JsonValue o = h.describe();
    o.set("ok", JsonValue::makeBool(true));
    return emit(std::move(o));
}

struct NoteSpec {
    double startSec, durSec;
    int pitch;
    float velocity;
    int channel;
};

static std::vector<NoteSpec> readNotes(const std::string& path, std::string& err,
                                       std::vector<ScheduledEvent>& controls, double rate, size_t frames) {
    std::vector<NoteSpec> notes;
    std::vector<uint8_t> raw = readFileBytes(path);
    if (raw.empty()) {
        err = "No se pudo leer MIDI JSON: " + path;
        return notes;
    }
    try {
        JsonValue j = jmc::parseJson(std::string(raw.begin(), raw.end()));
        const JsonValue* controlArray = j.get("controls");
        if (controlArray && controlArray->isArray()) {
            for (const auto& control : controlArray->arrVal) {
                const double time = control.getNumber("timeSec", -1);
                const auto channel = control.getInt("channel", 0);
                const auto number = control.getInt("controller", -1);
                const double value = control.getNumber("value");
                if (time < 0 || time * rate >= static_cast<double>(frames) ||
                    channel < 0 || channel > 15 || number < 0 || number > 129) continue;
                controls.emplace_back(static_cast<size_t>(time * rate), false,
                    static_cast<int>((channel << 16) | number), static_cast<float>(std::clamp(value, 0.0, 1.0)), 2);
            }
        }
        const JsonValue* arr = j.get("notes");
        if (arr && arr->isArray()) {
            for (const JsonValue& n : arr->arrVal) {
                int ch = static_cast<int>(n.getInt("channel", 0)) & 0x0F;
                int p = static_cast<int>(n.getInt("pitch", 60)) & 0x7F;
                notes.push_back({n.getNumber("startSec"), n.getNumber("durationSec", 0.25), (ch << 8) | p,
                                 static_cast<float>(n.getNumber("velocity", 0.8)), ch});
            }
        }
    } catch (const std::exception& e) {
        err = std::string("MIDI JSON invalido: ") + e.what();
    }
    return notes;
}

static int cmdRender() {
    long long timeout = static_cast<long long>(argNum("timeout-ms", 120000));
    if (timeout > 0) startWatchdog();
    touchDeadline(timeout);

    Hosted h;
    std::string err;
    if (!loadHosted(h, err)) return fail(err);

    jmc::WavBuffer in;
    const std::string inPath = arg("in");
    const double sr = argNum("sr", 48000);
    if (!inPath.empty()) {
        if (!jmc::readWavFile(inPath, in, err)) return fail(err);
    } else {
        double dur = argNum("duration", 2.0);
        in.allocate(2, static_cast<size_t>(dur * sr), static_cast<uint32_t>(sr));
    }
    if (static_cast<double>(in.sampleRate) != h.sampleRate()) {
        // Host was set up with --sr; require equality so we never resample silently.
        return fail("La frecuencia del WAV (" + std::to_string(in.sampleRate) + ") no coincide con --sr (" + std::to_string(static_cast<int>(h.sampleRate())) + ")");
    }

    std::vector<NoteSpec> notes;
    std::vector<ScheduledEvent> evs;
    if (!arg("midi").empty()) {
        notes = readNotes(arg("midi"), err, evs, in.sampleRate, in.frames);
        if (!err.empty()) return fail(err);
    }

    const bool compensate = arg("compensate") == "1";
    const size_t latency = h.latencySamples();
    const size_t tailFrames = static_cast<size_t>(argNum("tail-sec", h.isInstrument() ? 1.0 : 0.0) * in.sampleRate);
    const size_t totalIn = in.frames + latency + tailFrames;

    // stereo working buffers
    std::vector<float> inL(totalIn, 0.0f), inR(totalIn, 0.0f), outL(totalIn, 0.0f), outR(totalIn, 0.0f);
    double inputPeak = 0.0;
    for (size_t i = 0; i < in.frames; ++i) {
        inL[i] = in.planar[0][i];
        inR[i] = in.channels > 1 ? in.planar[1][i] : in.planar[0][i];
        if (std::isfinite(inL[i])) inputPeak = std::max(inputPeak, static_cast<double>(std::fabs(inL[i])));
        if (std::isfinite(inR[i])) inputPeak = std::max(inputPeak, static_cast<double>(std::fabs(inR[i])));
    }

    const int block = static_cast<int>(argNum("block", 512));
    for (const NoteSpec& n : notes) {
        size_t on = static_cast<size_t>(n.startSec * in.sampleRate);
        size_t off = static_cast<size_t>((n.startSec + n.durSec) * in.sampleRate);
        evs.push_back({on, true, n.pitch, n.velocity});
        evs.push_back({off, false, n.pitch, 0.0f});
    }
    std::stable_sort(evs.begin(), evs.end(), [](const ScheduledEvent& a, const ScheduledEvent& b) { return a.frame < b.frame; });

    const bool realtime = arg("mode") == "realtime";
    TransportContextState renderTransport;
    renderTransport.playing=true;
    renderTransport.tempo=argNum("tempo",120.0);
    renderTransport.timeSigNum=static_cast<int32>(argNum("sig-num",4));
    renderTransport.timeSigDen=static_cast<int32>(argNum("sig-den",4));
    h.setTransportContext(renderTransport);
    const auto projectOffset=static_cast<size_t>(std::llround(std::clamp(argNum("project-start-sec",0.0),0.0,3600.0)*in.sampleRate));
    const auto renderStart = std::chrono::steady_clock::now();
    size_t ei = 0;
    for (size_t pos = 0; pos < totalIn; pos += static_cast<size_t>(block)) {
        touchDeadline(timeout);
        if (realtime) {
            std::this_thread::sleep_until(renderStart + std::chrono::duration<double>(
                static_cast<double>(pos) / in.sampleRate));
        }
        int n = static_cast<int>(std::min<size_t>(static_cast<size_t>(block), totalIn - pos));
        std::vector<ScheduledEvent> local;
        while (ei < evs.size() && evs[ei].frame < pos + static_cast<size_t>(n)) {
            ScheduledEvent e = evs[ei++];
            e.frame = e.frame > pos ? e.frame - pos : 0;
            local.push_back(e);
        }
        if (!h.processBlock(inL.data() + pos, inR.data() + pos, outL.data() + pos, outR.data() + pos, n, local, pos+projectOffset, err)) return fail(err);
    }
    touchDeadline(0);

    const size_t skip = compensate ? latency : 0;
    const size_t outFrames = totalIn - skip;
    jmc::WavBuffer out;
    out.allocate(2, outFrames, in.sampleRate);
    double peak = 0.0, requestedRangePeak = 0.0, sumSq = 0.0;
    size_t nonFinite = 0;
    for (size_t i = 0; i < outFrames; ++i) {
        float l = outL[i + skip], r = outR[i + skip];
        if (!std::isfinite(l)) { ++nonFinite; l = 0.0f; }
        if (!std::isfinite(r)) { ++nonFinite; r = 0.0f; }
        out.planar[0][i] = l;
        out.planar[1][i] = r;
        peak = std::max({peak, static_cast<double>(std::fabs(l)), static_cast<double>(std::fabs(r))});
        if (i < in.frames) requestedRangePeak = std::max({requestedRangePeak, static_cast<double>(std::fabs(l)), static_cast<double>(std::fabs(r))});
        sumSq += static_cast<double>(l) * l + static_cast<double>(r) * r;
    }
    const std::string outPath = arg("out");
    if (outPath.empty()) return fail("--out requerido");
    if (!jmc::writeWavFile(outPath, out, arg("format", "float32"), err)) return fail(err);

    if (!arg("state-out").empty()) {
        std::vector<uint8_t> st = h.getState();
        if (!writeFileBytes(arg("state-out"), st)) return fail("No se pudo escribir el estado");
    }

    JsonValue o = JsonValue::makeObject();
    o.set("ok", JsonValue::makeBool(true));
    o.set("name", JsonValue::makeString(h.name()));
    o.set("instrument", JsonValue::makeBool(h.isInstrument()));
    o.set("latencySamples", JsonValue::makeInt(static_cast<int64_t>(latency)));
    o.set("compensated", JsonValue::makeBool(compensate));
    o.set("inputFrames", JsonValue::makeInt(static_cast<int64_t>(in.frames)));
    o.set("inputPeak", JsonValue::makeNumber(inputPeak));
    o.set("outputFrames", JsonValue::makeInt(static_cast<int64_t>(outFrames)));
    o.set("sampleRate", JsonValue::makeInt(in.sampleRate));
    o.set("peak", JsonValue::makeNumber(peak));
    o.set("requestedRangePeak", JsonValue::makeNumber(requestedRangePeak));
    o.set("rms", JsonValue::makeNumber(outFrames ? std::sqrt(sumSq / (2.0 * static_cast<double>(outFrames))) : 0.0));
    o.set("nonFiniteSamples", JsonValue::makeInt(static_cast<int64_t>(nonFinite)));
    return emit(std::move(o));
}

// ---- stream protocol (little-endian):
//   request : u32 frames | u32 nEvents | u32 nParams | events{u32 off,u32 on,i32 pitch,f32 vel}* | params{u32 id,f64 plain}* | f32 L[frames] | f32 R[frames]
//   response: u32 frames | u32 latency | f32 L[frames] | f32 R[frames]
//   error response: u32 0xFFFFFFFF | u32 errByteLen | utf8 JSON error payload
//   control request: u32 0xFFFFFFFE | u32 playing(0/1) | u32 sigPacked((num<<16)|den) | f64 tempo
static bool readExact(void* dst, size_t n) { return std::fread(dst, 1, n, stdin) == n; }

static int failStream(const std::string& msg) {
    JsonValue o = JsonValue::makeObject();
    o.set("ok", JsonValue::makeBool(false));
    o.set("error", JsonValue::makeString(msg));
    std::string payload = o.dump();
    uint32_t hdr[2] = {0xFFFFFFFFu, static_cast<uint32_t>(payload.size())};
    std::fwrite(hdr, 1, sizeof(hdr), stdout);
    if (!payload.empty()) std::fwrite(payload.data(), 1, payload.size(), stdout);
    std::fflush(stdout);
    return 1;
}

static int cmdStream() {
#if defined(_WIN32)
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
#endif
    long long blockTimeout = static_cast<long long>(argNum("timeout-ms", 2000));
    if (blockTimeout > 0) startWatchdog();
    Hosted h;
    std::string err;
    if (!loadHosted(h, err)) return fail(err);
    TransportContextState tctx;
    tctx.playing = arg("playing", "1") != "0";
    tctx.tempo = argNum("tempo", 120.0);
    tctx.timeSigNum = static_cast<int32>(argNum("sig-num", 4));
    tctx.timeSigDen = static_cast<int32>(argNum("sig-den", 4));
    h.setTransportContext(tctx);

    JsonValue ready = JsonValue::makeObject();
    ready.set("ok", JsonValue::makeBool(true));
    ready.set("ready", JsonValue::makeBool(true));
    ready.set("latencySamples", JsonValue::makeInt(static_cast<int64_t>(h.latencySamples())));
    ready.set("maxBlock", JsonValue::makeInt(static_cast<int64_t>(h.maxBlock())));
    ready.set("instrument", JsonValue::makeBool(h.isInstrument()));
    ready.set("outputBusCount", JsonValue::makeInt(static_cast<int64_t>(h.outputBusCount())));
    emit(std::move(ready));

    // Preallocate stream buffers once outside the realtime loop
    std::vector<float> L(static_cast<size_t>(h.maxBlock()), 0.0f);
    std::vector<float> R(static_cast<size_t>(h.maxBlock()), 0.0f);
    std::vector<float> oL(static_cast<size_t>(h.maxBlock()), 0.0f);
    std::vector<float> oR(static_cast<size_t>(h.maxBlock()), 0.0f);
    std::vector<ScheduledEvent> evs;
    evs.reserve(256);

    size_t pos = 0;
    for (;;) {
        uint32_t hdr[3];
        if (!readExact(hdr, sizeof(hdr))) break;
        if (hdr[0] == 0xFFFFFFFFu) break;  // clean shutdown sentinel
        if (hdr[0] == 0xFFFFFFFEu) {       // transport context update control frame
            double tempo = 120.0;
            if (!readExact(&tempo, sizeof(tempo))) return failStream("truncated_transport_ctx");
            tctx.playing = (hdr[1] != 0);
            uint32_t packed = hdr[2];
            tctx.timeSigNum = static_cast<int32>((packed >> 16) & 0xFFFFu);
            tctx.timeSigDen = static_cast<int32>(packed & 0xFFFFu);
            tctx.tempo = tempo;
            h.setTransportContext(tctx);
            continue;
        }
        if (hdr[0] == 0xFFFFFFFDu) {       // U01: explicit output bus bitmask control frame
            h.setOutputBusMask(hdr[1]);
            continue;
        }
        if (hdr[0] == 0xFFFFFFFCu) {       // Live preset/state reload with explicit binary ACK (never silently swallow failures)
            uint32_t stateLen = hdr[1];
            if (stateLen > 64u * 1024u * 1024u) return failStream("state_frame_too_large");
            std::vector<uint8_t> rawState(stateLen);
            if (stateLen > 0 && !readExact(rawState.data(), stateLen)) return failStream("truncated_state_frame");
            bool ok = false;
            std::string stErr;
            if (stateLen > 0) {
                touchDeadline(blockTimeout > 0 ? std::max<long long>(blockTimeout, 15000) : 0);
                ok = h.setState(rawState, stErr);
                touchDeadline(0);
            } else {
                stErr = "empty_state_payload";
            }
            uint32_t ack[3] = {
                0xFFFFFFFCu,
                ok ? 1u : 0u,
                static_cast<uint32_t>(stErr.size()),
            };
            std::fwrite(ack, 1, sizeof(ack), stdout);
            if (!stErr.empty()) std::fwrite(stErr.data(), 1, stErr.size(), stdout);
            std::fflush(stdout);
            continue;
        }
        touchDeadline(blockTimeout);
        uint32_t frames = hdr[0], nEv = hdr[1], nPar = hdr[2];
        if (frames == 0 || frames > 65536 || nEv > 4096 || nPar > 4096) return failStream("invalid_stream_header");
        evs.clear();
        for (uint32_t i = 0; i < nEv; ++i) {
            uint32_t rec[4];
            if (!readExact(rec, sizeof(rec))) return failStream("truncated_events");
            float vel;
            std::memcpy(&vel, &rec[3], 4);
            evs.push_back(ScheduledEvent(rec[0], rec[1] == 1, static_cast<int>(static_cast<int32_t>(rec[2])), vel, rec[1]));
        }
        for (uint32_t i = 0; i < nPar; ++i) {
            uint32_t id;
            double v;
            if (!readExact(&id, 4) || !readExact(&v, 8)) return failStream("truncated_params");
            h.setParamPlain(id, v);
        }
        if (L.size() < frames) {
            L.resize(frames);
            R.resize(frames);
            oL.resize(frames);
            oR.resize(frames);
        }
        if (!readExact(L.data(), frames * 4) || !readExact(R.data(), frames * 4)) return failStream("truncated_audio");
        if (!h.processBlock(L.data(), R.data(), oL.data(), oR.data(), static_cast<int>(frames), evs, pos, err)) return failStream(err);
        pos += frames;
        uint32_t resp[2] = {frames, static_cast<uint32_t>(h.latencySamples())};
        std::fwrite(resp, 1, sizeof(resp), stdout);
        std::fwrite(oL.data(), 1, frames * 4, stdout);
        std::fwrite(oR.data(), 1, frames * 4, stdout);
        std::fflush(stdout);
        touchDeadline(0);
    }
    return 0;
}

#if defined(_WIN32)
#include <shellapi.h>
int cmdGui(Hosted& h, const std::string& stateOutPath);  // host_gui_win32.cpp
#else
#include <iostream>
static int cmdGuiHeadlessQa(Hosted& h, const std::string& stateOutPath) {
    if (!h.ctrl) return fail("no_edit_controller");
    h.handler.printEdits = true;
    IPlugView* view = h.ctrl->createView(ViewType::kEditor);
    if (!view) return fail("no_editor_view");
    ViewRect vr = {0, 0, 420, 180};
    view->getSize(&vr);
    int w = std::max<int>(240, vr.right - vr.left);
    int hgt = std::max<int>(160, vr.bottom - vr.top);
    std::printf("{\"ok\":true,\"event\":\"gui_open\",\"name\":\"%s\",\"hwnd\":\"qa-headless\",\"headlessQa\":true,\"width\":%d,\"height\":%d}\n",
                h.name().c_str(), w, hgt);
    std::fflush(stdout);
    std::string line;
    while (std::getline(std::cin, line)) {
        if (line.empty()) continue;
        JsonValue v;
        try { v = jmc::parseJson(line); } catch (...) { continue; }
        const auto* c = v.get("cmd");
        if (!c || !c->isString()) continue;
        if (c->strVal == "focus") {
            std::printf("{\"ok\":true,\"event\":\"gui_focused\"}\n");
            std::fflush(stdout);
        } else if (c->strVal == "set_param") {
            ParamID id = (v.get("id") && v.get("id")->isNumber()) ? static_cast<ParamID>(v.get("id")->numVal) : 0;
            double plain = (v.get("plain") && v.get("plain")->isNumber()) ? v.get("plain")->numVal : 0.0;
            h.setParamPlain(id, plain);
            double norm = h.ctrl->getParamNormalized(id);
            std::printf("{\"ok\":true,\"event\":\"param_synced\",\"id\":%u,\"plain\":%.9f,\"normalized\":%.9f}\n",
                        static_cast<unsigned>(id), plain, norm);
            std::fflush(stdout);
        } else if (c->strVal == "simulate_gui_edit") {
            ParamID id = (v.get("id") && v.get("id")->isNumber()) ? static_cast<ParamID>(v.get("id")->numVal) : 0;
            double plain = (v.get("plain") && v.get("plain")->isNumber()) ? v.get("plain")->numVal : 0.0;
            double norm = h.ctrl->plainParamToNormalized(id, plain);
            h.ctrl->setParamNormalized(id, norm);
            h.handler.beginEdit(id);
            h.handler.performEdit(id, norm);
            h.handler.endEdit(id);
            if (!stateOutPath.empty()) writeFileBytes(stateOutPath, h.getState());
        } else if (c->strVal == "save_state") {
            std::string p = (v.get("path") && v.get("path")->isString()) ? v.get("path")->strVal : stateOutPath;
            bool ok = !p.empty() && writeFileBytes(p, h.getState());
            std::printf("{\"ok\":%s,\"event\":\"state_saved\"}\n", ok ? "true" : "false");
            std::fflush(stdout);
        } else if (c->strVal == "close") {
            break;
        }
    }
    if (!stateOutPath.empty()) writeFileBytes(stateOutPath, h.getState());
    view->release();
    std::printf("{\"ok\":true,\"event\":\"gui_closed\"}\n");
    std::fflush(stdout);
    return 0;
}
#endif

int main(int argc, char** argv) {
    installCrashHandlers();
#if defined(_WIN32)
    std::vector<std::string> utf8Args;
    std::vector<char*> utf8Ptrs;
    int wargc = 0;
    LPWSTR* wargv = CommandLineToArgvW(GetCommandLineW(), &wargc);
    if (wargv && wargc > 0) {
        utf8Args.reserve(static_cast<size_t>(wargc));
        for (int i = 0; i < wargc; ++i) utf8Args.push_back(Module::wideToUtf8(wargv[i]));
        LocalFree(wargv);
        utf8Ptrs.reserve(utf8Args.size());
        for (std::string& s : utf8Args) utf8Ptrs.push_back(&s[0]);
        argc = static_cast<int>(utf8Ptrs.size());
        argv = utf8Ptrs.data();
    }
#endif
    if (argc < 2) return fail("uso: jmc-vst3-host <scan|info|render|stream|gui> [opciones]");
    std::string cmd = argv[1];
    parseArgs(argc, argv, 2);
    if (cmd == "scan") return cmdScan();
    if (cmd == "info") return cmdInfo();
    if (cmd == "render") return cmdRender();
    if (cmd == "stream") return cmdStream();
    if (cmd == "gui") {
#if defined(_WIN32)
        Hosted h;
        std::string err;
        if (!loadHosted(h, err)) return fail(err);
        return cmdGui(h, arg("state-out"));
#else
        if (arg("qa-headless-gui") == "1") {
            Hosted h;
            std::string err;
            if (!loadHosted(h, err)) return fail(err);
            return cmdGuiHeadlessQa(h, arg("state-out"));
        }
        return fail("gui_requires_windows");
#endif
    }
    if (cmd == "version" || cmd == "--version") {
        JsonValue o = JsonValue::makeObject();
        o.set("ok", JsonValue::makeBool(true));
        o.set("name", JsonValue::makeString("jmc-vst3-host"));
        o.set("version", JsonValue::makeString("3.5.1"));
        o.set("vst3Interfaces", JsonValue::makeString("v3.8.1_build_84 (MIT)"));
        return emit(std::move(o));
    }
    return fail("comando desconocido: " + cmd);
}
