#pragma once
/**
 * JMC Studio ATLAS — Unified VST3 Plugin Instance (Steinberg VST3 SDK 3.8+ MIT).
 *
 * Architectural invariants (Fase 2):
 *  - ONE single instance per loaded plugin slot (`IComponent` + `IAudioProcessor` + `IEditController`)
 *    hosted directly inside the C++ audio engine process (NO separate gui vs stream processes).
 *  - Dedicated Win32 STA COM UI thread (`Vst3UiThread`) owns ALL module loading, PlugProvider,
 *    setState/getState/setComponentState, IEditController, IComponentHandler, and HWND IPlugView.
 *  - RT audio thread calls EXCLUSIVELY `IAudioProcessor::process()` with ZERO heap allocations,
 *    ZERO blocking locks, and ZERO disk I/O. UI <-> RT communication uses lock-free SPSC queues.
 *  - Bidirectional `IConnectionPoint::connect()` between `IComponent` and `IEditController`.
 *  - Complete `ProcessData` on every RT block: `inputParameterChanges`, `outputParameterChanges`,
 *    `inputEvents`, `outputEvents`, and full `ProcessContext` (`kTempoValid | kTimeSigValid |
 *    kProjectTimeMusicValid` + `kPlaying`).
 */
#include "spsc_queue.h"
#include "vst3_ui_thread.h"

#include "pluginterfaces/base/funknown.h"
#include "pluginterfaces/gui/iplugview.h"
#include "pluginterfaces/vst/ivstaudioprocessor.h"
#include "pluginterfaces/vst/ivstcomponent.h"
#include "pluginterfaces/vst/ivsteditcontroller.h"
#include "pluginterfaces/vst/ivstprocesscontext.h"

#include "public.sdk/source/vst/hosting/eventlist.h"
#include "public.sdk/source/vst/hosting/module.h"
#include "public.sdk/source/vst/hosting/parameterchanges.h"
#include "public.sdk/source/vst/hosting/plugprovider.h"
#include "public.sdk/source/vst/hosting/processdata.h"

#include <array>
#include <atomic>
#include <cstdint>
#include <functional>
#include <memory>
#include <string>
#include <vector>

namespace jmc::engine {

struct RtMidiEvent {
    enum class Kind : uint8_t {
        NoteOn = 0,
        NoteOff = 1,
        ControlChange = 2,
        PitchBend = 3,
        ChannelPressure = 4
    };
    Kind kind = Kind::NoteOn;
    int32_t sampleOffset = 0;
    int16_t channel = 0;
    int16_t data1 = 0; // pitch or CC number
    float value = 0.0f; // normalized velocity [0..1], CC [0..1], or PitchBend [0..1] (0.5 center)
};

struct RtParamChange {
    Steinberg::Vst::ParamID id = 0;
    double normalizedValue = 0.0;
    int32_t sampleOffset = 0;
};

struct TransportBlockInfo {
    bool playing = false;
    int64_t projectTimeSamples = 0;
    double sampleRate = 48000.0;
    double tempo = 120.0;
    int32_t timeSigNum = 4;
    int32_t timeSigDen = 4;
};

struct PluginParamInfo {
    Steinberg::Vst::ParamID id = 0;
    std::string title;
    std::string units;
    double defaultNormalized = 0.0;
    double currentNormalized = 0.0;
    int32_t stepCount = 0;
    bool canAutomate = true;
};

struct UnifiedPluginMeta {
    std::string path;
    std::string name;
    std::string vendor;
    std::string version;
    std::string cidHex;
    std::string subCategories;
    bool isInstrument = false;
    int32_t latencySamples = 0;
    uint32_t tailSamples = 0;
    int32_t audioInputChannels = 0;
    int32_t audioOutputChannels = 0;
    int32_t audioOutputBusCount = 1;
    bool hasEventInput = false;
};

struct Vst3ProcessDiagnostics {
    uint64_t blocksRequested = 0;
    uint64_t blocksSucceeded = 0;
    uint64_t blocksFailed = 0;
    int32_t lastProcessResult = 0;
    uint64_t eventsSubmitted = 0;
    uint64_t eventsProcessed = 0;
    bool audioProduced = false;
};

class Vst3UnifiedInstance {
public:
    explicit Vst3UnifiedInstance(Vst3UiThread& uiThread);
    ~Vst3UnifiedInstance();

    Vst3UnifiedInstance(const Vst3UnifiedInstance&) = delete;
    Vst3UnifiedInstance& operator=(const Vst3UnifiedInstance&) = delete;

    // Lifecycle (dispatched automatically to Vst3UiThread)
    bool load(const std::string& modulePath,
              int classIndex,
              double sampleRate,
              int32_t maxBlockSize,
              bool offlineMode,
              std::string& errOut);
    void unload();

    bool isLoaded() const noexcept { return activeForRt_.load(std::memory_order_acquire); }
    const UnifiedPluginMeta& meta() const noexcept { return meta_; }
    int32_t latencySamples() const noexcept { return latencySamples_.load(std::memory_order_acquire); }
    // Process-wide notification generation. Graphs consume it at block boundaries.
    static uint64_t latencyRevision() noexcept { return latencyRevision_.load(std::memory_order_acquire); }

    // State hydration (dispatched to Vst3UiThread):
    // Calls component->setState(stream), rewinds to 0, calls controller->setComponentState(stream),
    // and restores controller->setState(ctrlStream) when present in JMCVST3S envelope.
    bool applyStateBase64(const std::string& base64, std::string& errOut);
    bool captureStateBase64(std::string& base64Out, std::string& errOut);

    // Parameter introspection & lock-free control
    std::vector<PluginParamInfo> listParameters();
    bool enqueueParamPlain(Steinberg::Vst::ParamID id, double plainValue);
    bool enqueueParamNormalized(Steinberg::Vst::ParamID id, double normValue, int32_t sampleOffset = 0) noexcept;
    bool enqueueMidiEvent(const RtMidiEvent& ev) noexcept;

    // Editor window lifecycle on the SAME instance (Win32 HWND via IPlugView on Vst3UiThread)
    bool openEditor(const std::string& windowTitle, std::string& errOut);
    void closeEditor();
    uintptr_t editorWindowHandle();
    bool isEditorOpen() const noexcept { return editorOpen_.load(std::memory_order_acquire); }

    // Called periodically on Vst3UiThread to apply RT outputParameterChanges to IEditController
    void pollRtOutputParamsOnUiThread();

    // Optional callback fired on UI thread when plugin/user edits a parameter
    void setOnParamChangedCallback(std::function<void(Steinberg::Vst::ParamID, double)> cb);

    // ==================== REALTIME AUDIO THREAD ONLY ====================
    // Strictly ZERO allocations, ZERO blocking locks, ZERO disk I/O.
    void processBlock(const float* inL,
                      const float* inR,
                      float* outL,
                      float* outR,
                      int32_t numSamples,
                      const TransportBlockInfo& transport,
                      int32_t outputBusIndex = 0) noexcept;

    // Diagnostics counters (atomic, lock-free)
    uint64_t rtBlocksProcessed() const noexcept { return rtBlocksProcessed_.load(std::memory_order_relaxed); }
    uint64_t rtBlocksFailed() const noexcept { return rtBlocksFailed_.load(std::memory_order_relaxed); }
    int32_t lastProcessResult() const noexcept { return lastProcessResult_.load(std::memory_order_relaxed); }
    uint64_t rtOutputParamUpdates() const noexcept { return rtOutputParamUpdates_.load(std::memory_order_relaxed); }
    uint64_t uiParamEditsReceived() const noexcept { return uiParamEditsReceived_.load(std::memory_order_relaxed); }
    Vst3ProcessDiagnostics getDiagnostics() const noexcept {
        return {
            rtBlocksRequested_.load(std::memory_order_relaxed),
            rtBlocksProcessed_.load(std::memory_order_relaxed),
            rtBlocksFailed_.load(std::memory_order_relaxed),
            lastProcessResult_.load(std::memory_order_relaxed),
            rtEventsSubmitted_.load(std::memory_order_relaxed),
            rtEventsProcessed_.load(std::memory_order_relaxed),
            rtAudioProduced_.load(std::memory_order_relaxed)
        };
    }

private:
    class ComponentHandlerImpl;
    friend class ComponentHandlerImpl;
    struct EditorWindowState;

    bool loadOnUiThread(const std::string& modulePath,
                        int classIndex,
                        double sampleRate,
                        int32_t maxBlockSize,
                        bool offlineMode,
                        std::string& errOut);
    void unloadOnUiThread();
    bool openEditorOnUiThread(const std::string& windowTitle, std::string& errOut);
    void closeEditorOnUiThread();
    void cacheMidiMappingsOnUiThread();

    void handleRestartComponentOnUiThread(Steinberg::int32 flags);

    Vst3UiThread& uiThread_;

    // Steinberg sdk_hosting objects (owned & touched ONLY on UI thread except processor_->process())
    VST3::Hosting::Module::Ptr module_;
    Steinberg::IPtr<Steinberg::Vst::PlugProvider> plugProvider_;
    Steinberg::Vst::IComponent* component_ = nullptr;
    Steinberg::Vst::IAudioProcessor* processor_ = nullptr;
    Steinberg::Vst::IEditController* controller_ = nullptr;
    Steinberg::IPtr<ComponentHandlerImpl> componentHandler_;
    bool processingStarted_ = false;
    bool componentActive_ = false;

    // Preallocated RT ProcessData & containers (prepared on UI thread before activeForRt_ = true)
    Steinberg::Vst::HostProcessData processData_;
    Steinberg::Vst::ParameterChanges inputParamChanges_;
    Steinberg::Vst::ParameterChanges outputParamChanges_;
    Steinberg::Vst::EventList inputEvents_{256};
    Steinberg::Vst::EventList outputEvents_{256};
    Steinberg::Vst::ProcessContext processContext_{};

    // Cached IMidiMapping table: [channel 0..15][cc 0..127, 128=PitchBend, 129=AfterTouch]
    static constexpr size_t kMidiMapSlots = 130;
    static constexpr size_t kMidiPitchBendSlot = 128;
    static constexpr size_t kMidiAfterTouchSlot = 129;
    std::array<std::array<Steinberg::Vst::ParamID, kMidiMapSlots>, 16> midiMapping_{};
    bool hasMidiMapping_ = false;

    // Lock-free SPSC queues for UI <-> RT communication
    SpscQueue<RtParamChange, 1024> uiToRtParams_;
    SpscQueue<RtMidiEvent, 1024> uiToRtEvents_;
    SpscQueue<RtParamChange, 1024> rtToUiParams_;

    // Editor state (UI thread only)
    std::unique_ptr<EditorWindowState> editorState_;
    std::atomic<bool> editorOpen_{false};

    // Atomic flags & metadata
    std::atomic<bool> activeForRt_{false};
    std::atomic<bool> rtInProgress_{false};
    std::atomic<int32_t> latencySamples_{0};
    static_assert(std::atomic<uint64_t>::is_always_lock_free, "RT latency revision must be lock-free");
    inline static std::atomic<uint64_t> latencyRevision_{1};
    double sampleRate_ = 48000.0;
    int32_t maxBlockSize_ = 512;
    bool offlineMode_ = false;
    UnifiedPluginMeta meta_;

    std::function<void(Steinberg::Vst::ParamID, double)> onParamChanged_;
    std::atomic<uint64_t> rtBlocksRequested_{0};
    std::atomic<uint64_t> rtBlocksProcessed_{0};
    std::atomic<uint64_t> rtBlocksFailed_{0};
    std::atomic<int32_t> lastProcessResult_{0};
    std::atomic<uint64_t> rtEventsSubmitted_{0};
    std::atomic<uint64_t> rtEventsProcessed_{0};
    std::atomic<bool> rtAudioProduced_{false};
    std::atomic<uint64_t> rtOutputParamUpdates_{0};
    std::atomic<uint64_t> uiParamEditsReceived_{0};
    uint64_t consecutiveSilentOutSamples_{0};
};

// Ensure Steinberg PluginContextFactory is initialized once with HostApplication.
void ensureVst3HostApplicationInitialized();

// Base64 helpers for VST3 state serialization
std::string base64Encode(const uint8_t* data, size_t len);
bool base64Decode(const std::string& b64, std::vector<uint8_t>& out);

} // namespace jmc::engine
