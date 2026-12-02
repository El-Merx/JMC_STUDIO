/**
 * JMC Studio ATLAS — Unified Native Audio Engine (`jmc-audio-engine`).
 *
 * Fase 3 TO-BE Architecture:
 *  - Owns the entire realtime audio path: Audio Driver -> AudioGraphEngine -> Vst3UnifiedInstance
 *    -> Gain/Pan/Mute/Solo -> PDC -> Master -> SPSC Multitrack DRY Capture -> Offline WAV Bounce.
 *  - ZERO PCM samples ever cross into Node.js (no JMCP/JMCI TCP bridge).
 *  - JSON line control plane on stdin/stdout + 30 Hz telemetry stream (`absSamplePos`, meters, xruns).
 */
#include "audio_graph.h"
#include "../vst3/common/json_min.h"

#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <iostream>
#include <mutex>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

using namespace jmc::engine;
using jmc::JsonValue;

static std::mutex g_stdoutMtx;
static void emitJsonLine(const std::string& line) {
    std::lock_guard<std::mutex> lk(g_stdoutMtx);
    std::cout << line << "\n" << std::flush;
}

static std::string jsonEsc(const std::string& s) {
    std::string out;
    out.reserve(s.size() + 8);
    for (unsigned char c : s) {
        switch (c) {
            case '"': out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\n': out += "\\n"; break;
            case '\r': out += "\\r"; break;
            case '\t': out += "\\t"; break;
            default:
                if (c >= 0x20) out.push_back(static_cast<char>(c));
        }
    }
    return out;
}

static std::string serializeTelemetry(const EngineTelemetrySnapshot& s, const std::string& type) {
    std::ostringstream os;
    os << "{\"type\":\"" << type << "\""
       << ",\"absSamplePos\":" << s.absSamplePos
       << ",\"sampleRate\":" << s.sampleRate
       << ",\"blockSize\":" << s.blockSize
       << ",\"projectTimeSec\":" << s.projectTimeSec
       << ",\"tempo\":" << s.tempo
       << ",\"playing\":" << (s.playing ? "true" : "false")
       << ",\"recording\":" << (s.recording ? "true" : "false")
       << ",\"recStartSamplePos\":" << s.recStartSamplePos
       << ",\"compensatedLatencySamples\":" << s.compensatedLatencySamples
       << ",\"maxGraphLatencySamples\":" << s.maxGraphLatencySamples
       << ",\"masterPeakL\":" << s.masterPeakL
       << ",\"masterPeakR\":" << s.masterPeakR
       << ",\"callbacksProcessed\":" << s.callbacksProcessed
       << ",\"xruns\":" << s.xruns
       << ",\"overruns\":" << s.ringOverruns
       << ",\"lastBlockMs\":" << s.lastBlockMs
       << ",\"p99BlockMs\":" << s.p99BlockMs
       << ",\"loopback\":{\"running\":" << (s.loopback.running ? "true" : "false")
       << ",\"completed\":" << (s.loopback.completed ? "true" : "false")
       << ",\"inputCh\":" << s.loopback.inputCh
       << ",\"measuredSamples\":" << s.loopback.measuredSamples
       << ",\"measuredMs\":" << s.loopback.measuredMs
       << ",\"measuredPeak\":" << s.loopback.measuredPeak << "}"
       << ",\"tracks\":[";
    for (size_t i = 0; i < s.tracks.size(); ++i) {
        const auto& t = s.tracks[i];
        if (i > 0) os << ",";
        os << "{\"trackId\":" << t.trackId
           << ",\"peakL\":" << t.peakL
           << ",\"peakR\":" << t.peakR
           << ",\"rms\":" << t.rms
           << ",\"latencySamples\":" << t.latencySamples
           << ",\"pdcDelaySamples\":" << t.pdcDelaySamples
           << ",\"recArmed\":" << (t.recArmed ? "true" : "false")
           << ",\"monitorEnabled\":" << (t.monitorEnabled ? "true" : "false")
           << ",\"muted\":" << (t.muted ? "true" : "false")
           << ",\"solo\":" << (t.solo ? "true" : "false") << "}";
    }
    os << "]}";
    return os.str();
}

// ==================== RT AUDIO DRIVER HOST ====================

struct SyntheticSignalConfig {
    std::atomic<int32_t> injectCh{-1}; // -1 = none, 0..7 = inject sine into this physical channel
    std::atomic<float> injectFreqHz{1000.0f};
    std::atomic<float> injectAmp{0.5f};
    std::atomic<bool> loopbackWire{false}; // wire hwOut[0] -> hwIn[0] through loopbackDelaySamples
    std::atomic<int32_t> loopbackDelaySamples{256};
};

class UnifiedDriverRunner {
public:
    explicit UnifiedDriverRunner(AudioGraphEngine& graph) : graph_(graph) {}
    ~UnifiedDriverRunner() { stop(); }

    bool start(const std::string& backend, double sampleRate, int32_t blockSize, int32_t numInCh, std::string& errOut) {
        stop();
        if (backend != "synthetic" && backend != "loopback") {
#if !defined(_WIN32)
            errOut = "Backend " + backend + " requiere Windows (ASIO/WASAPI). Usa 'synthetic' o 'loopback' en Linux.";
            return false;
#endif
        }
        backend_ = backend;
        sampleRate_ = sampleRate > 0.0 ? sampleRate : 48000.0;
        blockSize_ = std::max<int32_t>(32, std::min<int32_t>(4096, blockSize));
        numInCh_ = std::max<int32_t>(2, std::min<int32_t>(18, numInCh));

        graph_.configureAudioFormat(sampleRate_, blockSize_);
        stopFlag_.store(false, std::memory_order_release);
        running_.store(true, std::memory_order_release);

        driverThread_ = std::thread([this]() { runLoop(); });
        return true;
    }

    void stop() {
        if (!running_.load(std::memory_order_acquire) && !driverThread_.joinable()) return;
        stopFlag_.store(true, std::memory_order_release);
        if (driverThread_.joinable()) driverThread_.join();
        running_.store(false, std::memory_order_release);
    }

    bool isRunning() const noexcept { return running_.load(std::memory_order_acquire); }
    SyntheticSignalConfig& synthConfig() noexcept { return synthCfg_; }

private:
    void runLoop() {
        RtAudioThreadGuard rtGuard;
        const int32_t n = blockSize_;
        const double sr = sampleRate_;
        const auto period = std::chrono::duration<double>(static_cast<double>(n) / sr);

        std::vector<std::vector<float>> inBufs(static_cast<size_t>(numInCh_), std::vector<float>(static_cast<size_t>(n), 0.0f));
        std::vector<const float*> inPtrs(static_cast<size_t>(numInCh_), nullptr);
        for (int32_t ch = 0; ch < numInCh_; ++ch) inPtrs[static_cast<size_t>(ch)] = inBufs[static_cast<size_t>(ch)].data();

        std::vector<float> outL(static_cast<size_t>(n), 0.0f);
        std::vector<float> outR(static_cast<size_t>(n), 0.0f);
        float* outPtrs[2] = {outL.data(), outR.data()};

        // Circular loopback wire buffer (max 65536 samples)
        constexpr size_t kLbCap = 65536;
        constexpr size_t kLbMask = kLbCap - 1;
        std::vector<float> lbWire(kLbCap, 0.0f);
        size_t lbWp = 0;
        double phase = 0.0;

        auto nextWake = std::chrono::steady_clock::now();
        while (!stopFlag_.load(std::memory_order_acquire)) {
            for (auto& b : inBufs) std::fill(b.begin(), b.end(), 0.0f);

            const int32_t injCh = synthCfg_.injectCh.load(std::memory_order_relaxed);
            if (injCh >= 0 && injCh < numInCh_) {
                const double freq = static_cast<double>(synthCfg_.injectFreqHz.load(std::memory_order_relaxed));
                const float amp = synthCfg_.injectAmp.load(std::memory_order_relaxed);
                const double inc = (2.0 * 3.14159265358979323846 * freq) / sr;
                auto& dst = inBufs[static_cast<size_t>(injCh)];
                for (int32_t i = 0; i < n; ++i) {
                    dst[static_cast<size_t>(i)] = static_cast<float>(std::sin(phase)) * amp;
                    phase += inc;
                    if (phase > 6.28318530717958647692) phase -= 6.28318530717958647692;
                }
            }

            const bool useLoopback = synthCfg_.loopbackWire.load(std::memory_order_relaxed) || (backend_ == "loopback");
            const size_t lbDelay = static_cast<size_t>(std::max<int32_t>(0, std::min<int32_t>(static_cast<int32_t>(kLbCap - 1), synthCfg_.loopbackDelaySamples.load(std::memory_order_relaxed))));
            if (useLoopback) {
                auto& dst0 = inBufs[0];
                for (int32_t i = 0; i < n; ++i) {
                    const size_t rp = (lbWp + static_cast<size_t>(i) - lbDelay) & kLbMask;
                    dst0[static_cast<size_t>(i)] += lbWire[rp];
                }
            }

            graph_.processAudioCallback(inPtrs.data(), numInCh_, outPtrs, 2, n);

            if (useLoopback) {
                for (int32_t i = 0; i < n; ++i) {
                    lbWire[lbWp] = outL[static_cast<size_t>(i)];
                    lbWp = (lbWp + 1) & kLbMask;
                }
            }

            nextWake += std::chrono::duration_cast<std::chrono::steady_clock::duration>(period);
            const auto now = std::chrono::steady_clock::now();
            if (nextWake > now) {
                std::this_thread::sleep_until(nextWake);
            } else if (now - nextWake > std::chrono::milliseconds(50)) {
                nextWake = now;
            }
        }
    }

    AudioGraphEngine& graph_;
    SyntheticSignalConfig synthCfg_;
    std::string backend_ = "synthetic";
    double sampleRate_ = 48000.0;
    int32_t blockSize_ = 256;
    int32_t numInCh_ = 8;
    std::atomic<bool> running_{false};
    std::atomic<bool> stopFlag_{false};
    std::thread driverThread_;
};

// ==================== JSON HELPERS ====================

static const JsonValue* jFind(const JsonValue& obj, const std::string& key) {
    if (obj.type != JsonValue::Object) return nullptr;
    for (const auto& kv : obj.objVal) {
        if (kv.first == key) return &kv.second;
    }
    return nullptr;
}
static std::string jStr(const JsonValue& obj, const std::string& key, const std::string& def = "") {
    const auto* v = jFind(obj, key);
    return (v && v->type == JsonValue::String) ? v->strVal : def;
}
static double jNum(const JsonValue& obj, const std::string& key, double def = 0.0) {
    const auto* v = jFind(obj, key);
    return (v && v->type == JsonValue::Number) ? v->numVal : def;
}
static bool jBool(const JsonValue& obj, const std::string& key, bool def = false) {
    const auto* v = jFind(obj, key);
    return (v && v->type == JsonValue::Bool) ? v->boolVal : def;
}

int main(int argc, char** argv) {
    for (int i = 1; i < argc; ++i) {
        if (std::string(argv[i]) == "--version") {
            emitJsonLine("{\"engine\":\"jmc-audio-engine\",\"version\":\"3.5.4-unified\",\"sdk\":\"Steinberg VST3 SDK 3.8.1 (MIT)\",\"ok\":true}");
            return 0;
        }
    }

    Vst3UiThread uiThread;
    if (!uiThread.start()) {
        emitJsonLine("{\"type\":\"fatal\",\"ok\":false,\"error\":\"No se pudo iniciar Vst3UiThread\"}");
        return 1;
    }

    AudioGraphEngine graph(uiThread);
    uiThread.setPeriodicCallback([&graph]() {
        graph.pollUiUpdatesOnUiThread();
    });

    UnifiedDriverRunner driver(graph);
    std::atomic<bool> telemetryStop{false};
    std::atomic<bool> telemetryEnabled{true};

    // 30 Hz telemetry emitter (control plane only — zero PCM samples!)
    std::thread telemetryThread([&]() {
        while (!telemetryStop.load(std::memory_order_acquire)) {
            std::this_thread::sleep_for(std::chrono::milliseconds(33));
            if (telemetryEnabled.load(std::memory_order_acquire) && driver.isRunning()) {
                emitJsonLine(serializeTelemetry(graph.getTelemetry(), "telemetry"));
            }
        }
    });

    emitJsonLine("{\"type\":\"ready\",\"engine\":\"jmc-audio-engine\",\"protocol\":\"atlas-unified-v1\",\"ok\":true}");

    std::string line;
    while (std::getline(std::cin, line)) {
        if (line.empty()) continue;
        JsonValue msg;
        try {
            msg = jmc::parseJson(line);
        } catch (...) {
            emitJsonLine("{\"type\":\"ack\",\"ok\":false,\"error\":\"JSON invalido\"}");
            continue;
        }
        if (msg.type != JsonValue::Object) {
            emitJsonLine("{\"type\":\"ack\",\"ok\":false,\"error\":\"JSON invalido\"}");
            continue;
        }
        const std::string cmd = jStr(msg, "cmd");
        const std::string reqId = jStr(msg, "reqId");
        auto ack = [&](bool ok, const std::string& extra = "") {
            std::ostringstream os;
            os << "{\"type\":\"ack\",\"cmd\":\"" << jsonEsc(cmd) << "\"";
            if (!reqId.empty()) os << ",\"reqId\":\"" << jsonEsc(reqId) << "\"";
            os << ",\"ok\":" << (ok ? "true" : "false");
            if (!extra.empty()) os << "," << extra;
            os << "}";
            emitJsonLine(os.str());
        };

        if (cmd == "quit") {
            ack(true);
            break;
        } else if (cmd == "open_device") {
            std::string backend = jStr(msg, "backend", "synthetic");
            double sr = jNum(msg, "sampleRate", 48000.0);
            int32_t bs = static_cast<int32_t>(jNum(msg, "blockSize", 256));
            int32_t numIn = static_cast<int32_t>(jNum(msg, "inputChannels", 8));
            std::string err;
            bool ok = driver.start(backend, sr, bs, numIn, err);
            ack(ok, ok ? ("\"backend\":\"" + jsonEsc(backend) + "\",\"sampleRate\":" + std::to_string(sr) + ",\"blockSize\":" + std::to_string(bs))
                       : ("\"error\":\"" + jsonEsc(err) + "\""));
        } else if (cmd == "close_device") {
            driver.stop();
            ack(true);
        } else if (cmd == "configure_track") {
            TrackConfigPatch p;
            p.trackId = static_cast<int32_t>(jNum(msg, "trackId", 1));
            p.kind = (jStr(msg, "kind", "audio") == "instrument") ? TrackKind::Instrument : TrackKind::Audio;
            p.input.enabled = jBool(msg, "inputEnabled", false);
            p.input.stereo = jBool(msg, "stereo", false);
            p.input.chL = static_cast<int32_t>(jNum(msg, "chL", 0));
            p.input.chR = static_cast<int32_t>(jNum(msg, "chR", 1));
            p.recArmed = jBool(msg, "recArmed", false);
            p.monitorEnabled = jBool(msg, "monitorEnabled", false);
            p.muted = jBool(msg, "muted", false);
            p.solo = jBool(msg, "solo", false);
            p.gain = static_cast<float>(jNum(msg, "gain", 1.0));
            p.pan = static_cast<float>(jNum(msg, "pan", 0.0));
            bool ok = graph.configureTrack(p);
            ack(ok);
        } else if (cmd == "remove_track") {
            bool ok = graph.removeTrack(static_cast<int32_t>(jNum(msg, "trackId", 0)));
            ack(ok);
        } else if (cmd == "load_plugin") {
            int32_t tid = static_cast<int32_t>(jNum(msg, "trackId", 1));
            bool isInst = jBool(msg, "isInstrument", false);
            int slot = static_cast<int>(jNum(msg, "slot", 0));
            std::string path = jStr(msg, "path");
            int classIdx = static_cast<int>(jNum(msg, "classIndex", 0));
            std::string err;
            bool ok = isInst ? graph.loadInstrument(tid, path, classIdx, err)
                             : graph.loadInsert(tid, slot, path, classIdx, err);
            ack(ok, ok ? "" : ("\"error\":\"" + jsonEsc(err) + "\""));
        } else if (cmd == "unload_plugin") {
            int32_t tid = static_cast<int32_t>(jNum(msg, "trackId", 1));
            bool isInst = jBool(msg, "isInstrument", false);
            int slot = static_cast<int>(jNum(msg, "slot", 0));
            bool ok = isInst ? graph.unloadInstrument(tid) : graph.unloadInsert(tid, slot);
            ack(ok);
        } else if (cmd == "open_editor") {
            int32_t tid = static_cast<int32_t>(jNum(msg, "trackId", 1));
            bool isInst = jBool(msg, "isInstrument", false);
            int slot = static_cast<int>(jNum(msg, "slot", 0));
            std::string title = jStr(msg, "title", "ATLAS VST3");
            std::string err;
            bool ok = graph.openPluginEditor(tid, isInst, slot, title, err);
            ack(ok, ok ? "" : ("\"error\":\"" + jsonEsc(err) + "\""));
        } else if (cmd == "close_editor") {
            int32_t tid = static_cast<int32_t>(jNum(msg, "trackId", 1));
            bool isInst = jBool(msg, "isInstrument", false);
            int slot = static_cast<int>(jNum(msg, "slot", 0));
            bool ok = graph.closePluginEditor(tid, isInst, slot);
            ack(ok);
        } else if (cmd == "set_param") {
            int32_t tid = static_cast<int32_t>(jNum(msg, "trackId", 1));
            bool isInst = jBool(msg, "isInstrument", false);
            int slot = static_cast<int>(jNum(msg, "slot", 0));
            uint32_t pid = static_cast<uint32_t>(jNum(msg, "paramId", 0));
            double val = jNum(msg, "value", 0.0);
            ack(graph.setPluginParam(tid, isInst, slot, pid, val));
        } else if (cmd == "send_midi") {
            int32_t tid = static_cast<int32_t>(jNum(msg, "trackId", 1));
            RtMidiEvent ev{};
            std::string kind = jStr(msg, "kind", "noteOn");
            if (kind == "noteOn") ev.kind = RtMidiEvent::Kind::NoteOn;
            else if (kind == "noteOff") ev.kind = RtMidiEvent::Kind::NoteOff;
            else if (kind == "cc") ev.kind = RtMidiEvent::Kind::ControlChange;
            else if (kind == "pitchBend") ev.kind = RtMidiEvent::Kind::PitchBend;
            ev.channel = static_cast<int16_t>(jNum(msg, "channel", 0));
            ev.data1 = static_cast<int16_t>(jNum(msg, "data1", 60));
            ev.value = static_cast<float>(jNum(msg, "value", 0.8));
            ev.sampleOffset = static_cast<int32_t>(jNum(msg, "sampleOffset", 0));
            ack(graph.enqueueLiveMidi(tid, ev));
        } else if (cmd == "set_clip_impulse") {
            // Helper command for sample-exact audio clip playback & T-03 overdub alignment verification
            int32_t tid = static_cast<int32_t>(jNum(msg, "trackId", 1));
            int64_t startSample = static_cast<int64_t>(jNum(msg, "startSample", 0));
            int32_t lengthSamples = static_cast<int32_t>(jNum(msg, "lengthSamples", 4800));
            int32_t impulseAt = static_cast<int32_t>(jNum(msg, "impulseAt", 1000));
            float amp = static_cast<float>(jNum(msg, "amplitude", 0.9));
            std::vector<float> buf(static_cast<size_t>(std::max<int32_t>(1, lengthSamples)), 0.0f);
            for (int32_t k = 0; k < 4 && (impulseAt + k) < lengthSamples; ++k) {
                buf[static_cast<size_t>(impulseAt + k)] = amp;
            }
            ack(graph.setTrackAudioClip(tid, startSample, buf, buf));
        } else if (cmd == "set_clip_midi") {
            int32_t tid = static_cast<int32_t>(jNum(msg, "trackId", 1));
            std::vector<MidiClipNote> notes;
            const auto* notesVal = jFind(msg, "notes");
            if (notesVal && notesVal->type == JsonValue::Array) {
                for (const auto& nv : notesVal->arrVal) {
                    if (nv.type != JsonValue::Object) continue;
                    MidiClipNote n;
                    n.startSample = static_cast<int64_t>(jNum(nv, "startSample", 0));
                    n.endSample = static_cast<int64_t>(jNum(nv, "endSample", 24000));
                    n.channel = static_cast<int16_t>(jNum(nv, "channel", 0));
                    n.pitch = static_cast<int16_t>(jNum(nv, "pitch", 60));
                    n.velocity = static_cast<float>(jNum(nv, "velocity", 0.8));
                    notes.push_back(n);
                }
            }
            ack(graph.setTrackMidiNotes(tid, std::move(notes)));
        } else if (cmd == "set_synthetic_signal") {
            driver.synthConfig().injectCh.store(static_cast<int32_t>(jNum(msg, "channel", -1)), std::memory_order_release);
            driver.synthConfig().injectFreqHz.store(static_cast<float>(jNum(msg, "freqHz", 1000.0)), std::memory_order_release);
            driver.synthConfig().injectAmp.store(static_cast<float>(jNum(msg, "amplitude", 0.5)), std::memory_order_release);
            driver.synthConfig().loopbackWire.store(jBool(msg, "loopbackWire", false), std::memory_order_release);
            driver.synthConfig().loopbackDelaySamples.store(static_cast<int32_t>(jNum(msg, "loopbackDelaySamples", 256)), std::memory_order_release);
            ack(true);
        } else if (cmd == "transport_play") {
            graph.setTransportPlaying(true);
            ack(true);
        } else if (cmd == "transport_stop") {
            graph.setTransportPlaying(false);
            ack(true);
        } else if (cmd == "transport_seek") {
            graph.seekSamples(static_cast<int64_t>(jNum(msg, "samplePos", 0)));
            ack(true);
        } else if (cmd == "set_tempo") {
            graph.setTransportTempo(jNum(msg, "tempo", 120.0),
                                    static_cast<int32_t>(jNum(msg, "sigNum", 4)),
                                    static_cast<int32_t>(jNum(msg, "sigDen", 4)));
            ack(true);
        } else if (cmd == "set_metronome") {
            graph.setMetronome(jBool(msg, "enabled", false), static_cast<float>(jNum(msg, "gain", 0.35)));
            ack(true);
        } else if (cmd == "set_master") {
            graph.setMaster(static_cast<float>(jNum(msg, "gain", 1.0)), jBool(msg, "muted", false));
            ack(true);
        } else if (cmd == "set_latency_comp") {
            graph.setCompensatedLatencySamples(static_cast<int32_t>(jNum(msg, "samples", 0)));
            ack(true);
        } else if (cmd == "start_recording_at") {
            int64_t targetPos = static_cast<int64_t>(jNum(msg, "targetSamplePos", 0));
            std::string outDir = jStr(msg, "outDir", ".");
            std::string err;
            bool ok = graph.startRecordingAt(targetPos, outDir, err);
            ack(ok, ok ? "" : ("\"error\":\"" + jsonEsc(err) + "\""));
        } else if (cmd == "stop_recording") {
            auto files = graph.stopRecording();
            std::ostringstream os;
            os << "\"files\":[";
            for (size_t i = 0; i < files.size(); ++i) {
                if (i > 0) os << ",";
                os << "{\"trackId\":" << files[i].trackId
                   << ",\"filePath\":\"" << jsonEsc(files[i].filePath) << "\""
                   << ",\"framesWritten\":" << files[i].framesWritten
                   << ",\"framesTrimmed\":" << files[i].framesTrimmed
                   << ",\"overruns\":" << files[i].ringOverruns << "}";
            }
            os << "]";
            ack(true, os.str());
        } else if (cmd == "loopback_pulse") {
            graph.triggerLoopbackPulse(static_cast<int32_t>(jNum(msg, "inputCh", 0)));
            ack(true);
        } else if (cmd == "render_offline_wav") {
            std::string outPath = jStr(msg, "outPath");
            double startSec = jNum(msg, "startSec", 0.0);
            double endSec = jNum(msg, "endSec", 1.0);
            bool pcm24 = jBool(msg, "pcm24", false);
            std::string err;
            bool ok = graph.renderOfflineWav(outPath, startSec, endSec, pcm24, err);
            ack(ok, ok ? ("\"outPath\":\"" + jsonEsc(outPath) + "\"") : ("\"error\":\"" + jsonEsc(err) + "\""));
        } else if (cmd == "set_telemetry") {
            telemetryEnabled.store(jBool(msg, "enabled", true), std::memory_order_release);
            ack(true);
        } else if (cmd == "status") {
            emitJsonLine(serializeTelemetry(graph.getTelemetry(), "status"));
        } else {
            ack(false, "\"error\":\"Comando desconocido\"");
        }
    }

    telemetryStop.store(true, std::memory_order_release);
    if (telemetryThread.joinable()) telemetryThread.join();
    driver.stop();
    graph.stopRecording();
    uiThread.stop();
    return 0;
}
