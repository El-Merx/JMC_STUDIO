#pragma once
/**
 * JMC Studio ATLAS — Unified C++ Audio Graph Engine (Fase 3).
 *
 * Single-authority realtime audio engine:
 *  - Master clock: `absSamplePos` (64-bit sample counter driven by ASIO/WASAPI callback)
 *  - Strict physical input isolation (`PhysicalInputSpec`: mono copies ONLY `hwIn[chL]`)
 *  - Per-track signal chain: Input/Clip -> DRY SPSC Tap -> VST3 Instrument/Inserts -> Gain/Pan/Mute/Solo -> PDC -> Master
 *  - Sample-exact MIDI clip sequencer + audio clip playback + built-in metronome
 *  - Loopback latency calibrator + one-time compensated latency trim on multitrack DRY capture
 *  - Offline WAV bounce (`renderOfflineWav`) using the exact same graph, plugins, and PDC
 */
#include "disk_writer.h"
#include "pdc_delay_line.h"
#include "vst3_unified_instance.h"

#include <atomic>
#include <cstdint>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

namespace jmc::engine {

enum class TrackKind : uint8_t {
    Audio = 0,
    Instrument = 1
};

struct PhysicalInputSpec {
    bool enabled = false;
    bool stereo = false;
    int32_t chL = 0; // 0-based ASIO/WASAPI channel index
    int32_t chR = 1;
};

struct MidiClipNote {
    int64_t startSample = 0;
    int64_t endSample = 0;
    int16_t channel = 0;
    int16_t pitch = 60;
    float velocity = 0.8f;
};

struct AudioClipData {
    int64_t startSample = 0;
    std::vector<float> left;
    std::vector<float> right;
};

struct TrackConfigPatch {
    int32_t trackId = 0;
    TrackKind kind = TrackKind::Audio;
    PhysicalInputSpec input{};
    bool recArmed = false;
    bool monitorEnabled = false;
    bool muted = false;
    bool solo = false;
    float gain = 1.0f;
    float pan = 0.0f;
};

struct TrackMeterSnapshot {
    int32_t trackId = 0;
    float peakL = 0.0f;
    float peakR = 0.0f;
    float rms = 0.0f;
    int32_t latencySamples = 0;
    int32_t pdcDelaySamples = 0;
    bool recArmed = false;
    bool monitorEnabled = false;
    bool muted = false;
    bool solo = false;
};

struct LoopbackResult {
    bool running = false;
    bool completed = false;
    int32_t inputCh = 0;
    int32_t measuredSamples = -1;
    double measuredMs = -1.0;
    float measuredPeak = 0.0f;
};

struct EngineTelemetrySnapshot {
    int64_t absSamplePos = 0;
    double sampleRate = 48000.0;
    int32_t blockSize = 256;
    double projectTimeSec = 0.0;
    double tempo = 120.0;
    bool playing = false;
    bool recording = false;
    int64_t recStartSamplePos = 0;
    int32_t compensatedLatencySamples = 0;
    int32_t maxGraphLatencySamples = 0;
    float masterPeakL = 0.0f;
    float masterPeakR = 0.0f;
    uint64_t callbacksProcessed = 0;
    uint64_t xruns = 0;
    uint64_t ringOverruns = 0;
    double lastBlockMs = 0.0;
    double p99BlockMs = 0.0;
    LoopbackResult loopback{};
    std::vector<TrackMeterSnapshot> tracks;
};

struct EngineTrack {
    int32_t trackId = 0;
    TrackKind kind = TrackKind::Audio;
    PhysicalInputSpec input{};
    std::atomic<bool> recArmed{false};
    std::atomic<bool> monitorEnabled{false};
    std::atomic<bool> muted{false};
    std::atomic<bool> solo{false};
    std::atomic<float> gain{1.0f};
    std::atomic<float> pan{0.0f};

    std::unique_ptr<Vst3UnifiedInstance> instrument;
    std::vector<std::unique_ptr<Vst3UnifiedInstance>> inserts;
    PdcDelayLine pdcDelay;
    std::atomic<int32_t> chainLatencySamples{0};

    // Preloaded clips (swapped under graph lock when not in RT or via atomic pointer)
    std::vector<AudioClipData> audioClips;
    std::vector<MidiClipNote> midiNotes;

    // Live MIDI queue for this track (RT-safe SPSC)
    SpscQueue<RtMidiEvent, 512> liveMidiQueue;

    // DRY pre-insert recording ring buffer
    SpscAudioRing dryRing{131072};

    // Preallocated RT scratch buffers per track (zero heap alloc in RT!)
    std::vector<float> scratchLiveL;
    std::vector<float> scratchLiveR;
    std::vector<float> scratchChL;
    std::vector<float> scratchChR;

    // Atomic meters
    std::atomic<float> peakL{0.0f};
    std::atomic<float> peakR{0.0f};
    std::atomic<float> rms{0.0f};
};

class AudioGraphEngine {
public:
    explicit AudioGraphEngine(Vst3UiThread& uiThread);
    ~AudioGraphEngine();

    void configureAudioFormat(double sampleRate, int32_t maxBlockSize);

    // Track & plugin management (called from control plane, synchronized safely with RT)
    bool configureTrack(const TrackConfigPatch& patch);
    bool removeTrack(int32_t trackId);

    bool loadInstrument(int32_t trackId, const std::string& pluginPath, int classIndex, std::string& errOut);
    bool unloadInstrument(int32_t trackId);
    bool loadInsert(int32_t trackId, int slotIndex, const std::string& pluginPath, int classIndex, std::string& errOut);
    bool unloadInsert(int32_t trackId, int slotIndex);

    bool openPluginEditor(int32_t trackId, bool isInstrument, int slotIndex, const std::string& title, std::string& errOut);
    bool closePluginEditor(int32_t trackId, bool isInstrument, int slotIndex);
    bool setPluginParam(int32_t trackId, bool isInstrument, int slotIndex, uint32_t paramId, double normVal);
    bool applyPluginStateBase64(int32_t trackId, bool isInstrument, int slotIndex, const std::string& b64, std::string& errOut);
    bool capturePluginStateBase64(int32_t trackId, bool isInstrument, int slotIndex, std::string& b64Out, std::string& errOut);

    // Live MIDI & Clips
    bool enqueueLiveMidi(int32_t trackId, const RtMidiEvent& ev);
    bool setTrackAudioClip(int32_t trackId, int64_t startSample, std::vector<float> L, std::vector<float> R);
    bool setTrackMidiNotes(int32_t trackId, std::vector<MidiClipNote> notes);

    // Transport, Metronome, Master, Loopback
    void setTransportPlaying(bool playing);
    void setTransportTempo(double tempo, int32_t sigNum = 4, int32_t sigDen = 4);
    void seekSamples(int64_t samplePos);
    void setMetronome(bool enabled, float gain = 0.35f);
    void setMaster(float gain, bool muted);
    void setCompensatedLatencySamples(int32_t samples);

    // Multitrack DRY recording synchronized to exact targetSamplePos
    bool startRecordingAt(int64_t targetSamplePos, const std::string& outDir, std::string& errOut);
    std::vector<FinishedRecordingInfo> stopRecording();

    // Hardware loopback impulse calibration
    void triggerLoopbackPulse(int32_t inputCh);

    // Offline WAV bounce using the EXACT same graph, plugins, faders, pans, and PDC
    bool renderOfflineWav(const std::string& outWavPath,
                          double startSec,
                          double endSec,
                          bool pcm24,
                          std::string& errOut);

    // ==================== REALTIME AUDIO CALLBACK ====================
    // Strictly zero allocations, zero disk I/O, zero blocking locks!
    void processAudioCallback(const float* const* hwInputs,
                              int32_t numHwInputs,
                              float* const* hwOutputs,
                              int32_t numHwOutputs,
                              int32_t numFrames) noexcept;

    EngineTelemetrySnapshot getTelemetry() const;
    void pollUiUpdatesOnUiThread();

private:
    void recomputePdcLocked();
    EngineTrack* findTrackLocked(int32_t trackId);
    Vst3UnifiedInstance* findPluginLocked(int32_t trackId, bool isInstrument, int slotIndex);
    void processBlockInternal(const float* const* hwInputs,
                              int32_t numHwInputs,
                              float* outMasterL,
                              float* outMasterR,
                              int32_t numFrames,
                              bool isOffline) noexcept;

    Vst3UiThread& uiThread_;

    // Spinlock-guarded structural graph mutations; RT uses try_lock or atomic pause during structural edits
    mutable std::mutex graphMtx_;
    std::atomic<bool> structuralEditInProgress_{false};
    std::atomic<bool> rtCallbackActive_{false};

    std::vector<std::unique_ptr<EngineTrack>> tracks_;

    // Preallocated master mix buffers (zero alloc in RT)
    std::vector<float> masterBufL_;
    std::vector<float> masterBufR_;

    // Master clock & transport state
    std::atomic<int64_t> absSamplePos_{0};
    std::atomic<double> sampleRate_{48000.0};
    std::atomic<int32_t> maxBlockSize_{512};
    std::atomic<double> tempo_{120.0};
    std::atomic<int32_t> timeSigNum_{4};
    std::atomic<int32_t> timeSigDen_{4};
    std::atomic<bool> playing_{false};

    // Master mix controls
    std::atomic<float> masterGain_{1.0f};
    std::atomic<bool> masterMuted_{false};

    // Metronome
    std::atomic<bool> metroEnabled_{false};
    std::atomic<float> metroGain_{0.35f};

    // Recording & latency compensation
    std::atomic<bool> recording_{false};
    std::atomic<int64_t> recStartSamplePos_{0};
    std::atomic<int32_t> compensatedLatencySamples_{0};
    std::atomic<int32_t> maxGraphLatencySamples_{0};
    AsyncMultitrackDiskWriter diskWriter_;

    // Loopback calibrator (lock-free atomics for RT)
    std::atomic<bool> lbArmed_{false};
    std::atomic<bool> lbPulseSent_{false};
    std::atomic<bool> lbCompleted_{false};
    std::atomic<int32_t> lbInputCh_{0};
    std::atomic<int64_t> lbPulseSample_{0};
    std::atomic<int32_t> lbMeasuredSamples_{-1};
    std::atomic<float> lbMeasuredPeak_{0.0f};

    // Telemetry & timing ring
    std::atomic<float> masterPeakL_{0.0f};
    std::atomic<float> masterPeakR_{0.0f};
    std::atomic<uint64_t> callbacksProcessed_{0};
    std::atomic<uint64_t> xruns_{0};
    std::atomic<double> lastBlockMs_{0.0};
    static constexpr size_t kTimingRingSize = 512;
    std::array<double, kTimingRingSize> blockTimingsMs_{};
    std::atomic<size_t> blockTimingIdx_{0};
};

} // namespace jmc::engine
