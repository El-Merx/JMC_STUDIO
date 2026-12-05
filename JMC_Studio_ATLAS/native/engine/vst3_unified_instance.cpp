#include "vst3_unified_instance.h"

#include "pluginterfaces/base/ibstream.h"
#include "pluginterfaces/base/ustring.h"
#include "pluginterfaces/gui/iplugviewcontentscalesupport.h"
#include "pluginterfaces/vst/ivstmessage.h"
#include "pluginterfaces/vst/ivstmidicontrollers.h"
#include "pluginterfaces/vst/vstspeaker.h"

#include "public.sdk/source/common/memorystream.h"
#include "public.sdk/source/vst/hosting/hostclasses.h"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <filesystem>
#include <mutex>
#include <unordered_map>

#if defined(_WIN32)
#include <windows.h>
#endif

namespace jmc::engine {

using namespace Steinberg;
using namespace Steinberg::Vst;

// ==================== GLOBAL HOST APPLICATION CONTEXT ====================

static std::once_flag g_hostAppOnce;
static IPtr<HostApplication> g_hostApp;
static std::mutex g_moduleCacheMtx;
static std::unordered_map<std::string, std::weak_ptr<VST3::Hosting::Module>> g_moduleCache;

static VST3::Hosting::Module::Ptr acquireCachedModule(const std::string& loadPath, std::string& modErr) {
    {
        std::lock_guard<std::mutex> lk(g_moduleCacheMtx);
        auto it = g_moduleCache.find(loadPath);
        if (it != g_moduleCache.end()) {
            if (auto existing = it->second.lock()) {
                return existing;
            }
        }
    }
    auto created = VST3::Hosting::Module::create(loadPath, modErr);
    if (created) {
        std::lock_guard<std::mutex> lk(g_moduleCacheMtx);
        g_moduleCache[loadPath] = created;
    }
    return created;
}

void ensureVst3HostApplicationInitialized() {
    std::call_once(g_hostAppOnce, []() {
        g_hostApp = owned(new HostApplication());
        PluginContextFactory::instance().setPluginContext(g_hostApp.get());
    });
}

// ==================== BASE64 HELPERS ====================

std::string base64Encode(const uint8_t* data, size_t len) {
    static const char* kTab = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    out.reserve(((len + 2) / 3) * 4);
    for (size_t i = 0; i < len; i += 3) {
        uint32_t v = static_cast<uint32_t>(data[i]) << 16;
        if (i + 1 < len) v |= static_cast<uint32_t>(data[i + 1]) << 8;
        if (i + 2 < len) v |= static_cast<uint32_t>(data[i + 2]);
        out.push_back(kTab[(v >> 18) & 63]);
        out.push_back(kTab[(v >> 12) & 63]);
        out.push_back(i + 1 < len ? kTab[(v >> 6) & 63] : '=');
        out.push_back(i + 2 < len ? kTab[v & 63] : '=');
    }
    return out;
}

bool base64Decode(const std::string& b64, std::vector<uint8_t>& out) {
    out.clear();
    int val = 0;
    int valb = -8;
    for (unsigned char c : b64) {
        if (c == '=' || c == '\r' || c == '\n' || c == ' ' || c == '\t') continue;
        int d = -1;
        if (c >= 'A' && c <= 'Z') d = c - 'A';
        else if (c >= 'a' && c <= 'z') d = c - 'a' + 26;
        else if (c >= '0' && c <= '9') d = c - '0' + 52;
        else if (c == '+') d = 62;
        else if (c == '/') d = 63;
        else return false;
        val = (val << 6) + d;
        valb += 6;
        if (valb >= 0) {
            out.push_back(static_cast<uint8_t>((val >> valb) & 0xFF));
            valb -= 8;
        }
    }
    return true;
}

static std::string str128ToUtf8(const String128 s) {
    char buf[256] = {};
    UString(const_cast<TChar*>(s), 128).toAscii(buf, sizeof(buf));
    return std::string(buf);
}

// ==================== ICOMPONENTHANDLER IMPLEMENTATION ====================

class Vst3UnifiedInstance::ComponentHandlerImpl : public IComponentHandler {
public:
    explicit ComponentHandlerImpl(Vst3UnifiedInstance* owner) : owner_(owner) {}

    tresult PLUGIN_API beginEdit(ParamID /*id*/) override {
        return kResultOk;
    }

    tresult PLUGIN_API performEdit(ParamID id, ParamValue valueNormalized) override {
        if (!owner_) return kResultFalse;
        owner_->uiParamEditsReceived_.fetch_add(1, std::memory_order_relaxed);
        owner_->enqueueParamNormalized(id, valueNormalized, 0);
        if (owner_->onParamChanged_) {
            owner_->onParamChanged_(id, valueNormalized);
        }
        return kResultOk;
    }

    tresult PLUGIN_API endEdit(ParamID /*id*/) override {
        return kResultOk;
    }

    tresult PLUGIN_API restartComponent(int32 flags) override {
        if (!owner_) return kResultFalse;
        owner_->handleRestartComponentOnUiThread(flags);
        return kResultOk;
    }

    tresult PLUGIN_API queryInterface(const TUID _iid, void** obj) override {
        QUERY_INTERFACE(_iid, obj, FUnknown::iid, IComponentHandler)
        QUERY_INTERFACE(_iid, obj, IComponentHandler::iid, IComponentHandler)
        *obj = nullptr;
        return kNoInterface;
    }

    uint32 PLUGIN_API addRef() override { return ++refCount_; }
    uint32 PLUGIN_API release() override {
        auto r = --refCount_;
        if (r == 0) delete this;
        return r;
    }

    void detachOwner() noexcept { owner_ = nullptr; }

private:
    Vst3UnifiedInstance* owner_ = nullptr;
    std::atomic<uint32> refCount_{1};
};

// ==================== EDITOR WINDOW STATE (WIN32 HWND / LINUX VIEW) ====================

struct Vst3UnifiedInstance::EditorWindowState {
    IPtr<IPlugView> view;
    FUnknownPtr<IPlugViewContentScaleSupport> scaleSupport;
    bool attached = false;
#if defined(_WIN32)
    HWND hwnd = nullptr;
    DWORD style = WS_OVERLAPPEDWINDOW;
    DWORD exStyle = 0;
    UINT dpi = 96;
    bool inResize = false;

    class PlugFrameImpl : public IPlugFrame {
    public:
        explicit PlugFrameImpl(EditorWindowState* st) : st_(st) {}

        tresult PLUGIN_API resizeView(IPlugView* v, ViewRect* newSize) override {
            if (!st_ || !v || !newSize || !st_->hwnd || !IsWindow(st_->hwnd)) return kResultFalse;
            if (st_->inResize) return kResultOk;
            st_->inResize = true;
            int w = std::max<int>(160, newSize->getWidth());
            int h = std::max<int>(100, newSize->getHeight());
            RECT rc = {0, 0, w, h};
            AdjustWindowRectEx(&rc, st_->style, FALSE, st_->exStyle);
            SetWindowPos(st_->hwnd, nullptr, 0, 0, rc.right - rc.left, rc.bottom - rc.top,
                         SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE);
            ViewRect applied = {0, 0, w, h};
            v->onSize(&applied);
            st_->inResize = false;
            return kResultOk;
        }

        tresult PLUGIN_API queryInterface(const TUID _iid, void** obj) override {
            QUERY_INTERFACE(_iid, obj, FUnknown::iid, IPlugFrame)
            QUERY_INTERFACE(_iid, obj, IPlugFrame::iid, IPlugFrame)
            *obj = nullptr;
            return kNoInterface;
        }
        uint32 PLUGIN_API addRef() override { return ++ref_; }
        uint32 PLUGIN_API release() override {
            auto r = --ref_;
            if (r == 0) delete this;
            return r;
        }

    private:
        EditorWindowState* st_;
        std::atomic<uint32> ref_{1};
    };

    IPtr<PlugFrameImpl> plugFrame;
#endif
};

#if defined(_WIN32)
static LRESULT CALLBACK jmcUnifiedEditorWndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    auto* inst = reinterpret_cast<Vst3UnifiedInstance*>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
    switch (msg) {
        case WM_CLOSE:
            if (inst) inst->closeEditor();
            return 0;
        case WM_DESTROY:
            return 0;
        default:
            return DefWindowProcW(hwnd, msg, wp, lp);
    }
}

static std::wstring utf8ToWide(const std::string& s) {
    if (s.empty()) return {};
    int n = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), nullptr, 0);
    std::wstring w(n > 0 ? n : 0, L'\0');
    if (n > 0) MultiByteToWideChar(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), &w[0], n);
    return w;
}
#endif

// ==================== Vst3UnifiedInstance IMPLEMENTATION ====================

Vst3UnifiedInstance::Vst3UnifiedInstance(Vst3UiThread& uiThread) : uiThread_(uiThread) {
    for (auto& ch : midiMapping_) {
        ch.fill(kNoParamId);
    }
    inputParamChanges_.setMaxParameters(256);
    outputParamChanges_.setMaxParameters(256);
}

Vst3UnifiedInstance::~Vst3UnifiedInstance() {
    unload();
}

bool Vst3UnifiedInstance::load(const std::string& modulePath,
                               int classIndex,
                               double sampleRate,
                               int32_t maxBlockSize,
                               bool offlineMode,
                               std::string& errOut) {
    bool ok = false;
    uiThread_.invokeSync([&]() {
        ok = loadOnUiThread(modulePath, classIndex, sampleRate, maxBlockSize, offlineMode, errOut);
    });
    return ok;
}

void Vst3UnifiedInstance::unload() {
    uiThread_.invokeSync([this]() {
        unloadOnUiThread();
    });
}

bool Vst3UnifiedInstance::loadOnUiThread(const std::string& modulePath,
                                         int classIndex,
                                         double sampleRate,
                                         int32_t maxBlockSize,
                                         bool offlineMode,
                                         std::string& errOut) {
    unloadOnUiThread();
    ensureVst3HostApplicationInitialized();

    sampleRate_ = sampleRate > 0.0 ? sampleRate : 48000.0;
    maxBlockSize_ = std::max<int32_t>(32, std::min<int32_t>(8192, maxBlockSize));
    offlineMode_ = offlineMode;

    // 1. Load VST3 module via official Steinberg VST3::Hosting::Module
    // On Win32/MSVC, Steinberg's loadAsPackage uses std::filesystem::path(std::string) (ANSI),
    // whereas loadAsDll uses StringConvert::convert (UTF-8). Resolve bundle dir -> inner binary via u8path.
    std::string loadPath = modulePath;
#if defined(_WIN32)
    {
        std::error_code ec;
        std::filesystem::path bp = std::filesystem::u8path(modulePath);
        if (std::filesystem::is_directory(bp, ec)) {
            std::filesystem::path binDir = bp / "Contents" / "x86_64-win";
            std::filesystem::path exact = binDir / bp.filename();
            if (std::filesystem::is_regular_file(exact, ec)) {
                auto u8 = exact.u8string();
                loadPath.assign(u8.begin(), u8.end());
            } else if (std::filesystem::is_directory(binDir, ec)) {
                for (const auto& ent : std::filesystem::directory_iterator(binDir, ec)) {
                    if (ent.is_regular_file(ec) && ent.path().extension() == ".vst3") {
                        auto u8 = ent.path().u8string();
                        loadPath.assign(u8.begin(), u8.end());
                        break;
                    }
                }
            }
        }
    }
#endif
    std::string modErr;
    module_ = acquireCachedModule(loadPath, modErr);
    if (!module_) {
        errOut = "VST3::Hosting::Module::create fallo: " + modErr;
        return false;
    }

    auto factory = module_->getFactory();
    auto classes = factory.classInfos();
    std::vector<VST3::Hosting::ClassInfo> audioClasses;
    for (const auto& ci : classes) {
        if (ci.category() == kVstAudioEffectClass) {
            audioClasses.push_back(ci);
        }
    }
    if (audioClasses.empty()) {
        errOut = "El modulo VST3 no exporta ninguna clase kVstAudioEffectClass.";
        module_.reset();
        return false;
    }
    const int idx = (classIndex >= 0 && classIndex < static_cast<int>(audioClasses.size())) ? classIndex : 0;
    const auto& chosen = audioClasses[static_cast<size_t>(idx)];

    // 2. Create unified PlugProvider (IComponent + IEditController in ONE single instance)
    plugProvider_ = owned(new PlugProvider(factory, chosen, true));
    if (!plugProvider_ || !plugProvider_->initialize()) {
        errOut = "PlugProvider::initialize fallo para " + chosen.name();
        plugProvider_ = nullptr;
        module_.reset();
        return false;
    }

    component_ = plugProvider_->getComponent();
    controller_ = plugProvider_->getController();
    if (!component_) {
        errOut = "PlugProvider no devolvio IComponent.";
        unloadOnUiThread();
        return false;
    }

    FUnknownPtr<IAudioProcessor> proc(component_);
    processor_ = proc.get();
    if (!processor_) {
        errOut = "El plugin no implementa IAudioProcessor.";
        unloadOnUiThread();
        return false;
    }

    // 3. Register IComponentHandler (PlugProvider::initialize() already establishes
    //    bidirectional IConnectionPoint::connect() between IComponent and IEditController)
    componentHandler_ = owned(new ComponentHandlerImpl(this));
    if (controller_) {
        controller_->setComponentHandler(componentHandler_.get());
    }

    // 4. Synchronize initial component state into edit controller
    if (controller_) {
        MemoryStream initStream;
        if (component_->getState(&initStream) == kResultOk) {
            initStream.seek(0, IBStream::kIBSeekSet, nullptr);
            controller_->setComponentState(&initStream);
        }
    }

    // 5. Explicit bus activation: kEvent (MIDI input) + kAudio (main input + output buses).
    //    Multi-out buses are activated for VSTi instruments; pure audio FX (e.g. Ozone, MANTRA)
    //    only activate main output bus 0 so they don't burn CPU on unused aux outputs.
    const int32 numAudioIn = component_->getBusCount(kAudio, kInput);
    const int32 numAudioOut = component_->getBusCount(kAudio, kOutput);
    const int32 numEventIn = component_->getBusCount(kEvent, kInput);
    const std::string subCats = chosen.subCategoriesString();
    const bool detectedInstrument =
        (subCats.find("Instrument") != std::string::npos) ||
        (numEventIn > 0 && numAudioIn == 0);

    int32 inChannels = 0;
    int32 outChannels = 0;

    for (int32 i = 0; i < numAudioIn; ++i) {
        BusInfo bi{};
        component_->getBusInfo(kAudio, kInput, i, bi);
        const bool enable = (i == 0);
        component_->activateBus(kAudio, kInput, i, enable);
        if (enable) inChannels = std::max<int32>(bi.channelCount, 2);
    }
    const int32 activeOutBuses = detectedInstrument
        ? std::min<int32>(numAudioOut, 16)
        : std::min<int32>(numAudioOut, 1);
    for (int32 i = 0; i < numAudioOut; ++i) {
        BusInfo bi{};
        component_->getBusInfo(kAudio, kOutput, i, bi);
        const bool enable = (i < activeOutBuses);
        component_->activateBus(kAudio, kOutput, i, enable);
        if (i == 0 && enable) outChannels = std::max<int32>(bi.channelCount, 2);
    }
    for (int32 i = 0; i < numEventIn; ++i) {
        component_->activateBus(kEvent, kInput, i, i == 0);
    }

    // Negotiate speaker arrangements for ALL audio buses (main + auxiliary/sidechain).
    // VST3 requires inArrs.size() == numAudioIn and outArrs.size() == numAudioOut; mismatched
    // counts cause plugins like Neural DSP MANTRA (with sidechain/aux buses) to reject the call.
    std::vector<SpeakerArrangement> inArrs(static_cast<size_t>(std::max<int32>(0, numAudioIn)), SpeakerArr::kStereo);
    for (int32 i = 0; i < numAudioIn; ++i) {
        BusInfo bi{};
        component_->getBusInfo(kAudio, kInput, i, bi);
        SpeakerArrangement currentArr = SpeakerArr::kStereo;
        if (processor_->getBusArrangement(kInput, i, currentArr) == kResultOk && currentArr != 0) {
            inArrs[static_cast<size_t>(i)] = (i == 0 && bi.channelCount >= 2) ? SpeakerArr::kStereo : currentArr;
        } else {
            inArrs[static_cast<size_t>(i)] = (bi.channelCount == 1) ? SpeakerArr::kMono : SpeakerArr::kStereo;
        }
    }
    std::vector<SpeakerArrangement> outArrs(static_cast<size_t>(std::max<int32>(0, numAudioOut)), SpeakerArr::kStereo);
    for (int32 i = 0; i < numAudioOut; ++i) {
        BusInfo bi{};
        component_->getBusInfo(kAudio, kOutput, i, bi);
        SpeakerArrangement currentArr = SpeakerArr::kStereo;
        if (processor_->getBusArrangement(kOutput, i, currentArr) == kResultOk && currentArr != 0) {
            outArrs[static_cast<size_t>(i)] = (i == 0 && bi.channelCount >= 2) ? SpeakerArr::kStereo : currentArr;
        } else {
            outArrs[static_cast<size_t>(i)] = (bi.channelCount == 1) ? SpeakerArr::kMono : SpeakerArr::kStereo;
        }
    }
    tresult arrRes = processor_->setBusArrangements(
        inArrs.empty() ? nullptr : inArrs.data(), static_cast<int32>(inArrs.size()),
        outArrs.empty() ? nullptr : outArrs.data(), static_cast<int32>(outArrs.size()));
    if (arrRes != kResultOk && arrRes != kNotImplemented && !inArrs.empty()) {
        // Fallback: if a mono-only audio FX rejected kStereo on main input, retry with kMono input
        inArrs[0] = SpeakerArr::kMono;
        processor_->setBusArrangements(
            inArrs.data(), static_cast<int32>(inArrs.size()),
            outArrs.empty() ? nullptr : outArrs.data(), static_cast<int32>(outArrs.size()));
    }

    // 6. Strict VST3 sequence: setupProcessing -> setActive(true) -> setProcessing(true)
    ProcessSetup setup{};
    setup.processMode = offlineMode_ ? kOffline : kRealtime;
    setup.symbolicSampleSize = kSample32;
    setup.maxSamplesPerBlock = maxBlockSize_;
    setup.sampleRate = sampleRate_;

    tresult setupRes = processor_->setupProcessing(setup);
    if (setupRes != kResultOk && setupRes != kNotImplemented) {
        errOut = "IAudioProcessor::setupProcessing fallo.";
        unloadOnUiThread();
        return false;
    }

    tresult actRes = component_->setActive(true);
    if (actRes != kResultOk && actRes != kNotImplemented) {
        errOut = "IComponent::setActive(true) fallo.";
        unloadOnUiThread();
        return false;
    }
    componentActive_ = true;

    tresult procRes = processor_->setProcessing(true);
    if (procRes != kResultOk && procRes != kNotImplemented) {
        errOut = "IAudioProcessor::setProcessing(true) fallo.";
        unloadOnUiThread();
        return false;
    }
    processingStarted_ = true;

    // 7. Preallocate HostProcessData buffers on UI thread (ZERO allocations in RT thread!)
    processData_.unprepare();
    processData_.prepare(*component_, maxBlockSize_, kSample32);
    processData_.processMode = setup.processMode;
    processData_.symbolicSampleSize = kSample32;
    processData_.inputParameterChanges = &inputParamChanges_;
    processData_.outputParameterChanges = &outputParamChanges_;
    processData_.inputEvents = &inputEvents_;
    processData_.outputEvents = &outputEvents_;
    processData_.processContext = &processContext_;

    // 8. Cache IMidiMapping table on UI thread ONLY for plugins that accept MIDI events
    //    (avoids 2,080 synchronous COM calls on pure audio FX like Ozone).
    if (numEventIn > 0 || detectedInstrument) {
        cacheMidiMappingsOnUiThread();
    } else {
        for (auto& ch : midiMapping_) ch.fill(kNoParamId);
        hasMidiMapping_ = false;
    }

    // 9. Populate metadata & latency
    meta_.path = modulePath;
    meta_.name = chosen.name();
    meta_.vendor = chosen.vendor().empty() ? factory.info().vendor() : chosen.vendor();
    meta_.version = chosen.version();
    meta_.cidHex = chosen.ID().toString();
    meta_.subCategories = subCats;
    meta_.isInstrument = detectedInstrument;
    meta_.latencySamples = static_cast<int32_t>(processor_->getLatencySamples());
    meta_.tailSamples = processor_->getTailSamples();
    meta_.audioInputChannels = inChannels;
    meta_.audioOutputChannels = outChannels;
    meta_.audioOutputBusCount = std::max<int32_t>(1, activeOutBuses);
    meta_.hasEventInput = numEventIn > 0;
    latencySamples_.store(meta_.latencySamples, std::memory_order_release);
    consecutiveSilentOutSamples_ = 0;

    uiToRtParams_.clear();
    uiToRtEvents_.clear();
    rtToUiParams_.clear();
    rtBlocksRequested_.store(0, std::memory_order_relaxed);
    rtBlocksProcessed_.store(0, std::memory_order_relaxed);
    rtBlocksFailed_.store(0, std::memory_order_relaxed);
    lastProcessResult_.store(0, std::memory_order_relaxed);
    rtEventsSubmitted_.store(0, std::memory_order_relaxed);
    rtEventsProcessed_.store(0, std::memory_order_relaxed);
    rtAudioProduced_.store(false, std::memory_order_relaxed);

    activeForRt_.store(true, std::memory_order_release);
    return true;
}

void Vst3UnifiedInstance::unloadOnUiThread() {
    // Signal RT thread to stop calling process()
    activeForRt_.store(false, std::memory_order_release);
    // Spin briefly if RT block is currently mid-execution
    while (rtInProgress_.load(std::memory_order_acquire)) {
        std::this_thread::yield();
    }

    closeEditorOnUiThread();

    if (processor_ && processingStarted_) {
        processor_->setProcessing(false);
        processingStarted_ = false;
    }
    if (component_ && componentActive_) {
        component_->setActive(false);
        componentActive_ = false;
    }

    processData_.unprepare();

    if (controller_) {
        controller_->setComponentHandler(nullptr);
    }
    if (componentHandler_) {
        componentHandler_->detachOwner();
        componentHandler_ = nullptr;
    }

    if (plugProvider_) {
        plugProvider_->releasePlugIn(component_, controller_);
        plugProvider_ = nullptr;
    }
    component_ = nullptr;
    processor_ = nullptr;
    controller_ = nullptr;
    module_.reset();
    hasMidiMapping_ = false;
}

void Vst3UnifiedInstance::cacheMidiMappingsOnUiThread() {
    for (auto& ch : midiMapping_) ch.fill(kNoParamId);
    hasMidiMapping_ = false;
    if (!controller_) return;
    FUnknownPtr<IMidiMapping> midiMap(controller_);
    if (!midiMap) return;

    bool anyMapped = false;
    for (int16 ch = 0; ch < 16; ++ch) {
        for (CtrlNumber cc = 0; cc < 128; ++cc) {
            ParamID pid = kNoParamId;
            if (midiMap->getMidiControllerAssignment(0, ch, cc, pid) == kResultOk && pid != kNoParamId) {
                midiMapping_[static_cast<size_t>(ch)][static_cast<size_t>(cc)] = pid;
                anyMapped = true;
            }
        }
        ParamID pbPid = kNoParamId;
        if (midiMap->getMidiControllerAssignment(0, ch, kPitchBend, pbPid) == kResultOk && pbPid != kNoParamId) {
            midiMapping_[static_cast<size_t>(ch)][kMidiPitchBendSlot] = pbPid;
            anyMapped = true;
        }
        ParamID atPid = kNoParamId;
        if (midiMap->getMidiControllerAssignment(0, ch, kAfterTouch, atPid) == kResultOk && atPid != kNoParamId) {
            midiMapping_[static_cast<size_t>(ch)][kMidiAfterTouchSlot] = atPid;
            anyMapped = true;
        }
    }
    hasMidiMapping_ = anyMapped;
}

void Vst3UnifiedInstance::handleRestartComponentOnUiThread(int32 flags) {
    if (!processor_) return;
    if (flags & kLatencyChanged) {
        int32_t lat = static_cast<int32_t>(processor_->getLatencySamples());
        meta_.latencySamples = lat;
        if (latencySamples_.exchange(lat, std::memory_order_acq_rel) != lat)
            latencyRevision_.fetch_add(1, std::memory_order_release);
    }
    if (flags & kMidiCCAssignmentChanged) {
        cacheMidiMappingsOnUiThread();
    }
}

static constexpr char kStateMagic[8] = {'J', 'M', 'C', 'V', 'S', 'T', '3', 'S'};

bool Vst3UnifiedInstance::applyStateBase64(const std::string& base64, std::string& errOut) {
    std::vector<uint8_t> bytes;
    if (!base64Decode(base64, bytes)) {
        errOut = "Estado Base64 invalido.";
        return false;
    }
    bool ok = false;
    uiThread_.invokeSync([&]() {
        if (!component_) {
            errOut = "Instancia VST3 no cargada.";
            return;
        }
        const uint8_t* compData = bytes.data();
        size_t compLen = bytes.size();
        const uint8_t* ctrlData = nullptr;
        size_t ctrlLen = 0;

        if (bytes.size() >= 16 && std::memcmp(bytes.data(), kStateMagic, 8) == 0) {
            uint32_t cLen = 0;
            uint32_t eLen = 0;
            std::memcpy(&cLen, bytes.data() + 8, 4);
            std::memcpy(&eLen, bytes.data() + 12, 4);
            if (16ull + static_cast<uint64_t>(cLen) + static_cast<uint64_t>(eLen) <= bytes.size()) {
                compData = bytes.data() + 16;
                compLen = cLen;
                if (eLen > 0) {
                    ctrlData = bytes.data() + 16 + cLen;
                    ctrlLen = eLen;
                }
            }
        }

        MemoryStream compStream(const_cast<uint8_t*>(compData), static_cast<TSize>(compLen));
        tresult compRes = component_->setState(&compStream);
        if (compRes != kResultOk && compRes != kNotImplemented) {
            errOut = "IComponent::setState devolvio error.";
            return;
        }
        // Mandatory rewind to 0 before controller->setComponentState(stream)
        compStream.seek(0, IBStream::kIBSeekSet, nullptr);
        if (controller_) {
            tresult ctrlCompRes = controller_->setComponentState(&compStream);
            if (ctrlCompRes != kResultOk && ctrlCompRes != kNotImplemented) {
                errOut = "IEditController::setComponentState devolvio error.";
                return;
            }
            if (ctrlData && ctrlLen > 0) {
                MemoryStream ctrlStream(const_cast<uint8_t*>(ctrlData), static_cast<TSize>(ctrlLen));
                tresult ctrlRes = controller_->setState(&ctrlStream);
                if (ctrlRes != kResultOk && ctrlRes != kNotImplemented) {
                    errOut = "IEditController::setState devolvio error.";
                    return;
                }
            }
        }
        ok = true;
    });
    return ok;
}

bool Vst3UnifiedInstance::captureStateBase64(std::string& base64Out, std::string& errOut) {
    bool ok = false;
    uiThread_.invokeSync([&]() {
        if (!component_) {
            errOut = "Instancia VST3 no cargada.";
            return;
        }
        MemoryStream compStream;
        tresult res = component_->getState(&compStream);
        if (res != kResultOk) {
            errOut = "IComponent::getState fallo.";
            return;
        }
        const auto* compData = reinterpret_cast<const uint8_t*>(compStream.getData());
        const uint32_t compSize = static_cast<uint32_t>(std::max<TSize>(0, compStream.getSize()));

        MemoryStream ctrlStream;
        const uint8_t* ctrlData = nullptr;
        uint32_t ctrlSize = 0;
        if (controller_ && controller_->getState(&ctrlStream) == kResultOk && ctrlStream.getSize() > 0) {
            ctrlData = reinterpret_cast<const uint8_t*>(ctrlStream.getData());
            ctrlSize = static_cast<uint32_t>(ctrlStream.getSize());
        }

        std::vector<uint8_t> envelope;
        envelope.reserve(16 + compSize + ctrlSize);
        envelope.insert(envelope.end(), kStateMagic, kStateMagic + 8);
        uint8_t hdr[8];
        std::memcpy(hdr, &compSize, 4);
        std::memcpy(hdr + 4, &ctrlSize, 4);
        envelope.insert(envelope.end(), hdr, hdr + 8);
        if (compData && compSize > 0) envelope.insert(envelope.end(), compData, compData + compSize);
        if (ctrlData && ctrlSize > 0) envelope.insert(envelope.end(), ctrlData, ctrlData + ctrlSize);

        base64Out = base64Encode(envelope.data(), envelope.size());
        ok = true;
    });
    return ok;
}

std::vector<PluginParamInfo> Vst3UnifiedInstance::listParameters() {
    std::vector<PluginParamInfo> list;
    uiThread_.invokeSync([&]() {
        if (!controller_) return;
        const int32 count = controller_->getParameterCount();
        list.reserve(static_cast<size_t>(std::max<int32>(0, count)));
        for (int32 i = 0; i < count; ++i) {
            ParameterInfo pi{};
            if (controller_->getParameterInfo(i, pi) == kResultOk) {
                PluginParamInfo out;
                out.id = pi.id;
                out.title = str128ToUtf8(pi.title);
                out.units = str128ToUtf8(pi.units);
                out.defaultNormalized = pi.defaultNormalizedValue;
                out.currentNormalized = controller_->getParamNormalized(pi.id);
                out.stepCount = pi.stepCount;
                out.canAutomate = (pi.flags & ParameterInfo::kCanAutomate) != 0;
                list.push_back(std::move(out));
            }
        }
    });
    return list;
}

bool Vst3UnifiedInstance::enqueueParamPlain(ParamID id, double plainValue) {
    double normalized = plainValue;
    uiThread_.invokeSync([&]() {
        if (controller_) normalized = controller_->plainParamToNormalized(id, plainValue);
    });
    return enqueueParamNormalized(id, normalized);
}

bool Vst3UnifiedInstance::enqueueParamNormalized(ParamID id, double normValue, int32_t sampleOffset) noexcept {
    RtParamChange msg;
    msg.id = id;
    msg.normalizedValue = std::max(0.0, std::min(1.0, normValue));
    msg.sampleOffset = std::max<int32_t>(0, sampleOffset);
    return uiToRtParams_.push(msg);
}

bool Vst3UnifiedInstance::enqueueMidiEvent(const RtMidiEvent& ev) noexcept {
    const bool pushed = uiToRtEvents_.push(ev);
    if (pushed) {
        rtEventsSubmitted_.fetch_add(1, std::memory_order_relaxed);
    }
    return pushed;
}

void Vst3UnifiedInstance::setOnParamChangedCallback(std::function<void(ParamID, double)> cb) {
    uiThread_.invokeSync([this, cb = std::move(cb)]() mutable {
        onParamChanged_ = std::move(cb);
    });
}

void Vst3UnifiedInstance::pollRtOutputParamsOnUiThread() {
    if (!controller_) return;
    RtParamChange msg{};
    while (rtToUiParams_.pop(msg)) {
        controller_->setParamNormalized(msg.id, msg.normalizedValue);
        if (onParamChanged_) {
            onParamChanged_(msg.id, msg.normalizedValue);
        }
    }
}

// ==================== EDITOR LIFECYCLE ON SAME INSTANCE ====================

bool Vst3UnifiedInstance::openEditor(const std::string& windowTitle, std::string& errOut) {
    bool ok = false;
    uiThread_.invokeSync([&]() {
        ok = openEditorOnUiThread(windowTitle, errOut);
    });
    return ok;
}

void Vst3UnifiedInstance::closeEditor() {
    uiThread_.invokeSync([this]() {
        closeEditorOnUiThread();
    });
}

uintptr_t Vst3UnifiedInstance::editorWindowHandle() {
    uintptr_t handle = 0;
#if defined(_WIN32)
    uiThread_.invokeSync([&]() {
        if (editorState_ && editorState_->hwnd && IsWindow(editorState_->hwnd))
            handle = reinterpret_cast<uintptr_t>(editorState_->hwnd);
    });
#endif
    return handle;
}

bool Vst3UnifiedInstance::openEditorOnUiThread(const std::string& windowTitle, std::string& errOut) {
    if (!controller_) {
        errOut = "El plugin no expone IEditController.";
        return false;
    }
    if (editorOpen_.load(std::memory_order_acquire) && editorState_) {
#if defined(_WIN32)
        if (editorState_->hwnd && IsWindow(editorState_->hwnd)) {
            ShowWindow(editorState_->hwnd, IsIconic(editorState_->hwnd) ? SW_RESTORE : SW_SHOW);
            SetForegroundWindow(editorState_->hwnd);
        }
#endif
        return true;
    }

    auto state = std::make_unique<EditorWindowState>();
    IPlugView* rawView = controller_->createView(ViewType::kEditor);
    if (!rawView) {
        errOut = "El plugin no proporciona vista IPlugView (kEditor).";
        return false;
    }
    state->view = owned(rawView);
    state->scaleSupport = FUnknownPtr<IPlugViewContentScaleSupport>(state->view);

#if defined(_WIN32)
    if (state->view->isPlatformTypeSupported(kPlatformTypeHWND) != kResultTrue) {
        errOut = "IPlugView no soporta kPlatformTypeHWND.";
        return false;
    }

    ViewRect vr = {0, 0, 800, 500};
    state->view->getSize(&vr);
    int w = std::max<int>(160, vr.getWidth());
    int h = std::max<int>(100, vr.getHeight());

    static const wchar_t* kWndClass = L"JMCAtlasUnifiedVst3Editor";
    static std::once_flag classOnce;
    std::call_once(classOnce, []() {
        WNDCLASSEXW wc{};
        wc.cbSize = sizeof(wc);
        wc.style = CS_HREDRAW | CS_VREDRAW;
        wc.lpfnWndProc = jmcUnifiedEditorWndProc;
        wc.hInstance = GetModuleHandleW(nullptr);
        wc.hCursor = LoadCursor(nullptr, IDC_ARROW);
        wc.hbrBackground = reinterpret_cast<HBRUSH>(COLOR_WINDOW + 1);
        wc.lpszClassName = kWndClass;
        RegisterClassExW(&wc);
    });

    const bool resizable = (state->view->canResize() == kResultTrue);
    state->style = resizable
        ? (WS_OVERLAPPEDWINDOW)
        : (WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX);

    RECT rc = {0, 0, w, h};
    AdjustWindowRectEx(&rc, state->style, FALSE, state->exStyle);
    std::wstring wTitle = utf8ToWide(windowTitle.empty() ? meta_.name : windowTitle);
    state->hwnd = CreateWindowExW(
        state->exStyle, kWndClass, wTitle.c_str(), state->style,
        CW_USEDEFAULT, CW_USEDEFAULT,
        rc.right - rc.left, rc.bottom - rc.top,
        nullptr, nullptr, GetModuleHandleW(nullptr), nullptr);

    if (!state->hwnd) {
        errOut = "CreateWindowExW fallo al crear HWND para editor VST3.";
        return false;
    }
    SetWindowLongPtrW(state->hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(this));

    state->plugFrame = owned(new EditorWindowState::PlugFrameImpl(state.get()));
    state->view->setFrame(state->plugFrame.get());

    if (state->view->attached(reinterpret_cast<void*>(state->hwnd), kPlatformTypeHWND) != kResultOk) {
        state->view->setFrame(nullptr);
        DestroyWindow(state->hwnd);
        state->hwnd = nullptr;
        errOut = "IPlugView::attached(hwnd, kPlatformTypeHWND) fallo.";
        return false;
    }
    state->attached = true;
    ShowWindow(state->hwnd, SW_SHOW);
    UpdateWindow(state->hwnd);
#else
    // On headless Linux CI, validate IPlugView creation & size negotiation on the same instance
    ViewRect vr = {0, 0, 800, 500};
    state->view->getSize(&vr);
    state->attached = false;
#endif

    editorState_ = std::move(state);
    editorOpen_.store(true, std::memory_order_release);
    return true;
}

void Vst3UnifiedInstance::closeEditorOnUiThread() {
    if (!editorState_) {
        editorOpen_.store(false, std::memory_order_release);
        return;
    }
    if (editorState_->view) {
        if (editorState_->attached) {
            editorState_->view->removed();
            editorState_->attached = false;
        }
        editorState_->view->setFrame(nullptr);
        editorState_->view = nullptr;
    }
    editorState_->scaleSupport = nullptr;
#if defined(_WIN32)
    if (editorState_->hwnd) {
        SetWindowLongPtrW(editorState_->hwnd, GWLP_USERDATA, 0);
        if (IsWindow(editorState_->hwnd)) {
            DestroyWindow(editorState_->hwnd);
        }
        editorState_->hwnd = nullptr;
    }
    editorState_->plugFrame = nullptr;
#endif
    editorState_.reset();
    editorOpen_.store(false, std::memory_order_release);
}

// ==================== REALTIME AUDIO THREAD PROCESS ====================

void Vst3UnifiedInstance::processBlock(const float* inL,
                                       const float* inR,
                                       float* outL,
                                       float* outR,
                                       int32_t numSamples,
                                       const TransportBlockInfo& transport,
                                       int32_t outputBusIndex) noexcept {
    if (!outL || !outR || numSamples <= 0) return;

    if (!activeForRt_.load(std::memory_order_acquire) || !processor_) {
        std::memset(outL, 0, sizeof(float) * static_cast<size_t>(numSamples));
        std::memset(outR, 0, sizeof(float) * static_cast<size_t>(numSamples));
        return;
    }

    rtInProgress_.store(true, std::memory_order_release);
    if (!activeForRt_.load(std::memory_order_acquire)) {
        rtInProgress_.store(false, std::memory_order_release);
        std::memset(outL, 0, sizeof(float) * static_cast<size_t>(numSamples));
        std::memset(outR, 0, sizeof(float) * static_cast<size_t>(numSamples));
        return;
    }

    rtBlocksRequested_.fetch_add(1, std::memory_order_relaxed);
    const int32_t n = std::min<int32_t>(numSamples, maxBlockSize_);
    processData_.numSamples = n;

    // 1. Copy input audio into preallocated HostProcessData input buffers (zero alloc)
    //    and compute exact VST3 silenceFlags so heavy FX (Ozone, MANTRA) can skip idle work.
    bool inputSilent = true;
    if (processData_.numInputs > 0 && processData_.inputs) {
        auto& bus = processData_.inputs[0];
        uint64 silentMask = 0;
        if (bus.numChannels >= 1 && bus.channelBuffers32 && bus.channelBuffers32[0]) {
            if (inL) {
                std::memcpy(bus.channelBuffers32[0], inL, sizeof(float) * static_cast<size_t>(n));
                bool chSilent = true;
                for (int32_t i = 0; i < n; ++i) {
                    if (std::fabs(inL[i]) > 1e-7f) { chSilent = false; break; }
                }
                if (chSilent) silentMask |= 1ULL;
                else inputSilent = false;
            } else {
                std::memset(bus.channelBuffers32[0], 0, sizeof(float) * static_cast<size_t>(n));
                silentMask |= 1ULL;
            }
        }
        if (bus.numChannels >= 2 && bus.channelBuffers32 && bus.channelBuffers32[1]) {
            const float* srcR = inR ? inR : inL;
            if (srcR) {
                std::memcpy(bus.channelBuffers32[1], srcR, sizeof(float) * static_cast<size_t>(n));
                bool chSilent = true;
                for (int32_t i = 0; i < n; ++i) {
                    if (std::fabs(srcR[i]) > 1e-7f) { chSilent = false; break; }
                }
                if (chSilent) silentMask |= 2ULL;
                else inputSilent = false;
            } else {
                std::memset(bus.channelBuffers32[1], 0, sizeof(float) * static_cast<size_t>(n));
                silentMask |= 2ULL;
            }
        }
        bus.silenceFlags = silentMask;
    }

    // 2. Drain lock-free UI->RT parameter changes and MIDI events
    inputParamChanges_.clearQueue();
    outputParamChanges_.clearQueue();
    inputEvents_.clear();
    outputEvents_.clear();

    bool hadParamOrEvent = false;
    RtParamChange pc{};
    while (uiToRtParams_.pop(pc)) {
        hadParamOrEvent = true;
        int32 qIdx = 0;
        IParamValueQueue* q = inputParamChanges_.addParameterData(pc.id, qIdx);
        if (q) {
            int32 ptIdx = 0;
            q->addPoint(std::max<int32>(0, std::min<int32>(n - 1, pc.sampleOffset)), pc.normalizedValue, ptIdx);
        }
    }

    uint64_t drainedEvents = 0;
    RtMidiEvent me{};
    while (uiToRtEvents_.pop(me)) {
        hadParamOrEvent = true;
        ++drainedEvents;
        const int32 off = std::max<int32>(0, std::min<int32>(n - 1, me.sampleOffset));
        const int16 ch = static_cast<int16>(me.channel & 0x0F);

        if (me.kind == RtMidiEvent::Kind::NoteOn || me.kind == RtMidiEvent::Kind::NoteOff) {
            Event ev{};
            ev.busIndex = 0;
            ev.sampleOffset = off;
            ev.ppqPosition = 0.0;
            ev.flags = Event::kIsLive;
            if (me.kind == RtMidiEvent::Kind::NoteOn && me.value > 0.0f) {
                ev.type = Event::kNoteOnEvent;
                ev.noteOn.channel = ch;
                ev.noteOn.pitch = static_cast<int16>(me.data1 & 0x7F);
                ev.noteOn.tuning = 0.0f;
                ev.noteOn.velocity = std::max(0.0f, std::min(1.0f, me.value));
                ev.noteOn.length = 0;
                ev.noteOn.noteId = -1;
            } else {
                ev.type = Event::kNoteOffEvent;
                ev.noteOff.channel = ch;
                ev.noteOff.pitch = static_cast<int16>(me.data1 & 0x7F);
                ev.noteOff.velocity = 0.0f;
                ev.noteOff.noteId = -1;
                ev.noteOff.tuning = 0.0f;
            }
            inputEvents_.addEvent(ev);
        } else if (hasMidiMapping_) {
            // Map MIDI CC / PitchBend / ChannelPressure via cached IMidiMapping (zero locks!)
            ParamID mappedId = kNoParamId;
            if (me.kind == RtMidiEvent::Kind::ControlChange && me.data1 >= 0 && me.data1 < 128) {
                mappedId = midiMapping_[static_cast<size_t>(ch)][static_cast<size_t>(me.data1)];
            } else if (me.kind == RtMidiEvent::Kind::PitchBend) {
                mappedId = midiMapping_[static_cast<size_t>(ch)][kMidiPitchBendSlot];
            } else if (me.kind == RtMidiEvent::Kind::ChannelPressure) {
                mappedId = midiMapping_[static_cast<size_t>(ch)][kMidiAfterTouchSlot];
            }
            if (mappedId != kNoParamId) {
                int32 qIdx = 0;
                IParamValueQueue* q = inputParamChanges_.addParameterData(mappedId, qIdx);
                if (q) {
                    int32 ptIdx = 0;
                    q->addPoint(off, std::max(0.0, std::min(1.0, static_cast<double>(me.value))), ptIdx);
                }
            }
        }
    }
    if (drainedEvents > 0) {
        rtEventsProcessed_.fetch_add(drainedEvents, std::memory_order_relaxed);
    }

    // Safe idle-tail bypass for pure audio FX (never for instruments, MIDI-capable FX, or kInfiniteTail)
    if (!inputSilent || hadParamOrEvent) {
        consecutiveSilentOutSamples_ = 0;
    } else if (!offlineMode_ && !meta_.isInstrument && !meta_.hasEventInput &&
               meta_.tailSamples != kInfiniteTail && !editorOpen_.load(std::memory_order_relaxed)) {
        const uint64_t tailHold = std::max<uint64_t>(
            static_cast<uint64_t>(meta_.tailSamples) + static_cast<uint64_t>(std::max<int32_t>(0, latencySamples_.load(std::memory_order_relaxed))),
            static_cast<uint64_t>(sampleRate_ * 2.0));
        if (consecutiveSilentOutSamples_ > tailHold) {
            std::memset(outL, 0, sizeof(float) * static_cast<size_t>(numSamples));
            std::memset(outR, 0, sizeof(float) * static_cast<size_t>(numSamples));
            rtBlocksProcessed_.fetch_add(1, std::memory_order_relaxed);
            rtInProgress_.store(false, std::memory_order_release);
            return;
        }
    }

    // Clear active preallocated output buses before process() (multi-out safe)
    if (processData_.numOutputs > 0 && processData_.outputs) {
        for (int32 b = 0; b < processData_.numOutputs; ++b) {
            auto& bus = processData_.outputs[b];
            bus.silenceFlags = 0;
            for (int32 ch = 0; ch < bus.numChannels; ++ch) {
                if (bus.channelBuffers32 && bus.channelBuffers32[ch]) {
                    std::memset(bus.channelBuffers32[ch], 0, sizeof(float) * static_cast<size_t>(n));
                }
            }
        }
    }

    // 3. Populate full ProcessContext (kPlaying is strictly honest!)
    const double sr = transport.sampleRate > 0.0 ? transport.sampleRate : sampleRate_;
    const double tempo = transport.tempo > 0.0 ? transport.tempo : 120.0;
    const int32 sigNum = transport.timeSigNum > 0 ? transport.timeSigNum : 4;
    const int32 sigDen = transport.timeSigDen > 0 ? transport.timeSigDen : 4;

    processContext_.state =
        ProcessContext::kTempoValid |
        ProcessContext::kTimeSigValid |
        ProcessContext::kProjectTimeMusicValid |
        ProcessContext::kBarPositionValid |
        (transport.playing ? ProcessContext::kPlaying : 0);
    processContext_.sampleRate = sr;
    processContext_.projectTimeSamples = transport.projectTimeSamples;
    processContext_.tempo = tempo;
    processContext_.timeSigNumerator = sigNum;
    processContext_.timeSigDenominator = sigDen;
    const double sec = static_cast<double>(transport.projectTimeSamples) / sr;
    const double quarterNotes = sec * (tempo / 60.0);
    processContext_.projectTimeMusic = quarterNotes;
    const double beatsPerBar = static_cast<double>(sigNum) * (4.0 / static_cast<double>(sigDen));
    processContext_.barPositionMusic = beatsPerBar > 0.0 ? std::floor(quarterNotes / beatsPerBar) * beatsPerBar : 0.0;

    // 4. Execute IAudioProcessor::process() and VALIDATE tresult
    const tresult procRes = processor_->process(processData_);
    lastProcessResult_.store(static_cast<int32_t>(procRes), std::memory_order_relaxed);
    const bool procOk = (procRes == kResultOk || procRes == kNotImplemented);
    if (procOk) {
        rtBlocksProcessed_.fetch_add(1, std::memory_order_relaxed);
    } else {
        rtBlocksFailed_.fetch_add(1, std::memory_order_relaxed);
    }

    // 5. Copy sanitized output audio from selected output bus (strip NaN/Inf)
    bool produced = false;
    if (procOk && processData_.numOutputs > 0 && processData_.outputs) {
        const int32 busIdx = (outputBusIndex >= 0 && outputBusIndex < processData_.numOutputs) ? outputBusIndex : 0;
        auto& bus = processData_.outputs[busIdx];
        const float* srcL = (bus.numChannels >= 1 && bus.channelBuffers32) ? bus.channelBuffers32[0] : nullptr;
        const float* srcR = (bus.numChannels >= 2 && bus.channelBuffers32) ? bus.channelBuffers32[1] : srcL;
        for (int32_t i = 0; i < n; ++i) {
            float l = srcL ? srcL[i] : 0.0f;
            float r = srcR ? srcR[i] : 0.0f;
            l = std::isfinite(l) ? l : 0.0f;
            r = std::isfinite(r) ? r : 0.0f;
            outL[i] = l;
            outR[i] = r;
            if (std::fabs(l) > 1e-6f || std::fabs(r) > 1e-6f) produced = true;
        }
    } else {
        std::memset(outL, 0, sizeof(float) * static_cast<size_t>(n));
        std::memset(outR, 0, sizeof(float) * static_cast<size_t>(n));
    }
    if (produced) {
        rtAudioProduced_.store(true, std::memory_order_relaxed);
        consecutiveSilentOutSamples_ = 0;
    } else if (inputSilent) {
        consecutiveSilentOutSamples_ += static_cast<uint64_t>(n);
    }
    if (n < numSamples) {
        std::memset(outL + n, 0, sizeof(float) * static_cast<size_t>(numSamples - n));
        std::memset(outR + n, 0, sizeof(float) * static_cast<size_t>(numSamples - n));
    }

    // 6. Forward outputParameterChanges from RT thread -> UI thread via lock-free SPSC queue
    const int32 outCount = outputParamChanges_.getParameterCount();
    for (int32 i = 0; i < outCount; ++i) {
        IParamValueQueue* q = outputParamChanges_.getParameterData(i);
        if (!q || q->getPointCount() <= 0) continue;
        int32 offset = 0;
        ParamValue val = 0.0;
        if (q->getPoint(q->getPointCount() - 1, offset, val) == kResultOk) {
            RtParamChange outMsg{q->getParameterId(), val, offset};
            if (rtToUiParams_.push(outMsg)) {
                rtOutputParamUpdates_.fetch_add(1, std::memory_order_relaxed);
            }
        }
    }

    rtInProgress_.store(false, std::memory_order_release);
}

} // namespace jmc::engine
