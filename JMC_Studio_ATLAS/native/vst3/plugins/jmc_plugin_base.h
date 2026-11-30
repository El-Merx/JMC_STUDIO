#pragma once
// JMC Studio ATLAS - reference VST3 plugin base (clean-room, uses only MIT Steinberg pluginterfaces).
// A "single component effect": one object implements IComponent, IAudioProcessor and IEditController.
#include "pluginterfaces/base/ipluginbase.h"
#include "pluginterfaces/base/ibstream.h"
#include "pluginterfaces/vst/ivstcomponent.h"
#include "pluginterfaces/vst/ivstaudioprocessor.h"
#include "pluginterfaces/vst/ivsteditcontroller.h"
#include "pluginterfaces/vst/ivstevents.h"
#include "pluginterfaces/vst/ivstunits.h"
#include "pluginterfaces/vst/ivstparameterchanges.h"
#include "pluginterfaces/vst/ivstprocesscontext.h"
#include "pluginterfaces/vst/vstspeaker.h"

#include "pluginterfaces/gui/iplugview.h"
#include "pluginterfaces/vst/ivstmidicontrollers.h"
#if defined(_WIN32)
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#endif

#include <atomic>
#include <cmath>
#include <cstdio>
#include <cstdint>
#include <cstring>
#include <string>
#include <vector>

namespace jmcref {
using namespace Steinberg;
using namespace Steinberg::Vst;

inline void setStr128(String128 dst, const char* ascii) {
    int i = 0;
    for (; ascii[i] && i < 127; ++i) dst[i] = static_cast<TChar>(static_cast<unsigned char>(ascii[i]));
    dst[i] = 0;
}

struct ParamDef {
    ParamID id;
    const char* title;
    const char* units;
    double minPlain;
    double maxPlain;
    double defaultPlain;
    int32 stepCount;  // 0 continuous
    bool logScale;
};

class PluginBase : public IComponent, public IAudioProcessor, public IEditController, public IMidiMapping {
public:
    PluginBase(std::vector<ParamDef> defs, bool instrument, uint32 latency, bool enableGui = false)
        : defs_(std::move(defs)), instrument_(instrument), latency_(latency), enableGui_(enableGui) {
        values_.resize(defs_.size());
        for (size_t i = 0; i < defs_.size(); ++i) values_[i] = plainToNorm(i, defs_[i].defaultPlain);
    }
    virtual ~PluginBase() = default;

    // ---- FUnknown
    tresult PLUGIN_API queryInterface(const TUID iid, void** obj) override {
        if (!obj) return kInvalidArgument;
        *obj = nullptr;
        if (FUnknownPrivate::iidEqual(iid, FUnknown::iid) || FUnknownPrivate::iidEqual(iid, IPluginBase::iid) ||
            FUnknownPrivate::iidEqual(iid, IComponent::iid)) {
            *obj = static_cast<IComponent*>(this);
        } else if (FUnknownPrivate::iidEqual(iid, IAudioProcessor::iid)) {
            *obj = static_cast<IAudioProcessor*>(this);
        } else if (FUnknownPrivate::iidEqual(iid, IEditController::iid)) {
            *obj = static_cast<IEditController*>(this);
        } else if (FUnknownPrivate::iidEqual(iid, IMidiMapping::iid) && hasMidiMapping()) {
            *obj = static_cast<IMidiMapping*>(this);
        } else {
            return kNoInterface;
        }
        addRef();
        return kResultOk;
    }
    uint32 PLUGIN_API addRef() override { return ++ref_; }
    uint32 PLUGIN_API release() override {
        uint32 r = --ref_;
        if (r == 0) delete this;
        return r;
    }

    // ---- IPluginBase
    tresult PLUGIN_API initialize(FUnknown*) override { return kResultOk; }
    tresult PLUGIN_API terminate() override { return kResultOk; }

    // ---- IComponent
    tresult PLUGIN_API getControllerClassId(TUID) override { return kNotImplemented; }  // combined component
    tresult PLUGIN_API setIoMode(IoMode) override { return kResultOk; }
    int32 PLUGIN_API getBusCount(MediaType type, BusDirection dir) override {
        if (type == kAudio) return (dir == kOutput || !instrument_) ? 1 : 0;
        if (type == kEvent) return (instrument_ && dir == kInput) ? 1 : 0;
        return 0;
    }
    tresult PLUGIN_API getBusInfo(MediaType type, BusDirection dir, int32 index, BusInfo& bus) override {
        if (index != 0) return kInvalidArgument;
        if (type == kAudio && getBusCount(kAudio, dir) == 1) {
            bus.mediaType = kAudio;
            bus.direction = dir;
            bus.channelCount = 2;
            setStr128(bus.name, dir == kInput ? "Stereo In" : "Stereo Out");
            bus.busType = kMain;
            bus.flags = BusInfo::kDefaultActive;
            return kResultOk;
        }
        if (type == kEvent && instrument_ && dir == kInput) {
            bus.mediaType = kEvent;
            bus.direction = kInput;
            bus.channelCount = 1;
            setStr128(bus.name, "MIDI In");
            bus.busType = kMain;
            bus.flags = BusInfo::kDefaultActive;
            return kResultOk;
        }
        return kInvalidArgument;
    }
    tresult PLUGIN_API getRoutingInfo(RoutingInfo&, RoutingInfo&) override { return kNotImplemented; }
    tresult PLUGIN_API activateBus(MediaType, BusDirection, int32, TBool) override { return kResultOk; }
    tresult PLUGIN_API setActive(TBool state) override {
        active_ = state != 0;
        if (active_) onActivate();
        return kResultOk;
    }
    tresult PLUGIN_API setState(IBStream* state) override { return readState(state); }
    tresult PLUGIN_API getState(IBStream* state) override { return writeState(state); }

    // ---- IAudioProcessor
    tresult PLUGIN_API setBusArrangements(SpeakerArrangement* inputs, int32 numIns, SpeakerArrangement* outputs,
                                          int32 numOuts) override {
        int32 wantIns = instrument_ ? 0 : 1;
        if (numIns != wantIns || numOuts != 1) return kResultFalse;
        if (numIns == 1 && inputs[0] != SpeakerArr::kStereo) return kResultFalse;
        if (outputs[0] != SpeakerArr::kStereo) return kResultFalse;
        return kResultTrue;
    }
    tresult PLUGIN_API getBusArrangement(BusDirection, int32 index, SpeakerArrangement& arr) override {
        if (index != 0) return kInvalidArgument;
        arr = SpeakerArr::kStereo;
        return kResultOk;
    }
    tresult PLUGIN_API canProcessSampleSize(int32 s) override { return s == kSample32 ? kResultTrue : kResultFalse; }
    uint32 PLUGIN_API getLatencySamples() override { return latency_; }
    tresult PLUGIN_API setupProcessing(ProcessSetup& s) override {
        sampleRate_ = s.sampleRate > 0 ? s.sampleRate : 48000.0;
        maxBlock_ = s.maxSamplesPerBlock;
        onSetup();
        return kResultOk;
    }
    tresult PLUGIN_API setProcessing(TBool) override { return kResultOk; }
    uint32 PLUGIN_API getTailSamples() override { return tail_; }

    tresult PLUGIN_API process(ProcessData& data) override {
        if (data.inputParameterChanges) {
            int32 n = data.inputParameterChanges->getParameterCount();
            for (int32 i = 0; i < n; ++i) {
                IParamValueQueue* q = data.inputParameterChanges->getParameterData(i);
                if (!q) continue;
                int32 pts = q->getPointCount();
                if (pts <= 0) continue;
                int32 off;
                ParamValue v;
                if (q->getPoint(pts - 1, off, v) == kResultOk) setNormalizedById(q->getParameterId(), v);
            }
        }
        return processAudio(data);
    }

    // ---- IEditController
    tresult PLUGIN_API setComponentState(IBStream* state) override { return readState(state); }
    int32 PLUGIN_API getParameterCount() override { return static_cast<int32>(defs_.size()); }
    tresult PLUGIN_API getParameterInfo(int32 i, ParameterInfo& info) override {
        if (i < 0 || i >= static_cast<int32>(defs_.size())) return kInvalidArgument;
        const ParamDef& d = defs_[static_cast<size_t>(i)];
        std::memset(&info, 0, sizeof(info));
        info.id = d.id;
        setStr128(info.title, d.title);
        setStr128(info.shortTitle, d.title);
        setStr128(info.units, d.units);
        info.stepCount = d.stepCount;
        info.defaultNormalizedValue = plainToNorm(static_cast<size_t>(i), d.defaultPlain);
        info.unitId = kRootUnitId;
        info.flags = ParameterInfo::kCanAutomate;
        return kResultOk;
    }
    tresult PLUGIN_API getParamStringByValue(ParamID id, ParamValue v, String128 str) override {
        int i = indexOf(id);
        if (i < 0) return kInvalidArgument;
        char buf[64];
        std::snprintf(buf, sizeof(buf), "%.2f", normToPlain(static_cast<size_t>(i), v));
        setStr128(str, buf);
        return kResultOk;
    }
    tresult PLUGIN_API getParamValueByString(ParamID id, TChar* str, ParamValue& v) override {
        int i = indexOf(id);
        if (i < 0) return kInvalidArgument;
        std::string a;
        for (int k = 0; str[k] && k < 64; ++k) a.push_back(static_cast<char>(str[k]));
        v = plainToNorm(static_cast<size_t>(i), std::atof(a.c_str()));
        return kResultOk;
    }
    ParamValue PLUGIN_API normalizedParamToPlain(ParamID id, ParamValue v) override {
        int i = indexOf(id);
        return i < 0 ? 0.0 : normToPlain(static_cast<size_t>(i), v);
    }
    ParamValue PLUGIN_API plainParamToNormalized(ParamID id, ParamValue p) override {
        int i = indexOf(id);
        return i < 0 ? 0.0 : plainToNorm(static_cast<size_t>(i), p);
    }
    ParamValue PLUGIN_API getParamNormalized(ParamID id) override {
        int i = indexOf(id);
        return i < 0 ? 0.0 : values_[static_cast<size_t>(i)];
    }
    tresult PLUGIN_API setParamNormalized(ParamID id, ParamValue v) override { return setNormalizedById(id, v) ? kResultOk : kInvalidArgument; }
    tresult PLUGIN_API setComponentHandler(IComponentHandler* h) override {
        handler_ = h;
        return kResultOk;
    }

    // ---- IMidiMapping
    tresult PLUGIN_API getMidiControllerAssignment(int32, int16, CtrlNumber, ParamID&) override { return kResultFalse; }

    void editParamFromGui(ParamID id, double plainVal) {
        int i = indexOf(id);
        if (i < 0) return;
        double norm = plainToNorm(static_cast<size_t>(i), plainVal);
        setNormalizedById(id, norm);
        if (handler_) {
            handler_->beginEdit(id);
            handler_->performEdit(id, norm);
            handler_->endEdit(id);
        }
    }

    double currentPlain(ParamID id) const { return plain(id); }
    const std::vector<ParamDef>& paramDefs() const { return defs_; }

    class RefEditorView : public IPlugView {
    public:
        explicit RefEditorView(PluginBase* owner) : owner_(owner) { owner_->addRef(); }
        virtual ~RefEditorView() {
#if defined(_WIN32)
            if (childHwnd_) { DestroyWindow(childHwnd_); childHwnd_ = nullptr; }
#endif
            if (owner_) owner_->release();
        }
        tresult PLUGIN_API queryInterface(const TUID iid, void** obj) override {
            if (!obj) return kInvalidArgument;
            if (FUnknownPrivate::iidEqual(iid, FUnknown::iid) || FUnknownPrivate::iidEqual(iid, IPlugView::iid)) {
                addRef();
                *obj = static_cast<IPlugView*>(this);
                return kResultOk;
            }
            *obj = nullptr;
            return kNoInterface;
        }
        uint32 PLUGIN_API addRef() override { return ++ref_; }
        uint32 PLUGIN_API release() override {
            uint32 r = --ref_;
            if (r == 0) delete this;
            return r;
        }
        tresult PLUGIN_API isPlatformTypeSupported(FIDString type) override {
            if (!type) return kResultFalse;
#if defined(_WIN32)
            return std::strcmp(type, kPlatformTypeHWND) == 0 ? kResultTrue : kResultFalse;
#else
            return std::strcmp(type, kPlatformTypeX11EmbedWindowID) == 0 ? kResultTrue : kResultFalse;
#endif
        }
        tresult PLUGIN_API attached(void* parent, FIDString type) override {
            if (isPlatformTypeSupported(type) != kResultTrue || !parent) return kInvalidArgument;
#if defined(_WIN32)
            HINSTANCE inst = GetModuleHandleW(nullptr);
            static bool reg = false;
            if (!reg) {
                WNDCLASSW wc = {};
                wc.lpfnWndProc = &RefEditorView::ViewWndProc;
                wc.hInstance = inst;
                wc.lpszClassName = L"JMCRefPluginChildView";
                wc.hbrBackground = reinterpret_cast<HBRUSH>(COLOR_BTNFACE + 1);
                wc.hCursor = LoadCursor(nullptr, IDC_ARROW);
                RegisterClassW(&wc);
                reg = true;
            }
            HWND pHwnd = reinterpret_cast<HWND>(parent);
            childHwnd_ = CreateWindowExW(0, L"JMCRefPluginChildView", L"JMC VST3 Native View",
                                         WS_CHILD | WS_VISIBLE, 0, 0, width_, height_, pHwnd, nullptr, inst, this);
            if (!childHwnd_) return kResultFalse;
            labelHwnd_ = CreateWindowExW(0, L"STATIC", L"", WS_CHILD | WS_VISIBLE, 16, 16, 388, 48, childHwnd_, nullptr, inst, nullptr);
            CreateWindowExW(0, L"BUTTON", L"-6.02 dB", WS_CHILD | WS_VISIBLE | BS_PUSHBUTTON, 16, 84, 110, 36, childHwnd_, reinterpret_cast<HMENU>(101), inst, nullptr);
            CreateWindowExW(0, L"BUTTON", L"0.00 dB", WS_CHILD | WS_VISIBLE | BS_PUSHBUTTON, 146, 84, 110, 36, childHwnd_, reinterpret_cast<HMENU>(102), inst, nullptr);
            CreateWindowExW(0, L"BUTTON", L"+6.02 dB", WS_CHILD | WS_VISIBLE | BS_PUSHBUTTON, 276, 84, 110, 36, childHwnd_, reinterpret_cast<HMENU>(103), inst, nullptr);
            refreshReadout();
#endif
            return kResultOk;
        }
        tresult PLUGIN_API removed() override {
#if defined(_WIN32)
            if (childHwnd_) {
                DestroyWindow(childHwnd_);
                childHwnd_ = nullptr;
                labelHwnd_ = nullptr;
            }
#endif
            return kResultOk;
        }
        tresult PLUGIN_API onWheel(float) override { return kResultFalse; }
        tresult PLUGIN_API onKeyDown(char16, int16, int16) override { return kResultFalse; }
        tresult PLUGIN_API onKeyUp(char16, int16, int16) override { return kResultFalse; }
        tresult PLUGIN_API getSize(ViewRect* size) override {
            if (!size) return kInvalidArgument;
            size->left = 0;
            size->top = 0;
            size->right = width_;
            size->bottom = height_;
            return kResultOk;
        }
        tresult PLUGIN_API onSize(ViewRect* newSize) override {
            if (!newSize) return kInvalidArgument;
            width_ = std::max<int32>(240, newSize->right - newSize->left);
            height_ = std::max<int32>(160, newSize->bottom - newSize->top);
#if defined(_WIN32)
            if (childHwnd_) SetWindowPos(childHwnd_, nullptr, 0, 0, width_, height_, SWP_NOZORDER | SWP_NOACTIVATE);
#endif
            return kResultOk;
        }
        tresult PLUGIN_API onFocus(TBool) override { return kResultOk; }
        tresult PLUGIN_API setFrame(IPlugFrame* f) override { frame_ = f; return kResultOk; }
        tresult PLUGIN_API canResize() override { return kResultTrue; }
        tresult PLUGIN_API checkSizeConstraint(ViewRect* r) override {
            if (!r) return kInvalidArgument;
            if (r->right - r->left < 240) r->right = r->left + 240;
            if (r->bottom - r->top < 160) r->bottom = r->top + 160;
            return kResultOk;
        }
#if defined(_WIN32)
        void refreshReadout() {
            if (!labelHwnd_ || !owner_ || owner_->paramDefs().empty()) return;
            const auto& d = owner_->paramDefs()[0];
            wchar_t buf[160];
            std::swprintf(buf, 160, L"JMC Native VST3 IPlugView  |  %hs: %.2f %hs", d.title, owner_->currentPlain(d.id), d.units);
            SetWindowTextW(labelHwnd_, buf);
        }
        static LRESULT CALLBACK ViewWndProc(HWND h, UINT m, WPARAM w, LPARAM l) {
            if (m == WM_NCCREATE) {
                auto* cs = reinterpret_cast<CREATESTRUCTW*>(l);
                SetWindowLongPtrW(h, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(cs->lpCreateParams));
            }
            auto* self = reinterpret_cast<RefEditorView*>(GetWindowLongPtrW(h, GWLP_USERDATA));
            if (m == WM_COMMAND && self && self->owner_ && !self->owner_->paramDefs().empty()) {
                ParamID pid = self->owner_->paramDefs()[0].id;
                int id = LOWORD(w);
                if (id == 101) self->owner_->editParamFromGui(pid, -6.0206);
                else if (id == 102) self->owner_->editParamFromGui(pid, 0.0);
                else if (id == 103) self->owner_->editParamFromGui(pid, 6.0206);
                self->refreshReadout();
                return 0;
            }
            return DefWindowProcW(h, m, w, l);
        }
        HWND childHwnd_ = nullptr;
        HWND labelHwnd_ = nullptr;
#endif
    private:
        PluginBase* owner_ = nullptr;
        IPlugFrame* frame_ = nullptr;
        int32 width_ = 420;
        int32 height_ = 180;
        std::atomic<uint32> ref_{1};
    };

    IPlugView* PLUGIN_API createView(FIDString name) override {
        if (!enableGui_) return nullptr;
        if (name && std::strcmp(name, ViewType::kEditor) != 0) return nullptr;
        return new RefEditorView(this);
    }

protected:
    virtual tresult processAudio(ProcessData& data) = 0;
    virtual void onActivate() {}
    virtual void onSetup() {}
    virtual bool hasMidiMapping() const { return false; }

    double plain(ParamID id) const {
        int i = indexOf(id);
        return i < 0 ? 0.0 : normToPlain(static_cast<size_t>(i), values_[static_cast<size_t>(i)]);
    }

    int indexOf(ParamID id) const {
        for (size_t i = 0; i < defs_.size(); ++i)
            if (defs_[i].id == id) return static_cast<int>(i);
        return -1;
    }
    double normToPlain(size_t i, double n) const {
        const ParamDef& d = defs_[i];
        n = n < 0 ? 0 : (n > 1 ? 1 : n);
        if (d.logScale && d.minPlain > 0) return d.minPlain * std::pow(d.maxPlain / d.minPlain, n);
        return d.minPlain + (d.maxPlain - d.minPlain) * n;
    }
    double plainToNorm(size_t i, double p) const {
        const ParamDef& d = defs_[i];
        double n;
        if (d.logScale && d.minPlain > 0) n = std::log(std::max(p, d.minPlain) / d.minPlain) / std::log(d.maxPlain / d.minPlain);
        else n = (p - d.minPlain) / (d.maxPlain - d.minPlain);
        return n < 0 ? 0 : (n > 1 ? 1 : n);
    }
    bool setNormalizedById(ParamID id, double v) {
        int i = indexOf(id);
        if (i < 0) return false;
        values_[static_cast<size_t>(i)] = v < 0 ? 0 : (v > 1 ? 1 : v);
        return true;
    }

    tresult writeState(IBStream* s) {
        if (!s) return kInvalidArgument;
        uint32_t magic = 0x434D4A31;  // 'JMC1'
        uint32_t n = static_cast<uint32_t>(values_.size());
        int32 w;
        s->write(&magic, 4, &w);
        s->write(&n, 4, &w);
        for (double v : values_) s->write(&v, 8, &w);
        return kResultOk;
    }
    tresult readState(IBStream* s) {
        if (!s) return kInvalidArgument;
        uint32_t magic = 0, n = 0;
        int32 r = 0;
        if (s->read(&magic, 4, &r) != kResultOk || r != 4 || magic != 0x434D4A31) return kResultFalse;
        if (s->read(&n, 4, &r) != kResultOk || r != 4 || n != values_.size()) return kResultFalse;
        for (size_t i = 0; i < values_.size(); ++i) {
            double v = 0;
            if (s->read(&v, 8, &r) != kResultOk || r != 8) return kResultFalse;
            values_[i] = v < 0 ? 0 : (v > 1 ? 1 : v);
        }
        return kResultOk;
    }

    std::vector<ParamDef> defs_;
    std::vector<double> values_;
    bool instrument_;
    uint32 latency_;
    bool enableGui_ = false;
    IComponentHandler* handler_ = nullptr;
    uint32 tail_ = 0;
    double sampleRate_ = 48000.0;
    int32 maxBlock_ = 4096;
    bool active_ = false;
    std::atomic<uint32> ref_{1};
};

// Minimal IPluginFactory3 supporting a single Audio Module Class.
struct ClassDesc {
    TUID cid;
    const char* name;
    const char* subCategories;  // "Fx" or "Instrument|Synth"
    const char* version;
    IComponent* (*create)();
};

class Factory : public IPluginFactory3 {
public:
    Factory(const ClassDesc& d, const char* vendor) : d_(d), vendor_(vendor) {}
    tresult PLUGIN_API queryInterface(const TUID iid, void** obj) override {
        if (!obj) return kInvalidArgument;
        if (FUnknownPrivate::iidEqual(iid, FUnknown::iid) || FUnknownPrivate::iidEqual(iid, IPluginFactory::iid) ||
            FUnknownPrivate::iidEqual(iid, IPluginFactory2::iid) || FUnknownPrivate::iidEqual(iid, IPluginFactory3::iid)) {
            addRef();
            *obj = static_cast<IPluginFactory3*>(this);
            return kResultOk;
        }
        *obj = nullptr;
        return kNoInterface;
    }
    uint32 PLUGIN_API addRef() override { return ++ref_; }
    uint32 PLUGIN_API release() override { return --ref_; }  // static lifetime
    tresult PLUGIN_API getFactoryInfo(PFactoryInfo* info) override {
        std::memset(info, 0, sizeof(*info));
        std::strncpy(info->vendor, vendor_, sizeof(info->vendor) - 1);
        std::strncpy(info->url, "https://github.com/El-Merx/JMC_STUDIO", sizeof(info->url) - 1);
        std::strncpy(info->email, "noreply@example.invalid", sizeof(info->email) - 1);
        info->flags = PFactoryInfo::kUnicode;
        return kResultOk;
    }
    int32 PLUGIN_API countClasses() override { return 1; }
    tresult PLUGIN_API getClassInfo(int32 i, PClassInfo* info) override {
        if (i != 0) return kInvalidArgument;
        std::memset(info, 0, sizeof(*info));
        std::memcpy(info->cid, d_.cid, sizeof(TUID));
        info->cardinality = PClassInfo::kManyInstances;
        std::strncpy(info->category, kVstAudioEffectClass, sizeof(info->category) - 1);
        std::strncpy(info->name, d_.name, sizeof(info->name) - 1);
        return kResultOk;
    }
    tresult PLUGIN_API createInstance(FIDString cid, FIDString iid, void** obj) override {
        if (!obj) return kInvalidArgument;
        *obj = nullptr;
        if (std::memcmp(cid, d_.cid, sizeof(TUID)) != 0) return kNoInterface;
        IComponent* c = d_.create();
        tresult r = c->queryInterface(reinterpret_cast<const char*>(iid), obj);
        c->release();
        return r;
    }
    tresult PLUGIN_API getClassInfo2(int32 i, PClassInfo2* info) override {
        if (i != 0) return kInvalidArgument;
        std::memset(info, 0, sizeof(*info));
        std::memcpy(info->cid, d_.cid, sizeof(TUID));
        info->cardinality = PClassInfo::kManyInstances;
        std::strncpy(info->category, kVstAudioEffectClass, sizeof(info->category) - 1);
        std::strncpy(info->name, d_.name, sizeof(info->name) - 1);
        std::strncpy(info->vendor, vendor_, sizeof(info->vendor) - 1);
        std::strncpy(info->version, d_.version, sizeof(info->version) - 1);
        std::strncpy(info->sdkVersion, kVstVersionString, sizeof(info->sdkVersion) - 1);
        std::strncpy(info->subCategories, d_.subCategories, sizeof(info->subCategories) - 1);
        return kResultOk;
    }
    tresult PLUGIN_API getClassInfoUnicode(int32 i, PClassInfoW* info) override {
        if (i != 0) return kInvalidArgument;
        std::memset(info, 0, sizeof(*info));
        std::memcpy(info->cid, d_.cid, sizeof(TUID));
        info->cardinality = PClassInfo::kManyInstances;
        std::strncpy(info->category, kVstAudioEffectClass, sizeof(info->category) - 1);
        for (int k = 0; d_.name[k] && k < 63; ++k) info->name[k] = static_cast<char16>(d_.name[k]);
        for (int k = 0; vendor_[k] && k < 63; ++k) info->vendor[k] = static_cast<char16>(vendor_[k]);
        for (int k = 0; d_.version[k] && k < 63; ++k) info->version[k] = static_cast<char16>(d_.version[k]);
        for (int k = 0; kVstVersionString[k] && k < 63; ++k) info->sdkVersion[k] = static_cast<char16>(kVstVersionString[k]);
        std::strncpy(info->subCategories, d_.subCategories, sizeof(info->subCategories) - 1);
        return kResultOk;
    }
    tresult PLUGIN_API setHostContext(FUnknown*) override { return kResultOk; }

private:
    ClassDesc d_;
    const char* vendor_;
    std::atomic<uint32> ref_{1};
};

}  // namespace jmcref

#if defined(_WIN32)
#define JMC_EXPORT extern "C" __declspec(dllexport)
#else
#define JMC_EXPORT extern "C" __attribute__((visibility("default")))
#endif

#define JMC_DEFINE_PLUGIN_ENTRYPOINTS(DESC, VENDOR)                                                     \
    JMC_EXPORT Steinberg::IPluginFactory* PLUGIN_API GetPluginFactory() {                               \
        static jmcref::Factory factory(DESC, VENDOR);                                                   \
        factory.addRef();                                                                               \
        return &factory;                                                                                \
    }                                                                                                   \
    JMC_EXPORT bool PLUGIN_API ModuleEntry(void*) { return true; }                                      \
    JMC_EXPORT bool PLUGIN_API ModuleExit() { return true; }                                            \
    JMC_EXPORT bool PLUGIN_API InitDll() { return true; }                                               \
    JMC_EXPORT bool PLUGIN_API ExitDll() { return true; }
