#pragma once
#include "callback_profile.h"
#include "native_dsp_slot.h"
#include "track_parallel_worker.h"
/**
 * JMC Studio ATLAS 4.0 — Unified C++ Audio Graph Engine.
 *
 * Single-authority realtime audio engine:
 *  - Separated formal clocks:
 *      * deviceSamplePos       : strictly monotonic hardware sample counter (NEVER jumped on seek/rec)
 *      * projectSamplePos      : musical timeline sample counter (play/stop/seek/loop)
 *      * transportAnchorSample : deviceSamplePos at last transport start/seek
 *      * audibleSamplePos      : latency-adjusted audible timeline position
 *      * clockEpoch            : incremented on hardware reset / sampleRate / bufferSize change
 *  - Strict physical input isolation (`PhysicalInputSpec`: mono copies ONLY `hwIn[chL]`, explicit invalid-input error)
 *  - Persistent Group Buses (`EngineBus`) with VST3 inserts, meters, cycle detection, and zero double-summing
 *  - Real WAV clip playback (`loadAudioClipFromWav`), sample-exact MIDI sequencer, MIDI recording capture
 *  - Multi-out VST3 bus support + per-plugin `tresult` diagnostics
 *  - Loopback latency calibrator + compensated multitrack DRY capture
 *  - Offline WAV bounce (`renderOfflineWav`) using the exact same graph, buses, plugins, and PDC
 */
#include "disk_writer.h"
#include "pdc_delay_line.h"
#include "vst3_unified_instance.h"
#include "wav_clip_loader.h"

#include <array>
#include <atomic>
#include <cstdint>
#include <filesystem>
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

struct MidiClipControl {
    int64_t samplePos = 0;
    RtMidiEvent::Kind kind = RtMidiEvent::Kind::ControlChange;
    int16_t channel = 0;
    int16_t data1 = 0; // CC number (e.g. 64=Sustain)
    float value = 0.0f; // normalized 0..1
};

struct RecordedMidiEvent {
    int32_t trackId = 0;
    int64_t projectSamplePos = 0;
    RtMidiEvent event{};
};

struct AudioClipData {
    std::string clipId;
    std::string sourceWavPath;
    uintmax_t sourceFileBytes = 0;
    std::filesystem::file_time_type sourceWriteTime{};
    double decodedSampleRate = 0;
    int64_t startSample = 0;
    int64_t trimStartSample = 0;
    int64_t lengthSamples = 0; // 0 = full buffer from trimStartSample
    float gain = 1.0f;
    std::vector<float> left;
    std::vector<float> right;
};

struct TrackConfigPatch {
    int32_t trackId = 0;
    TrackKind kind = TrackKind::Audio;
    PhysicalInputSpec input{};
    std::string outputBusId;       // "" = Master, or group bus id
    std::string midiInputDeviceId; // "" = any physical MIDI device
    int32_t midiInputChannel = -1; // -1 = omni, 0..15 = specific channel
    int32_t vstOutputBusIndex = 0; // Multi-out VST3 bus index (0 = main)
    bool recArmed = false;
    bool monitorEnabled = false;
    bool muted = false;
    bool solo = false;
    float gain = 1.0f;
    float pan = 0.0f;

    // Presence flags: when true, overwrite existing track field; when false, preserve existing value
    bool hasKind = true;
    bool hasInputEnabled = true;
    bool hasInputChannels = true;
    bool hasOutputBus = true;
    bool hasMidiInput = true;
    bool hasRecArmed = true;
    bool hasMonitorEnabled = true;
    bool hasMuted = true;
    bool hasSolo = true;
    bool hasGain = true;
    bool hasPan = true;
};

struct BusConfigPatch {
    std::string busId;
    std::string name;
    std::string outputBusId; // "" = Master, or another busId (cycle-checked)
    bool muted = false;
    bool solo = false;
    float gain = 1.0f;
    float pan = 0.0f;
};

struct TrackMeterSnapshot {
    int32_t trackId = 0;
    std::string outputBusId;
    float preFxPeakL = 0.0f;
    float preFxPeakR = 0.0f;
    float postFxPeakL = 0.0f;
    float postFxPeakR = 0.0f;
    float prePeakL = 0.0f;
    float prePeakR = 0.0f;
    float peakL = 0.0f;
    float peakR = 0.0f;
    float rms = 0.0f;
    int32_t latencySamples = 0;
    int32_t pdcDelaySamples = 0;
    int32_t clipCount = 0;
    int32_t insertCount = 0;
    uint64_t clipSamplesRead = 0;
    uint64_t midiEventsDelivered = 0;
    bool recArmed = false;
    bool monitorEnabled = false;
    bool muted = false;
    bool solo = false;
    bool invalidInput = false;
    Vst3ProcessDiagnostics vstDiag{};
    bool frozenActive = false;
};

struct BusMeterSnapshot {
    std::string busId;
    std::string name;
    std::string outputBusId;
    float peakL = 0.0f;
    float peakR = 0.0f;
    float rms = 0.0f;
    int32_t latencySamples = 0;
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
    int64_t absSamplePos = 0;          // Alias for projectSamplePos (backward compatibility)
    int64_t deviceSamplePos = 0;       // Strictly monotonic hardware callback counter
    int64_t projectSamplePos = 0;      // Musical timeline sample counter
    int64_t transportAnchorSample = 0; // deviceSamplePos when transport started/seeked
    int64_t audibleSamplePos = 0;      // Latency-adjusted audible position
    uint64_t clockEpoch = 1;
    double sampleRate = 48000.0;
    int32_t blockSize = 256;
    int32_t inputLatencySamples = 0;
    int32_t outputLatencySamples = 0;
    double projectTimeSec = 0.0;
    double tempo = 120.0;
    int32_t timeSigNum = 4;
    int32_t timeSigDen = 4;
    bool playing = false;
    bool recording = false;
    bool loopEnabled = false;
    int64_t loopStartSample = 0;
    int64_t loopEndSample = 0;
    int64_t recStartSamplePos = 0;
    int32_t compensatedLatencySamples = 0;
    int32_t maxGraphLatencySamples = 0;
    float masterPeakL = 0.0f;
    float masterPeakR = 0.0f;
    uint64_t callbacksProcessed = 0;
    uint64_t callbacksSkipped = 0;
    uint64_t parallelBlocks = 0;
    uint64_t clipReloadsAvoided = 0;
    bool parallelTracksEnabled = false;
    uint64_t truncatedFrames = 0;
    uint64_t xruns = 0;
    uint64_t profiledXruns = 0;
    uint64_t cpuDeadlineMisses = 0;
    double lastXrunWallMs = 0.0;
    double lastXrunCpuMs = 0.0;
    CallbackProfile lastXrunStages;
    uint64_t ringOverruns = 0;
    double lastBlockMs = 0.0;
    double p99BlockMs = 0.0;
    LoopbackResult loopback{};
    std::vector<TrackMeterSnapshot> tracks;
    std::vector<BusMeterSnapshot> buses;
};

struct BusVstInsertSpec {
    std::string id;
    std::string path;
    int classIndex = 0;
    bool bypassed = false;
    std::string state;
    std::vector<std::pair<uint32_t, double>> params;
    std::string dspType;
    std::vector<std::pair<std::string, double>> dspParams;
    double wet = 1.0;
    // Track DSP placement relative to existing native VST3 slot indices. Bus racks keep their own order.
    int32_t beforeVstSlot = 0;
};

struct RackDryMix {
    std::vector<float> left, right;
    PdcDelayLine delay;
    explicit RackDryMix(int frames) : left(frames), right(frames) {}
};

struct BusVstInsert {
    BusVstInsertSpec spec;
    std::unique_ptr<Vst3UnifiedInstance> plugin;
    std::unique_ptr<NativeDspSlot> dsp;
    std::unique_ptr<RackDryMix> dryMix;
    double sampleRate = 0;
    int blockSize = 0;
};

struct EngineBus {
    std::string busId;
    std::string name;
    std::string outputBusId; // "" = Master
    std::atomic<bool> muted{false};
    std::atomic<bool> solo{false};
    std::atomic<float> gain{1.0f};
    std::atomic<float> pan{0.0f};

    std::vector<std::unique_ptr<Vst3UnifiedInstance>> inserts;
    std::vector<BusVstInsert> rackInserts;
    std::atomic<int32_t> chainLatencySamples{0};

    // Preallocated RT mix buffers (zero alloc in RT!)
    std::vector<float> bufL;
    std::vector<float> bufR;

    // Atomic meters
    std::atomic<float> peakL{0.0f};
    std::atomic<float> peakR{0.0f};
    std::atomic<float> rms{0.0f};
};

struct EngineTrack {
    int32_t trackId = 0;
    TrackKind kind = TrackKind::Audio;
    PhysicalInputSpec input{};
    std::string outputBusId;
    std::string midiInputDeviceId;
    std::atomic<int32_t> midiInputChannel{-1};
    std::atomic<int32_t> vstOutputBusIndex{0};
    std::atomic<bool> recArmed{false};
    std::atomic<bool> monitorEnabled{false};
    std::atomic<bool> muted{false};
    std::atomic<bool> solo{false};
    std::atomic<float> gain{1.0f};
    std::atomic<float> pan{0.0f};
    std::atomic<bool> invalidInputError{false};

    std::unique_ptr<Vst3UnifiedInstance> instrument;
    std::vector<BusVstInsert> dspRack;
    std::vector<std::unique_ptr<Vst3UnifiedInstance>> inserts;
    std::vector<uint8_t> insertBypassed;
    PdcDelayLine pdcDelay;
    std::atomic<int32_t> chainLatencySamples{0};

    // Preloaded clips (swapped under structural edit barrier)
    std::vector<AudioClipData> audioClips;
    std::vector<AudioClipData> frozenClips;
    std::atomic<bool> frozenRequested{false}, frozenActive{false};
    std::vector<MidiClipControl> midiTimeline;
    std::vector<MidiClipControl> midiControls;

    // Live MIDI queue for this track (RT-safe SPSC)
    SpscQueue<RtMidiEvent, 512> liveMidiQueue;

    // DRY pre-insert recording ring buffer
    SpscAudioRing dryRing{131072};
    std::atomic<float> exportInstrumentPeak{0.0f};

    // Preallocated RT scratch buffers per track (zero heap alloc in RT!)
    std::vector<float> scratchLiveL;
    std::vector<float> scratchLiveR;
    std::vector<float> scratchChL;
    std::vector<float> scratchChR;

    // Atomic meters (pre-FX, post-FX/pre-fader, and post-fader) + Signal Trace counters
    std::atomic<float> preFxPeakL{0.0f};
    std::atomic<float> preFxPeakR{0.0f};
    std::atomic<float> postFxPeakL{0.0f};
    std::atomic<float> postFxPeakR{0.0f};
    std::atomic<float> prePeakL{0.0f};
    std::atomic<float> prePeakR{0.0f};
    std::atomic<float> peakL{0.0f};
    std::atomic<float> peakR{0.0f};
    std::atomic<float> rms{0.0f};
    std::atomic<uint64_t> clipSamplesRead{0};
    std::atomic<uint64_t> midiEventsDelivered{0};
};

class AudioGraphEngine {
public:
    explicit AudioGraphEngine(Vst3UiThread& uiThread);
    ~AudioGraphEngine();

    void configureAudioFormat(double sampleRate, int32_t maxBlockSize);
    bool setParallelTracks(bool enabled);
    void setHardwareLatencies(int32_t inputSamples, int32_t outputSamples);
    void bumpClockEpoch();

    // Track & Group Bus management
    bool configureTrack(const TrackConfigPatch& patch);
    bool removeTrack(int32_t trackId);
    bool configureBus(const BusConfigPatch& patch, std::string& errOut);
    bool removeBus(const std::string& busId);

    // Track Plugins
    bool loadInstrument(int32_t trackId, const std::string& pluginPath, int classIndex, std::string& errOut);
    bool unloadInstrument(int32_t trackId);
    bool loadInsert(int32_t trackId, int slotIndex, const std::string& pluginPath, int classIndex, std::string& errOut);
    bool unloadInsert(int32_t trackId, int slotIndex);
    bool setInsertBypass(int32_t trackId, int slotIndex, bool bypassed);
    bool configureTrackDspRack(int32_t trackId, const std::vector<BusVstInsertSpec>& specs, std::string& errOut);

    // Bus Plugins
    bool loadBusInsert(const std::string& busId, int slotIndex, const std::string& pluginPath, int classIndex, std::string& errOut);
    bool unloadBusInsert(const std::string& busId, int slotIndex);
    bool configureBusVstRack(const std::string& busId, const std::vector<BusVstInsertSpec>& specs, std::string& errOut);

    BusVstInsert* findBusRackInsert(const std::string& busId, const std::string& instanceId);
    bool openPluginEditor(int32_t trackId, bool isInstrument, int slotIndex, const std::string& title, std::string& errOut);
    bool closePluginEditor(int32_t trackId, bool isInstrument, int slotIndex);
    bool setPluginParam(int32_t trackId, bool isInstrument, int slotIndex, uint32_t paramId, double normVal);
    bool applyPluginStateBase64(int32_t trackId, bool isInstrument, int slotIndex, const std::string& b64, std::string& errOut);
    bool capturePluginStateBase64(int32_t trackId, bool isInstrument, int slotIndex, std::string& b64Out, std::string& errOut);

    // Live MIDI & Physical MIDI routing
    bool enqueueLiveMidi(int32_t trackId, const RtMidiEvent& ev);
    void routePhysicalMidi(const std::string& deviceId, const RtMidiEvent& ev);

    // Audio & MIDI Clips
    bool setTrackAudioClip(int32_t trackId, int64_t startSample, std::vector<float> L, std::vector<float> R);
    bool addTrackAudioClipFromWav(int32_t trackId,
                                  const std::string& clipId,
                                  const std::string& wavPath,
                                  int64_t startSample,
                                  int64_t trimStartSample,
                                  int64_t lengthSamples,
                                  float gain,
                                  bool clearExisting,
                                  std::string& errOut);
    bool clearTrackAudioClips(int32_t trackId);
    bool setTrackFrozenClip(int32_t trackId, const std::string& wavPath, int64_t startSample,
                            int64_t trimStartSample, std::string& errOut);
    bool clearTrackFrozenClip(int32_t trackId);
    bool setTrackMidiNotes(int32_t trackId, std::vector<MidiClipNote> notes);
    bool setTrackMidiClip(int32_t trackId, std::vector<MidiClipNote> notes, std::vector<MidiClipControl> controls);

    // Transport, Loop, Metronome, Master, Loopback
    void setTransportPlaying(bool playing);
    void setTransportTempo(double tempo, int32_t sigNum = 4, int32_t sigDen = 4);
    void seekSamples(int64_t samplePos);
    void setLoopRange(bool enabled, int64_t startSample, int64_t endSample);
    struct MetroBeatEvent {
        int64_t samplePos = 0;
        bool downbeat = false;
    };
    void setMetronome(bool enabled, float gain = 0.35f);
    void setMetronomeGrid(std::vector<MetroBeatEvent> beats);
    // Diagnostic signal is rendered by this graph so it always follows the active physical output.
    void setDiagnosticTestTone(bool enabled);
    void setMaster(float gain, bool muted);
    void setCompensatedLatencySamples(int32_t samples);

    // Multitrack DRY + MIDI recording
    bool startRecordingAt(int64_t targetSamplePos,
                          const std::string& outDir,
                          std::string& errOut,
                          int64_t targetDeviceSamplePos = -1,
                          bool preserveRaw = false,
                          int32_t vstiTrackId = -2, // -2: physical, -1: all VSTi, >= 0: track ID
                          int32_t excludePlaybackTrackId = -1);
    std::vector<FinishedRecordingInfo> stopRecording(std::vector<RecordedMidiEvent>* outMidiEvents = nullptr);

    // Hardware loopback impulse calibration
    void triggerLoopbackPulse(int32_t inputCh);

    // Offline WAV bounce using the EXACT same graph, buses, plugins, faders, pans, and PDC
    bool renderOfflineWav(const std::string& outWavPath,
                          double startSec,
                          double endSec,
                          bool pcm24,
                          std::string& errOut);

    bool beginMasterCapture(const std::string& outPath, double startSec, double endSec, std::vector<int32_t> expected, std::string& err);
    int64_t masterCaptureFrames() const noexcept { return masterCaptureFrames_.load(std::memory_order_acquire); }
    bool masterCaptureInProgress() const noexcept {return masterCaptureActive_.load(std::memory_order_acquire);}
    bool masterCaptureDone() const noexcept { return masterCaptureDone_.load(std::memory_order_acquire); }
    bool finishMasterCapture(bool cancel, std::string& err);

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
    // Called only with graph topology protected (control edit barrier or block owner).
    // No allocation, locks, or calls into plug-ins.
    void recomputePdcLocked() noexcept;
    uint64_t lastPdcLatencyRevision_ = 0;
    std::atomic<bool> trackDspPdcDirty_{false};
    bool wouldCreateBusCycleLocked(const std::string& busId, const std::string& targetBusId) const;
    void rebuildBusOrderLocked();
    EngineTrack* findTrackLocked(int32_t trackId);
    EngineBus* findBusLocked(const std::string& busId);
    Vst3UnifiedInstance* findPluginLocked(int32_t trackId, bool isInstrument, int slotIndex);
    void processBlockInternal(const float* const* hwInputs,
                              int32_t numHwInputs,
                              float* outMasterL,
                              float* outMasterR,
                              int32_t numFrames,
                              bool isOffline, CallbackProfile* profile = nullptr) noexcept;

    Vst3UiThread& uiThread_;

    mutable std::mutex graphMtx_;
    std::atomic<bool> structuralEditInProgress_{false};
    std::atomic<bool> rtCallbackActive_{false};
    TrackParallelWorker parallelWorker_;
    std::atomic<bool> parallelTracksEnabled_{false};
    std::atomic<uint64_t> parallelBlocks_{0};
    std::atomic<uint64_t> clipReloadsAvoided_{0};

    std::vector<std::unique_ptr<EngineTrack>> tracks_;
    std::vector<std::unique_ptr<EngineBus>> buses_;
    std::vector<BusVstInsert> masterRack_;
    std::vector<EngineBus*> busEvalOrder_; // Topological order (children before parents)

    // Preallocated master mix buffers (zero alloc in RT)
    std::vector<float> masterBufL_;
    std::vector<float> masterBufR_;

    // Separated formal clocks
    std::atomic<int64_t> deviceSamplePos_{0};
    std::atomic<int64_t> projectSamplePos_{0};
    std::atomic<int64_t> transportAnchorSample_{0};
    std::atomic<uint64_t> clockEpoch_{1};
    std::atomic<double> sampleRate_{48000.0};
    std::atomic<int32_t> maxBlockSize_{512};
    std::atomic<int32_t> inputLatencySamples_{0};
    std::atomic<int32_t> outputLatencySamples_{0};
    std::atomic<double> tempo_{120.0};
    std::atomic<int32_t> timeSigNum_{4};
    std::atomic<int32_t> timeSigDen_{4};
    std::atomic<bool> playing_{false};
    std::atomic<bool> loopEnabled_{false};
    std::atomic<int64_t> loopStartSample_{0};
    std::atomic<int64_t> loopEndSample_{0};

    // Master mix controls
    std::atomic<float> masterGain_{1.0f};
    std::atomic<bool> masterMuted_{false};

    // Metronome
    std::atomic<bool> metroEnabled_{false};
    std::atomic<float> metroGain_{0.35f};
    std::vector<MetroBeatEvent> metroGrid_;

    // Oscillator phase/envelope are callback-owned; only the enable gate is cross-thread.
    std::atomic<bool> diagnosticTestToneEnabled_{false};
    double diagnosticTestTonePhase_ = 0.0;
    float diagnosticTestToneEnv_ = 0.0f;

    // Recording & latency compensation
    std::atomic<bool> recording_{false};
    std::atomic<bool> recordingScheduled_{false};
    std::atomic<int64_t> scheduledRecDeviceSamplePos_{-1};
    std::atomic<int64_t> recStartSamplePos_{0};
    std::atomic<int64_t> recFirstDeviceSamplePos_{-1};
    std::atomic<int64_t> recLastDeviceSamplePos_{-1};
    std::atomic<int32_t> compensatedLatencySamples_{0};
    std::atomic<int32_t> maxGraphLatencySamples_{0};
    std::atomic<int32_t> recordingVstiTrackId_{-2};
    std::atomic<int32_t> recordingExcludedPlaybackTrackId_{-1};
    SpscAudioRing vstiRecordRing_;
    std::vector<float> vstiRecordL_, vstiRecordR_;
    AsyncMultitrackDiskWriter diskWriter_;
    SpscQueue<RecordedMidiEvent, 4096> recordedMidiQueue_;

    // Separate asynchronous writer; never shares the DRY recording ring.
    SpscAudioRing masterCaptureRing_{262144};
    AsyncMultitrackDiskWriter masterCaptureWriter_;
    std::atomic<bool> masterCaptureActive_{false}, masterCaptureDone_{false}, masterCaptureFault_{false};
    std::atomic<int64_t> masterCaptureFrames_{0};
    int64_t masterCaptureStart_=0, masterCaptureEnd_=0, masterCaptureSavedPos_=0;
    int64_t masterCaptureLastDevice_=-1;
    uint64_t masterCaptureEpoch_=0;
    std::vector<int32_t> masterCaptureExpected_;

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
    std::atomic<uint64_t> callbacksSkipped_{0};
    std::atomic<uint64_t> truncatedFrames_{0};
    std::atomic<uint64_t> xruns_{0};
    bool profileCallbackCpu_ = false;
    std::atomic<uint64_t> profiledXruns_{0};
    std::atomic<uint64_t> cpuDeadlineMisses_{0};
    std::atomic<double> lastXrunWallMs_{0.0};
    std::atomic<double> lastXrunCpuMs_{0.0};
    std::atomic<uint64_t> profileSequence_{0};
    std::array<std::atomic<int64_t>, kCallbackStages> lastStageNs_{};
    std::atomic<int64_t> longestPluginNs_{0};
    std::atomic<int32_t> longestPluginTrack_{-1};
    std::atomic<int32_t> longestPluginSlot_{-1};
    std::atomic<double> lastBlockMs_{0.0};
    static constexpr size_t kTimingRingSize = 512;
    static_assert(std::atomic<double>::is_always_lock_free, "RT timing requires lock-free atomic stores");
    std::array<std::atomic<double>, kTimingRingSize> blockTimingsMs_{};
};

} // namespace jmc::engine
