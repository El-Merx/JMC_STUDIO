/**
 * JMC Studio ATLAS 4.0 — Unified Native Audio Engine (`jmc-audio-engine`).
 *
 * TO-BE Architecture:
 *  - Real physical ASIO (priority) and WASAPI Exclusive/Shared full-duplex drivers (`win_audio_driver.cpp`)
 *    invoking `AudioGraphEngine::processAudioCallback` directly from hardware callbacks.
 *  - Real WinMM MIDI input (`PhysicalMidiInputManager`) routing directly to armed/monitored Instrument tracks.
 *  - Single-instance Steinberg VST3 SDK 3.8.1 (MIT) host (`Vst3UnifiedInstance`) with multi-out & tresult validation.
 *  - Persistent Group Buses (`EngineBus`), real WAV clip loader, separated formal clocks, SPSC DRY capture,
 *    and isolated Offline WAV bounce.
 *  - ZERO PCM samples ever cross into Node.js (no JMCP/JMCI TCP bridge).
 *  - JSON line control plane on stdin/stdout + 30 Hz telemetry stream.
 */
#include "audio_graph.h"
#include "win_audio_driver.h"
#include "../vst3/common/json_min.h"

#include <algorithm>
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

struct DriverRuntimeStatus {
    std::string effectiveBackend = "none";
    std::string driverName;
    bool isPhysical = false;
    bool disconnected = false;
    int32_t inputChannels = 0;
    int32_t outputChannels = 0;
    uint64_t deviceXruns = 0;
    int32_t midiPortsOpen = 0;
};

static std::string serializeTelemetry(const EngineTelemetrySnapshot& s,
                                      const DriverRuntimeStatus& drv,
                                      const std::string& type) {
    std::ostringstream os;
    os << "{\"type\":\"" << type << "\""
       << ",\"effectiveBackend\":\"" << jsonEsc(drv.effectiveBackend) << "\""
       << ",\"driverName\":\"" << jsonEsc(drv.driverName) << "\""
       << ",\"isPhysical\":" << (drv.isPhysical ? "true" : "false")
       << ",\"disconnected\":" << (drv.disconnected ? "true" : "false")
       << ",\"inputChannels\":" << drv.inputChannels
       << ",\"outputChannels\":" << drv.outputChannels
       << ",\"midiPortsOpen\":" << drv.midiPortsOpen
       << ",\"absSamplePos\":" << s.absSamplePos
       << ",\"deviceSamplePos\":" << s.deviceSamplePos
       << ",\"projectSamplePos\":" << s.projectSamplePos
       << ",\"transportAnchorSample\":" << s.transportAnchorSample
       << ",\"audibleSamplePos\":" << s.audibleSamplePos
       << ",\"clockEpoch\":" << s.clockEpoch
       << ",\"sampleRate\":" << s.sampleRate
       << ",\"blockSize\":" << s.blockSize
       << ",\"inputLatencySamples\":" << s.inputLatencySamples
       << ",\"outputLatencySamples\":" << s.outputLatencySamples
       << ",\"projectTimeSec\":" << s.projectTimeSec
       << ",\"tempo\":" << s.tempo
       << ",\"timeSigNum\":" << s.timeSigNum
       << ",\"timeSigDen\":" << s.timeSigDen
       << ",\"playing\":" << (s.playing ? "true" : "false")
       << ",\"recording\":" << (s.recording ? "true" : "false")
       << ",\"loopEnabled\":" << (s.loopEnabled ? "true" : "false")
       << ",\"loopStartSample\":" << s.loopStartSample
       << ",\"loopEndSample\":" << s.loopEndSample
       << ",\"recStartSamplePos\":" << s.recStartSamplePos
       << ",\"compensatedLatencySamples\":" << s.compensatedLatencySamples
       << ",\"maxGraphLatencySamples\":" << s.maxGraphLatencySamples
       << ",\"masterPeakL\":" << s.masterPeakL
       << ",\"masterPeakR\":" << s.masterPeakR
       << ",\"callbacksProcessed\":" << s.callbacksProcessed
       << ",\"callbacksSkipped\":" << s.callbacksSkipped
       << ",\"parallelBlocks\":" << s.parallelBlocks
       << ",\"clipReloadsAvoided\":" << s.clipReloadsAvoided
       << ",\"parallelTracksEnabled\":" << (s.parallelTracksEnabled ? "true" : "false")
       << ",\"truncatedFrames\":" << s.truncatedFrames
       << ",\"xruns\":" << (s.xruns + drv.deviceXruns)
       << ",\"profiledXruns\":" << s.profiledXruns
       << ",\"cpuDeadlineMisses\":" << s.cpuDeadlineMisses
       << ",\"lastXrunWallMs\":" << s.lastXrunWallMs
       << ",\"lastXrunCpuMs\":" << s.lastXrunCpuMs
       << ",\"lastXrunStagesCpuMs\":{";
    for (size_t i = 0; i < kCallbackStages; ++i) {
        if (i) os << ',';
        os << '\"' << kCallbackStageNames[i] << "\":" << s.lastXrunStages.stageNs[i] / 1e6;
    }
    os << "}"
       << ",\"lastXrunPluginCpuMs\":" << s.lastXrunStages.longestPluginNs / 1e6
       << ",\"lastXrunPluginTrack\":" << s.lastXrunStages.longestPluginTrack
       << ",\"lastXrunPluginSlot\":" << s.lastXrunStages.longestPluginSlot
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
           << ",\"outputBusId\":\"" << jsonEsc(t.outputBusId) << "\""
           << ",\"preFxPeakL\":" << t.preFxPeakL
           << ",\"preFxPeakR\":" << t.preFxPeakR
           << ",\"postFxPeakL\":" << t.postFxPeakL
           << ",\"postFxPeakR\":" << t.postFxPeakR
           << ",\"prePeakL\":" << t.prePeakL
           << ",\"prePeakR\":" << t.prePeakR
           << ",\"peakL\":" << t.peakL
           << ",\"peakR\":" << t.peakR
           << ",\"rms\":" << t.rms
           << ",\"latencySamples\":" << t.latencySamples
           << ",\"pdcDelaySamples\":" << t.pdcDelaySamples
           << ",\"clipCount\":" << t.clipCount
           << ",\"insertCount\":" << t.insertCount
           << ",\"clipSamplesRead\":" << t.clipSamplesRead
           << ",\"midiEventsDelivered\":" << t.midiEventsDelivered
           << ",\"frozenActive\":" << (t.frozenActive ? "true" : "false")
           << ",\"recArmed\":" << (t.recArmed ? "true" : "false")
           << ",\"monitorEnabled\":" << (t.monitorEnabled ? "true" : "false")
           << ",\"muted\":" << (t.muted ? "true" : "false")
           << ",\"solo\":" << (t.solo ? "true" : "false")
           << ",\"invalidInput\":" << (t.invalidInput ? "true" : "false")
           << ",\"vstDiag\":{\"blocksRequested\":" << t.vstDiag.blocksRequested
           << ",\"blocksSucceeded\":" << t.vstDiag.blocksSucceeded
           << ",\"blocksFailed\":" << t.vstDiag.blocksFailed
           << ",\"lastProcessResult\":" << t.vstDiag.lastProcessResult
           << ",\"eventsSubmitted\":" << t.vstDiag.eventsSubmitted
           << ",\"eventsProcessed\":" << t.vstDiag.eventsProcessed
           << ",\"audioProduced\":" << (t.vstDiag.audioProduced ? "true" : "false") << "}}";
    }
    os << "],\"buses\":[";
    for (size_t i = 0; i < s.buses.size(); ++i) {
        const auto& b = s.buses[i];
        if (i > 0) os << ",";
        os << "{\"busId\":\"" << jsonEsc(b.busId) << "\""
           << ",\"name\":\"" << jsonEsc(b.name) << "\""
           << ",\"outputBusId\":\"" << jsonEsc(b.outputBusId) << "\""
           << ",\"peakL\":" << b.peakL
           << ",\"peakR\":" << b.peakR
           << ",\"rms\":" << b.rms
           << ",\"latencySamples\":" << b.latencySamples
           << ",\"muted\":" << (b.muted ? "true" : "false")
           << ",\"solo\":" << (b.solo ? "true" : "false") << "}";
    }
    os << "]}";
    return os.str();
}

// ==================== RT AUDIO DRIVER HOST ====================

struct SyntheticSignalConfig {
    std::atomic<int32_t> injectCh{-1};
    std::atomic<float> injectFreqHz{1000.0f};
    std::atomic<float> injectAmp{0.5f};
    std::atomic<bool> loopbackWire{false};
    std::atomic<int32_t> loopbackDelaySamples{256};
};

class UnifiedDriverRunner {
public:
    explicit UnifiedDriverRunner(AudioGraphEngine& graph) : graph_(graph) {}
    ~UnifiedDriverRunner() { stop(); }

    bool start(const PhysicalDriverConfig& cfg, int32_t synthNumInCh, PhysicalDriverInfo& outInfo, std::string& errOut) {
        stop();

        // STRICT SEPARATION: Physical backends NEVER fall back to synthetic!
        if (cfg.backend == "asio" || cfg.backend == "wasapi-exclusive" || cfg.backend == "wasapi-shared") {
            auto drv = createPhysicalAudioDriver(cfg.backend, errOut);
            if (!drv) return false;
            if (!drv->open(cfg, outInfo, errOut)) return false;

            graph_.configureAudioFormat(outInfo.effectiveSampleRate, outInfo.effectiveBufferSize);
            graph_.setHardwareLatencies(outInfo.inputLatencySamples, outInfo.outputLatencySamples);

            uint64_t lastEpoch = drv->clockEpoch();
            auto cb = [this, lastEpoch](const float* const* hwIn,
                                        int32_t numIn,
                                        float* const* hwOut,
                                        int32_t numOut,
                                        int32_t numFrames,
                                        uint64_t hwEpoch) mutable {
                if (hwEpoch != lastEpoch) {
                    lastEpoch = hwEpoch;
                    graph_.bumpClockEpoch();
                }
                graph_.processAudioCallback(hwIn, numIn, hwOut, numOut, numFrames);
            };

            if (!drv->start(std::move(cb), errOut)) {
                drv->stop();
                return false;
            }
            physDriver_ = std::move(drv);
            backend_ = cfg.backend;
            driverName_ = outInfo.driverName;
            isPhysical_ = true;
            sampleRate_ = outInfo.effectiveSampleRate;
            blockSize_ = outInfo.effectiveBufferSize;
            numInCh_ = outInfo.inputChannels;
            numOutCh_ = outInfo.outputChannels;
            running_.store(true, std::memory_order_release);
            return true;
        }

        if (cfg.backend != "synthetic" && cfg.backend != "loopback") {
            errOut = "Backend no soportado: " + cfg.backend + ". Usa asio, wasapi-exclusive, wasapi-shared, synthetic o loopback.";
            return false;
        }

        // Dev/CI synthetic/loopback test backend (explicitly flagged isPhysical = false)
        backend_ = cfg.backend;
        driverName_ = (cfg.backend == "loopback") ? "ATLAS CI Loopback Harness" : "ATLAS CI Synthetic Harness";
        isPhysical_ = false;
        sampleRate_ = cfg.sampleRate > 0.0 ? cfg.sampleRate : 48000.0;
        blockSize_ = std::max<int32_t>(32, std::min<int32_t>(4096, cfg.bufferSize));
        numInCh_ = std::max<int32_t>(2, std::min<int32_t>(18, synthNumInCh));
        numOutCh_ = 2;

        outInfo = {};
        outInfo.backend = backend_;
        outInfo.driverName = driverName_;
        outInfo.isPhysical = false;
        outInfo.effectiveSampleRate = sampleRate_;
        outInfo.effectiveBufferSize = blockSize_;
        outInfo.inputChannels = numInCh_;
        outInfo.outputChannels = numOutCh_;

        graph_.configureAudioFormat(sampleRate_, blockSize_);
        graph_.setHardwareLatencies(0, 0);
        stopFlag_.store(false, std::memory_order_release);
        running_.store(true, std::memory_order_release);

        driverThread_ = std::thread([this]() { runSyntheticLoop(); });
        return true;
    }

    void stop() {
        if (physDriver_) {
            physDriver_->stop();
            physDriver_.reset();
        }
        if (running_.load(std::memory_order_acquire) || driverThread_.joinable()) {
            stopFlag_.store(true, std::memory_order_release);
            if (driverThread_.joinable()) driverThread_.join();
            running_.store(false, std::memory_order_release);
        }
        isPhysical_ = false;
        backend_ = "none";
        driverName_.clear();
    }

    bool isRunning() const noexcept {
        if (physDriver_) return physDriver_->isRunning();
        return running_.load(std::memory_order_acquire);
    }

    DriverRuntimeStatus status(int32_t midiPorts) const {
        DriverRuntimeStatus st;
        st.effectiveBackend = backend_;
        st.driverName = driverName_;
        st.isPhysical = isPhysical_;
        st.disconnected = physDriver_ ? physDriver_->isDisconnected() : false;
        st.inputChannels = numInCh_;
        st.outputChannels = numOutCh_;
        st.deviceXruns = physDriver_ ? physDriver_->deviceXruns() : 0;
        st.midiPortsOpen = midiPorts;
        return st;
    }

    SyntheticSignalConfig& synthConfig() noexcept { return synthCfg_; }

private:
    void runSyntheticLoop() {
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
    std::unique_ptr<IPhysicalAudioDriver> physDriver_;
    std::string backend_ = "none";
    std::string driverName_;
    bool isPhysical_ = false;
    double sampleRate_ = 48000.0;
    int32_t blockSize_ = 256;
    int32_t numInCh_ = 8;
    int32_t numOutCh_ = 2;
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
    bool externalMidi = false;
    for (int i = 1; i < argc; ++i) {
        if (std::string(argv[i]) == "--external-midi") externalMidi = true;
        if (std::string(argv[i]) == "--version") {
            emitJsonLine("{\"engine\":\"jmc-audio-engine\",\"version\":\"4.1.6-unified\",\"sdk\":\"Steinberg VST3 SDK 3.8.1 (MIT)\",\"ok\":true}");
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

    PhysicalMidiInputManager midiManager;
    std::string midiErr;
    // In desktop mode the WebMIDI router is the sole physical MIDI ingress.
    // Standalone/native certification retains direct WinMM input.
    if (!externalMidi) {
        midiManager.startAll([&graph](const IncomingPhysicalMidi& m) {
            graph.routePhysicalMidi(m.deviceId, m.event);
        }, midiErr);
    }

    UnifiedDriverRunner driver(graph);
    std::atomic<bool> telemetryStop{false};
    std::atomic<bool> telemetryEnabled{true};

    // 30 Hz telemetry emitter (control plane only — zero PCM samples!)
    std::thread telemetryThread([&]() {
        while (!telemetryStop.load(std::memory_order_acquire)) {
            std::this_thread::sleep_for(std::chrono::milliseconds(33));
            if (telemetryEnabled.load(std::memory_order_acquire) && driver.isRunning()) {
                emitJsonLine(serializeTelemetry(graph.getTelemetry(), driver.status(midiManager.openPortCount()), "telemetry"));
            }
        }
    });

    emitJsonLine(std::string("{\"type\":\"ready\",\"engine\":\"jmc-audio-engine\",\"version\":\"4.1.6-unified\",\"protocol\":\"atlas-unified-v2\",\"ok\":true,\"midiInputOwner\":\"") + (externalMidi ? "external" : "native") + "\"}");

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

        if (graph.masterCaptureInProgress() && cmd != "master_capture_status" && cmd != "master_capture_finish" && cmd != "status" && cmd != "quit") {
            ack(false, "\"error\":\"Captura maestra activa; comando de modificación bloqueado.\"");
            continue;
        }
        if (cmd == "quit") {
            ack(true);
            break;
        } else if (cmd == "list_devices") {
            auto devRes = enumeratePhysicalDevices();
            std::ostringstream os;
            os << "\"audioDevices\":[";
            for (size_t i = 0; i < devRes.audioDevices.size(); ++i) {
                const auto& d = devRes.audioDevices[i];
                if (i > 0) os << ",";
                os << "{\"backend\":\"" << jsonEsc(d.backend) << "\""
                   << ",\"id\":\"" << jsonEsc(d.id) << "\""
                   << ",\"name\":\"" << jsonEsc(d.name) << "\""
                   << ",\"flow\":\"" << jsonEsc(d.flow) << "\""
                   << ",\"physical\":" << (d.physical ? "true" : "false")
                   << ",\"fullDuplex\":" << (d.fullDuplex ? "true" : "false")
                   << ",\"inputChannels\":" << d.inputChannels
                   << ",\"outputChannels\":" << d.outputChannels
                   << ",\"defaultSampleRate\":" << d.defaultSampleRate << "}";
            }
            os << "],\"midiDevices\":[";
            for (size_t i = 0; i < devRes.midiDevices.size(); ++i) {
                const auto& m = devRes.midiDevices[i];
                if (i > 0) os << ",";
                os << "{\"index\":" << m.index
                   << ",\"id\":\"" << jsonEsc(m.id) << "\""
                   << ",\"name\":\"" << jsonEsc(m.name) << "\""
                   << ",\"direction\":\"" << jsonEsc(m.direction) << "\"}";
            }
            os << "]";
            ack(true, os.str());
        } else if (cmd == "open_device") {
            graph.setDiagnosticTestTone(false);
            PhysicalDriverConfig cfg;
            cfg.backend = jStr(msg, "backend", "synthetic");
            cfg.inputDeviceId = jStr(msg, "inputDeviceId", jStr(msg, "deviceId", ""));
            cfg.outputDeviceId = jStr(msg, "outputDeviceId", "");
            cfg.sampleRate = jNum(msg, "sampleRate", 48000.0);
            cfg.bufferSize = static_cast<int32_t>(jNum(msg, "blockSize", jNum(msg, "bufferSize", 256)));
            cfg.outPairL = static_cast<int32_t>(jNum(msg, "outPairL", 0));
            cfg.outPairR = static_cast<int32_t>(jNum(msg, "outPairR", 1));
            int32_t numIn = static_cast<int32_t>(jNum(msg, "inputChannels", 8));
            PhysicalDriverInfo info{};
            std::string err;
            bool ok = driver.start(cfg, numIn, info, err);
            if (ok) {
                std::ostringstream os;
                os << "\"backend\":\"" << jsonEsc(info.backend) << "\""
                   << ",\"driverName\":\"" << jsonEsc(info.driverName) << "\""
                   << ",\"isPhysical\":" << (info.isPhysical ? "true" : "false")
                   << ",\"sampleRate\":" << info.effectiveSampleRate
                   << ",\"blockSize\":" << info.effectiveBufferSize
                   << ",\"inputChannels\":" << info.inputChannels
                   << ",\"outputChannels\":" << info.outputChannels
                   << ",\"inputLatencySamples\":" << info.inputLatencySamples
                   << ",\"outputLatencySamples\":" << info.outputLatencySamples
                   << ",\"discrepancyReason\":\"" << jsonEsc(info.discrepancyReason) << "\"";
                ack(true, os.str());
            } else {
                ack(false, "\"error\":\"" + jsonEsc(err) + "\"");
            }
        } else if (cmd == "close_device") {
            graph.setDiagnosticTestTone(false);
            driver.stop();
            ack(true);
        } else if (cmd == "configure_track") {
            TrackConfigPatch p;
            p.trackId = static_cast<int32_t>(jNum(msg, "trackId", 1));
            p.hasKind = (jFind(msg, "kind") != nullptr);
            p.kind = (jStr(msg, "kind", "audio") == "instrument") ? TrackKind::Instrument : TrackKind::Audio;
            p.hasInputEnabled = (jFind(msg, "inputEnabled") != nullptr);
            p.input.enabled = jBool(msg, "inputEnabled", false);
            p.hasInputChannels = (jFind(msg, "stereo") != nullptr || jFind(msg, "chL") != nullptr || jFind(msg, "chR") != nullptr);
            p.input.stereo = jBool(msg, "stereo", false);
            p.input.chL = static_cast<int32_t>(jNum(msg, "chL", 0));
            p.input.chR = static_cast<int32_t>(jNum(msg, "chR", 1));
            p.hasOutputBus = (jFind(msg, "outputBusId") != nullptr);
            p.outputBusId = jStr(msg, "outputBusId", "");
            p.hasMidiInput = (jFind(msg, "midiInputDeviceId") != nullptr || jFind(msg, "midiInputChannel") != nullptr || jFind(msg, "vstOutputBusIndex") != nullptr);
            p.midiInputDeviceId = jStr(msg, "midiInputDeviceId", "");
            p.midiInputChannel = static_cast<int32_t>(jNum(msg, "midiInputChannel", -1));
            p.vstOutputBusIndex = static_cast<int32_t>(jNum(msg, "vstOutputBusIndex", 0));
            p.hasRecArmed = (jFind(msg, "recArmed") != nullptr);
            p.recArmed = jBool(msg, "recArmed", false);
            p.hasMonitorEnabled = (jFind(msg, "monitorEnabled") != nullptr);
            p.monitorEnabled = jBool(msg, "monitorEnabled", false);
            p.hasMuted = (jFind(msg, "muted") != nullptr);
            p.muted = jBool(msg, "muted", false);
            p.hasSolo = (jFind(msg, "solo") != nullptr);
            p.solo = jBool(msg, "solo", false);
            p.hasGain = (jFind(msg, "gain") != nullptr);
            p.gain = static_cast<float>(jNum(msg, "gain", 1.0));
            p.hasPan = (jFind(msg, "pan") != nullptr);
            p.pan = static_cast<float>(jNum(msg, "pan", 0.0));
            bool ok = graph.configureTrack(p);
            ack(ok);
        } else if (cmd == "remove_track") {
            const bool removed = graph.removeTrack(static_cast<int32_t>(jNum(msg, "trackId", 0)));
            ack(true, removed ? "\"removed\":true" : "\"removed\":false");
        } else if (cmd == "configure_bus") {
            BusConfigPatch bp;
            bp.busId = jStr(msg, "busId");
            bp.name = jStr(msg, "name", bp.busId);
            bp.outputBusId = jStr(msg, "outputBusId", "");
            bp.muted = jBool(msg, "muted", false);
            bp.solo = jBool(msg, "solo", false);
            bp.gain = static_cast<float>(jNum(msg, "gain", 1.0));
            bp.pan = static_cast<float>(jNum(msg, "pan", 0.0));
            std::string err;
            bool ok = graph.configureBus(bp, err);
            ack(ok, ok ? "" : ("\"error\":\"" + jsonEsc(err) + "\""));
        } else if (cmd == "remove_bus") {
            bool ok = graph.removeBus(jStr(msg, "busId"));
            ack(ok);
        } else if (cmd == "configure_bus_vst_rack") {
            std::vector<BusVstInsertSpec> specs;
            const auto* inserts = jFind(msg, "inserts");
            if (!inserts || !inserts->isArray()) {
                ack(false, "\"error\":\"Rack de insertos inválido.\"");
                continue;
            }
            for (const auto& insert : inserts->arrVal) {
                BusVstInsertSpec spec{
                    jStr(insert, "id"), jStr(insert, "path"),
                    static_cast<int>(jNum(insert, "classIndex", 0)), jBool(insert, "bypassed"),
                    jStr(insert, "stateBase64"), {}, jStr(insert, "dspType"), {},
                    std::clamp(jNum(insert, "wet", 1.0), 0.0, 1.0),
                };
                if (const auto* params = jFind(insert, "params"); params && params->isObject()) {
                    for (const auto& param : params->objVal) {
                        if (!spec.dspType.empty()) {
                            if (param.second.isNumber()) spec.dspParams.emplace_back(param.first, param.second.numVal);
                            else if (param.second.type == JsonValue::Bool) spec.dspParams.emplace_back(param.first, param.second.boolVal ? 1.0 : 0.0);
                            continue;
                        }
                        if (!param.second.isNumber() || param.first.empty() ||
                            param.first.find_first_not_of("0123456789") != std::string::npos ||
                            param.first.size() > 10) continue;
                        const auto id = std::stoull(param.first);
                        if (id <= UINT32_MAX) spec.params.emplace_back(static_cast<uint32_t>(id), param.second.numVal);
                    }
                }
                specs.push_back(std::move(spec));
            }
            std::string err;
            const bool ok = graph.configureBusVstRack(jStr(msg, "busId"), specs, err);
            ack(ok, ok ? "" : ("\"error\":\"" + jsonEsc(err) + "\""));
        } else if (cmd == "configure_track_dsp_rack") {
            std::vector<BusVstInsertSpec> specs;
            const auto* inserts = jFind(msg, "inserts");
            if (!inserts || !inserts->isArray()) {
                ack(false, "\"error\":\"Rack DSP de pista inválido.\"");
                continue;
            }
            for (const auto& insert : inserts->arrVal) {
                BusVstInsertSpec spec{
                    jStr(insert, "id"), "", 0, jBool(insert, "bypassed"),
                    "", {}, jStr(insert, "dspType"), {},
                    std::clamp(jNum(insert, "wet", 1.0), 0.0, 1.0),
                    static_cast<int32_t>(std::clamp(jNum(insert, "beforeVstSlot", 0), 0.0, 1024.0)),
                };
                if (const auto* params = jFind(insert, "params"); params && params->isObject()) {
                    for (const auto& param : params->objVal) {
                        if (param.second.isNumber()) spec.dspParams.emplace_back(param.first, param.second.numVal);
                            else if (param.second.type == JsonValue::Bool) spec.dspParams.emplace_back(param.first, param.second.boolVal ? 1.0 : 0.0);
                    }
                }
                specs.push_back(std::move(spec));
            }
            std::string err;
            const int32_t trackId = static_cast<int32_t>(jNum(msg, "trackId", -1));
            const bool ok = graph.configureTrackDspRack(trackId, specs, err);
            ack(ok, ok ? "" : ("\"error\":\"" + jsonEsc(err) + "\""));
        } else if (cmd == "load_bus_plugin") {
            std::string busId = jStr(msg, "busId");
            int slot = static_cast<int>(jNum(msg, "slot", 0));
            std::string path = jStr(msg, "path");
            int classIdx = static_cast<int>(jNum(msg, "classIndex", 0));
            std::string err;
            bool ok = graph.loadBusInsert(busId, slot, path, classIdx, err);
            ack(ok, ok ? "" : ("\"error\":\"" + jsonEsc(err) + "\""));
        } else if (cmd == "unload_bus_plugin") {
            bool ok = graph.unloadBusInsert(jStr(msg, "busId"), static_cast<int>(jNum(msg, "slot", 0)));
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
        } else if (cmd == "set_insert_bypass") {
            int32_t tid = static_cast<int32_t>(jNum(msg, "trackId", 1));
            int slot = static_cast<int>(jNum(msg, "slot", 0));
            bool bypassed = jBool(msg, "bypassed", false);
            ack(graph.setInsertBypass(tid, slot, bypassed));
        } else if (cmd == "open_rack_editor" || cmd == "close_rack_editor" || cmd == "capture_rack_state") {
            auto* insert = graph.findBusRackInsert(jStr(msg, "busId"), jStr(msg, "instanceId"));
            if (!insert) {
                ack(false, "\"code\":\"rack_insert_missing\",\"error\":\"El inserto no existe en el grafo nativo.\"");
            } else if (cmd == "open_rack_editor") {
                std::string err;
                const bool ok = insert->plugin->openEditor(jStr(msg, "title", "ATLAS VST3"), err);
                ack(ok, ok ? ("\"hwnd\":\"" + std::to_string(insert->plugin->editorWindowHandle()) + "\"")
                           : ("\"error\":\"" + jsonEsc(err) + "\""));
            } else if (cmd == "close_rack_editor") {
                insert->plugin->closeEditor();
                ack(true);
            } else {
                std::string b64, err;
                const bool ok = insert->plugin->captureStateBase64(b64, err);
                ack(ok, ok ? ("\"stateBase64\":\"" + jsonEsc(b64) + "\"")
                           : ("\"error\":\"" + jsonEsc(err) + "\""));
            }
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
        } else if (cmd == "capture_plugin_state") {
            int32_t tid = static_cast<int32_t>(jNum(msg, "trackId", 1));
            bool isInst = jBool(msg, "isInstrument", false);
            int slot = static_cast<int>(jNum(msg, "slot", 0));
            std::string b64, err;
            bool ok = graph.capturePluginStateBase64(tid, isInst, slot, b64, err);
            ack(ok, ok ? ("\"stateBase64\":\"" + jsonEsc(b64) + "\"") : ("\"error\":\"" + jsonEsc(err) + "\""));
        } else if (cmd == "apply_plugin_state") {
            int32_t tid = static_cast<int32_t>(jNum(msg, "trackId", 1));
            bool isInst = jBool(msg, "isInstrument", false);
            int slot = static_cast<int>(jNum(msg, "slot", 0));
            std::string b64 = jStr(msg, "stateBase64");
            std::string err;
            bool ok = graph.applyPluginStateBase64(tid, isInst, slot, b64, err);
            ack(ok, ok ? "" : ("\"error\":\"" + jsonEsc(err) + "\""));
        } else if (cmd == "send_midi") {
            int32_t tid = static_cast<int32_t>(jNum(msg, "trackId", 1));
            RtMidiEvent ev{};
            std::string kind = jStr(msg, "kind", "noteOn");
            if (kind == "noteOn") ev.kind = RtMidiEvent::Kind::NoteOn;
            else if (kind == "noteOff") ev.kind = RtMidiEvent::Kind::NoteOff;
            else if (kind == "cc") ev.kind = RtMidiEvent::Kind::ControlChange;
            else if (kind == "pitchBend") ev.kind = RtMidiEvent::Kind::PitchBend;
            else if (kind == "aftertouch" || kind == "channelPressure") ev.kind = RtMidiEvent::Kind::ChannelPressure;
            ev.channel = static_cast<int16_t>(jNum(msg, "channel", 0));
            ev.data1 = static_cast<int16_t>(jNum(msg, "data1", 60));
            ev.value = static_cast<float>(jNum(msg, "value", 0.8));
            ev.sampleOffset = static_cast<int32_t>(jNum(msg, "sampleOffset", 0));
            ack(graph.enqueueLiveMidi(tid, ev));
        } else if (cmd == "load_audio_clip") {
            int32_t tid = static_cast<int32_t>(jNum(msg, "trackId", 1));
            std::string clipId = jStr(msg, "clipId", "");
            std::string wavPath = jStr(msg, "wavPath", jStr(msg, "path", ""));
            int64_t startSample = static_cast<int64_t>(jNum(msg, "startSample", 0));
            int64_t trimStart = static_cast<int64_t>(jNum(msg, "trimStartSample", 0));
            int64_t lengthSamples = static_cast<int64_t>(jNum(msg, "lengthSamples", 0));
            float gain = static_cast<float>(jNum(msg, "gain", 1.0));
            bool clearExisting = jBool(msg, "clearExisting", false);
            std::string err;
            bool ok = graph.addTrackAudioClipFromWav(tid, clipId, wavPath, startSample, trimStart, lengthSamples, gain, clearExisting, err);
            ack(ok, ok ? "" : ("\"error\":\"" + jsonEsc(err) + "\""));
        } else if (cmd == "set_frozen_clip") {
            std::string err;
            const bool ok = graph.setTrackFrozenClip(static_cast<int32_t>(jNum(msg,"trackId",1)),
                jStr(msg,"wavPath",""),static_cast<int64_t>(jNum(msg,"startSample",0)),
                static_cast<int64_t>(jNum(msg,"trimStartSample",0)),err);
            ack(ok,ok ? "" : ("\"error\":\"" + jsonEsc(err) + "\""));
        } else if (cmd == "clear_frozen_clip") {
            graph.clearTrackFrozenClip(static_cast<int32_t>(jNum(msg,"trackId",1)));
            ack(true);
        } else if (cmd == "clear_audio_clips") {
            graph.clearTrackAudioClips(static_cast<int32_t>(jNum(msg, "trackId", 1)));
            ack(true);
        } else if (cmd == "set_clip_impulse") {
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
            std::vector<MidiClipControl> controls;
            const auto* ctrlVal = jFind(msg, "controls");
            if (ctrlVal && ctrlVal->type == JsonValue::Array) {
                for (const auto& cv : ctrlVal->arrVal) {
                    if (cv.type != JsonValue::Object) continue;
                    MidiClipControl c;
                    c.samplePos = static_cast<int64_t>(jNum(cv, "samplePos", 0));
                    std::string kind = jStr(cv, "kind", "cc");
                    if (kind == "pitchBend") c.kind = RtMidiEvent::Kind::PitchBend;
                    else if (kind == "aftertouch" || kind == "channelPressure") c.kind = RtMidiEvent::Kind::ChannelPressure;
                    else c.kind = RtMidiEvent::Kind::ControlChange;
                    c.channel = static_cast<int16_t>(jNum(cv, "channel", 0));
                    c.data1 = static_cast<int16_t>(jNum(cv, "data1", 64));
                    c.value = static_cast<float>(jNum(cv, "value", 0.0));
                    controls.push_back(c);
                }
            }
            ack(graph.setTrackMidiClip(tid, std::move(notes), std::move(controls)));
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
        } else if (cmd == "set_loop") {
            graph.setLoopRange(jBool(msg, "enabled", false),
                               static_cast<int64_t>(jNum(msg, "startSample", 0)),
                               static_cast<int64_t>(jNum(msg, "endSample", 0)));
            ack(true);
        } else if (cmd == "set_tempo") {
            graph.setTransportTempo(jNum(msg, "tempo", 120.0),
                                    static_cast<int32_t>(jNum(msg, "sigNum", 4)),
                                    static_cast<int32_t>(jNum(msg, "sigDen", 4)));
            ack(true);
        } else if (cmd == "set_metronome") {
            graph.setMetronome(jBool(msg, "enabled", false), static_cast<float>(jNum(msg, "gain", 0.35)));
            ack(true);
        } else if (cmd == "set_metronome_grid") {
            std::vector<AudioGraphEngine::MetroBeatEvent> beats;
            const auto* beatsVal = jFind(msg, "beats");
            if (beatsVal && beatsVal->type == JsonValue::Array) {
                beats.reserve(beatsVal->arrVal.size());
                for (const auto& bv : beatsVal->arrVal) {
                    if (bv.type != JsonValue::Object) continue;
                    AudioGraphEngine::MetroBeatEvent ev;
                    ev.samplePos = static_cast<int64_t>(jNum(bv, "samplePos", 0));
                    ev.downbeat = jBool(bv, "downbeat", false);
                    beats.push_back(ev);
                }
            }
            graph.setMetronomeGrid(std::move(beats));
            ack(true);
        } else if (cmd == "set_diagnostic_test_tone") {
            graph.setDiagnosticTestTone(jBool(msg, "enabled", false));
            ack(true);
        } else if (cmd == "set_master") {
            graph.setMaster(static_cast<float>(jNum(msg, "gain", 1.0)), jBool(msg, "muted", false));
            ack(true);
        } else if (cmd == "set_latency_comp") {
            graph.setCompensatedLatencySamples(static_cast<int32_t>(jNum(msg, "samples", 0)));
            ack(true);
        } else if (cmd == "start_recording_at") {
            int64_t targetPos = static_cast<int64_t>(jNum(msg, "targetSamplePos", 0));
            int64_t targetDevPos = static_cast<int64_t>(jNum(msg, "targetDeviceSamplePos", -1));
            bool preserveRaw = jBool(msg, "preserveRaw", false);
            std::string outDir = jStr(msg, "outDir", ".");
            std::string err;
            const double vstiTrackId = jNum(msg, "vstiTrackId", -2);
            if (!(vstiTrackId >= -2 && vstiTrackId <= INT32_MAX && std::floor(vstiTrackId) == vstiTrackId)) {
                ack(false, "\"error\":\"Identificador VSTi invalido.\"");
                continue;
            }
            const double excluded = jNum(msg, "excludePlaybackTrackId", -1);
            if (!(excluded >= -1 && excluded <= INT32_MAX && std::floor(excluded) == excluded)) {
                ack(false, "\"error\":\"Identificador de pista excluida inválido.\"");
                continue;
            }
            bool ok = graph.startRecordingAt(targetPos, outDir, err, targetDevPos, preserveRaw,
                                             static_cast<int32_t>(vstiTrackId), static_cast<int32_t>(excluded));
            ack(ok, ok ? "" : ("\"error\":\"" + jsonEsc(err) + "\""));
        } else if (cmd == "stop_recording") {
            std::vector<RecordedMidiEvent> midiEvents;
            auto files = graph.stopRecording(&midiEvents);
            const bool writeFailed = std::any_of(files.begin(), files.end(), [](const FinishedRecordingInfo& file) {
                return file.writeFailed;
            });
            std::ostringstream os;
            if (writeFailed) os << "\"error\":\"La escritura WAV no se completó o excedió el límite RIFF.\",";
            os << "\"files\":[";
            for (size_t i = 0; i < files.size(); ++i) {
                if (i > 0) os << ",";
                os << "{\"trackId\":" << files[i].trackId
                   << ",\"filePath\":\"" << jsonEsc(files[i].filePath) << "\""
                   << ",\"framesWritten\":" << files[i].framesWritten
                   << ",\"framesTrimmed\":" << files[i].framesTrimmed
                   << ",\"overruns\":" << files[i].ringOverruns
                   << ",\"firstDeviceSamplePos\":" << files[i].firstDeviceSamplePos
                   << ",\"lastDeviceSamplePos\":" << files[i].lastDeviceSamplePos
                   << ",\"projectStartSample\":" << files[i].projectStartSample
                   << ",\"clockEpoch\":" << files[i].clockEpoch
                   << ",\"compensationOffsetSamples\":" << files[i].compensationOffsetSamples
                   << ",\"sampleRate\":" << files[i].sampleRate
                   << ",\"channels\":" << files[i].channels
                   << ",\"nonDestructive\":" << (files[i].nonDestructive ? "true" : "false")
                   << "}";
            }
            os << "],\"midiEvents\":[";
            for (size_t i = 0; i < midiEvents.size(); ++i) {
                if (i > 0) os << ",";
                const auto& me = midiEvents[i];
                os << "{\"trackId\":" << me.trackId
                   << ",\"projectSamplePos\":" << me.projectSamplePos
                   << ",\"kind\":" << static_cast<int>(me.event.kind)
                   << ",\"channel\":" << me.event.channel
                   << ",\"data1\":" << me.event.data1
                   << ",\"value\":" << me.event.value << "}";
            }
            os << "]";
            ack(!writeFailed, os.str());
        } else if (cmd == "loopback_pulse") {
            graph.triggerLoopbackPulse(static_cast<int32_t>(jNum(msg, "inputCh", 0)));
            ack(true);
        } else if(cmd=="master_capture_start"){
            std::vector<int32_t> expected;
            // The HTTP layer passes numeric IDs as a comma-separated list.
            std::istringstream ids(jStr(msg,"expected",""));
            std::string id;
            while(std::getline(ids,id,',')){try{expected.push_back(std::stoi(id));}catch(...){}} 
            std::string err;
            const bool ok=graph.beginMasterCapture(jStr(msg,"outPath"),jNum(msg,"startSec",0),jNum(msg,"endSec",0),std::move(expected),err);
            ack(ok,ok?"":("\"error\":\""+jsonEsc(err)+"\""));
        } else if(cmd=="master_capture_status"){
            ack(true,"\"done\":"+std::string(graph.masterCaptureDone()?"true":"false")+",\"frames\":"+std::to_string(graph.masterCaptureFrames()));
        } else if(cmd=="master_capture_finish"){
            std::string err;const bool ok=graph.finishMasterCapture(jBool(msg,"cancel",false),err);
            ack(ok,ok?"":("\"error\":\""+jsonEsc(err)+"\""));
        } else if (cmd == "render_offline_wav") {
            std::string outPath = jStr(msg, "outPath");
            double startSec = jNum(msg, "startSec", 0.0);
            double endSec = jNum(msg, "endSec", 1.0);
            bool pcm24 = jBool(msg, "pcm24", false);
            std::string err;
            bool ok = graph.renderOfflineWav(outPath, startSec, endSec, pcm24, err);
            ack(ok, ok ? ("\"outPath\":\"" + jsonEsc(outPath) + "\"") : ("\"error\":\"" + jsonEsc(err) + "\""));
        } else if (cmd == "set_parallel_tracks") {
            const bool ok = graph.setParallelTracks(jBool(msg, "enabled", false));
            ack(ok, ok ? "" : "\"error\":\"No se pudo iniciar el trabajador de audio.\"");
        } else if (cmd == "set_telemetry") {
            telemetryEnabled.store(jBool(msg, "enabled", true), std::memory_order_release);
            ack(true);
        } else if (cmd == "status") {
            emitJsonLine(serializeTelemetry(graph.getTelemetry(), driver.status(midiManager.openPortCount()), "status"));
        } else {
            ack(false, "\"error\":\"Comando desconocido\"");
        }
    }

    telemetryStop.store(true, std::memory_order_release);
    if (telemetryThread.joinable()) telemetryThread.join();
    midiManager.stopAll();
    driver.stop();
    graph.stopRecording();
    uiThread.stop();
    return 0;
}
