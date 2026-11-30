#pragma once
// JMC SIGNAL HOST core: module loading, hosted plugin lifecycle and block processing.
#include "pluginterfaces/base/ipluginbase.h"
#include "pluginterfaces/base/ibstream.h"
#include "pluginterfaces/gui/iplugview.h"
#include "pluginterfaces/vst/ivstaudioprocessor.h"
#include "pluginterfaces/vst/ivstcomponent.h"
#include "pluginterfaces/vst/ivsteditcontroller.h"
#include "pluginterfaces/vst/ivstevents.h"
#include "pluginterfaces/vst/ivsthostapplication.h"
#include "pluginterfaces/vst/ivstmessage.h"
#include "pluginterfaces/vst/ivstmidicontrollers.h"
#include "pluginterfaces/vst/ivstparameterchanges.h"
#include "pluginterfaces/vst/ivstprocesscontext.h"
#include "pluginterfaces/vst/ivstunits.h"
#include "pluginterfaces/vst/vstspeaker.h"

#include "../common/json_min.h"
#include "../common/memory_stream.h"
#include "../common/wav_io.h"

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <functional>
#include <map>
#include <mutex>
#include <string>
#include <vector>

#if defined(_WIN32)
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#else
#include <dirent.h>
#include <dlfcn.h>
#include <sys/stat.h>
#endif

namespace jmchost {
using namespace Steinberg;
using namespace Steinberg::Vst;
using jmc::JsonValue;

struct ClassInfoLite {
    std::string name, vendor, version, subCategories, cidHex;
    TUID cid;
};

inline std::string cidToHex(const TUID cid) {
    static const char* hex = "0123456789ABCDEF";
    std::string s;
    for (int i = 0; i < 16; ++i) {
        unsigned char b = static_cast<unsigned char>(cid[i]);
        s.push_back(hex[b >> 4]);
        s.push_back(hex[b & 15]);
    }
    return s;
}

// ------------------------------------------------------------------ module
struct Module {
    void* handle = nullptr;
    IPluginFactory* factory = nullptr;
    std::string vendor;

    bool open(const std::string& pathIn, std::string& err) {
        std::string path = resolveBinary(pathIn);
        if (path.empty()) {
            err = "No se encontro el binario VST3 dentro de: " + pathIn;
            return false;
        }
#if defined(_WIN32)
        std::wstring w = utf8ToWide(path);
        // LOAD_WITH_ALTERED_SEARCH_PATH resolves companion DLLs inside Contents\x86_64-win\ first
        handle = reinterpret_cast<void*>(LoadLibraryExW(w.c_str(), nullptr, LOAD_WITH_ALTERED_SEARCH_PATH));
        if (!handle) handle = reinterpret_cast<void*>(LoadLibraryW(w.c_str()));
        if (!handle) {
            err = "LoadLibrary fallo (" + std::to_string(GetLastError()) + "): " + path;
            return false;
        }
        using InitFn = bool (*)();
        auto init = reinterpret_cast<InitFn>(GetProcAddress(reinterpret_cast<HMODULE>(handle), "InitDll"));
        if (init && !init()) {
            err = "InitDll devolvio false";
            return false;
        }
        auto getF = reinterpret_cast<IPluginFactory* (*)()>(GetProcAddress(reinterpret_cast<HMODULE>(handle), "GetPluginFactory"));
#else
        handle = dlopen(path.c_str(), RTLD_NOW | RTLD_LOCAL);
        if (!handle) {
            const char* e = dlerror();
            err = std::string("dlopen fallo: ") + (e ? e : "?");
            return false;
        }
        using EntryFn = bool (*)(void*);
        auto entry = reinterpret_cast<EntryFn>(dlsym(handle, "ModuleEntry"));
        if (entry && !entry(handle)) {
            err = "ModuleEntry devolvio false";
            return false;
        }
        auto getF = reinterpret_cast<IPluginFactory* (*)()>(dlsym(handle, "GetPluginFactory"));
#endif
        if (!getF) {
            err = "El modulo no exporta GetPluginFactory";
            return false;
        }
        factory = getF();
        if (!factory) {
            err = "GetPluginFactory devolvio null";
            return false;
        }
        PFactoryInfo fi;
        if (factory->getFactoryInfo(&fi) == kResultOk) vendor = fi.vendor;
        return true;
    }

    std::vector<ClassInfoLite> audioClasses() {
        std::vector<ClassInfoLite> out;
        if (!factory) return out;
        IPluginFactory2* f2 = nullptr;
        factory->queryInterface(IPluginFactory2::iid, reinterpret_cast<void**>(&f2));
        int32 n = factory->countClasses();
        for (int32 i = 0; i < n; ++i) {
            ClassInfoLite c;
            if (f2) {
                PClassInfo2 ci;
                if (f2->getClassInfo2(i, &ci) != kResultOk) continue;
                if (std::strcmp(ci.category, kVstAudioEffectClass) != 0) continue;
                c.name = ci.name;
                c.vendor = ci.vendor;
                c.version = ci.version;
                c.subCategories = ci.subCategories;
                std::memcpy(c.cid, ci.cid, sizeof(TUID));
            } else {
                PClassInfo ci;
                if (factory->getClassInfo(i, &ci) != kResultOk) continue;
                if (std::strcmp(ci.category, kVstAudioEffectClass) != 0) continue;
                c.name = ci.name;
                c.vendor = vendor;
                std::memcpy(c.cid, ci.cid, sizeof(TUID));
            }
            c.cidHex = cidToHex(c.cid);
            out.push_back(c);
        }
        if (f2) f2->release();
        return out;
    }

    void close() {
        if (factory) factory->release();
        factory = nullptr;
        // The shared object is intentionally kept loaded until process exit (plugin threads may outlive release()).
    }

#if defined(_WIN32)
    static std::wstring utf8ToWide(const std::string& s) {
        if (s.empty()) return L"";
        int n = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), nullptr, 0);
        if (n <= 0) return L"";
        std::wstring w(static_cast<size_t>(n), L'\0');
        MultiByteToWideChar(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), &w[0], n);
        return w;
    }
    static std::string wideToUtf8(const std::wstring& w) {
        if (w.empty()) return "";
        int n = WideCharToMultiByte(CP_UTF8, 0, w.c_str(), static_cast<int>(w.size()), nullptr, 0, nullptr, nullptr);
        if (n <= 0) return "";
        std::string s(static_cast<size_t>(n), '\0');
        WideCharToMultiByte(CP_UTF8, 0, w.c_str(), static_cast<int>(w.size()), &s[0], n, nullptr, nullptr);
        return s;
    }
#endif

    static bool endsWithVst3(const std::string& s) {
        if (s.size() <= 5) return false;
        std::string tail = s.substr(s.size() - 5);
        for (char& c : tail) {
            if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
        }
        return tail == ".vst3";
    }

    static std::string resolveBinary(const std::string& p) {
#if defined(_WIN32)
        std::wstring wp = utf8ToWide(p);
        DWORD attr = GetFileAttributesW(wp.c_str());
        if (attr == INVALID_FILE_ATTRIBUTES) return "";
        if (!(attr & FILE_ATTRIBUTE_DIRECTORY)) return p;
        std::string stem = baseName(p);
        std::string cand = p + "\\Contents\\x86_64-win\\" + stem;
        if (GetFileAttributesW(utf8ToWide(cand).c_str()) != INVALID_FILE_ATTRIBUTES) return cand;
        // Fallback: some third-party VST3 bundles name the inner .vst3 differently from the outer folder
        std::string archDir = p + "\\Contents\\x86_64-win";
        WIN32_FIND_DATAW fd;
        HANDLE h = FindFirstFileW(utf8ToWide(archDir + "\\*").c_str(), &fd);
        if (h != INVALID_HANDLE_VALUE) {
            std::string found;
            do {
                if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) continue;
                std::string fn = wideToUtf8(fd.cFileName);
                if (endsWithVst3(fn)) {
                    found = archDir + "\\" + fn;
                    break;
                }
            } while (FindNextFileW(h, &fd));
            FindClose(h);
            if (!found.empty()) return found;
        }
        return "";
#else
        struct stat st;
        if (stat(p.c_str(), &st) != 0) return "";
        if (!S_ISDIR(st.st_mode)) return p;
        std::string stem = baseName(p);
        auto dot = stem.rfind('.');
        if (dot != std::string::npos) stem = stem.substr(0, dot);
        std::string cand = p + "/Contents/x86_64-linux/" + stem + ".so";
        if (stat(cand.c_str(), &st) == 0) return cand;
        return "";
#endif
    }
    static std::string baseName(std::string p) {
        while (!p.empty() && (p.back() == '/' || p.back() == '\\')) p.pop_back();
        auto s = p.find_last_of("/\\");
        return s == std::string::npos ? p : p.substr(s + 1);
    }
};

// Recursively find *.vst3 bundles / files below root (or root itself).
inline void walkVst3(const std::string& dir, int depth, std::vector<std::string>& out) {
    if (depth > 4) return;
#if defined(_WIN32)
    WIN32_FIND_DATAW fd;
    HANDLE h = FindFirstFileW(Module::utf8ToWide(dir + "\\*").c_str(), &fd);
    if (h == INVALID_HANDLE_VALUE) return;
    do {
        std::string n = Module::wideToUtf8(fd.cFileName);
        if (n == "." || n == "..") continue;
        std::string full = dir + "\\" + n;
        if (Module::endsWithVst3(n)) out.push_back(full);
        else if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) walkVst3(full, depth + 1, out);
    } while (FindNextFileW(h, &fd));
    FindClose(h);
#else
    DIR* d = opendir(dir.c_str());
    if (!d) return;
    while (dirent* e = readdir(d)) {
        std::string n = e->d_name;
        if (n == "." || n == "..") continue;
        std::string full = dir + "/" + n;
        struct stat st;
        if (Module::endsWithVst3(n)) out.push_back(full);
        else if (stat(full.c_str(), &st) == 0 && S_ISDIR(st.st_mode)) walkVst3(full, depth + 1, out);
    }
    closedir(d);
#endif
}

inline std::vector<std::string> findVst3Modules(const std::string& root) {
    std::vector<std::string> out;
    if (Module::endsWithVst3(root)) out.push_back(root);
    else walkVst3(root, 0, out);
    std::sort(out.begin(), out.end());
    return out;
}

// ------------------------------------------------------------------ host-side COM objects
class HostAttributeList : public IAttributeList {
public:
    tresult PLUGIN_API queryInterface(const TUID iid, void** obj) override {
        if (!obj) return kInvalidArgument;
        if (FUnknownPrivate::iidEqual(iid, FUnknown::iid) || FUnknownPrivate::iidEqual(iid, IAttributeList::iid)) {
            addRef();
            *obj = static_cast<IAttributeList*>(this);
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
    tresult PLUGIN_API setInt(AttrID id, int64 v) override {
        if (!id) return kInvalidArgument;
        ints_[id] = v;
        return kResultOk;
    }
    tresult PLUGIN_API getInt(AttrID id, int64& v) override {
        if (!id) return kInvalidArgument;
        auto it = ints_.find(id);
        if (it == ints_.end()) return kResultFalse;
        v = it->second;
        return kResultOk;
    }
    tresult PLUGIN_API setFloat(AttrID id, double v) override {
        if (!id) return kInvalidArgument;
        floats_[id] = v;
        return kResultOk;
    }
    tresult PLUGIN_API getFloat(AttrID id, double& v) override {
        if (!id) return kInvalidArgument;
        auto it = floats_.find(id);
        if (it == floats_.end()) return kResultFalse;
        v = it->second;
        return kResultOk;
    }
    tresult PLUGIN_API setString(AttrID id, const TChar* s) override {
        if (!id || !s) return kInvalidArgument;
        std::vector<TChar> buf;
        for (size_t i = 0; i < 65536 && s[i] != 0; ++i) buf.push_back(s[i]);
        buf.push_back(0);
        strs_[id] = std::move(buf);
        return kResultOk;
    }
    tresult PLUGIN_API getString(AttrID id, TChar* s, uint32 sizeInBytes) override {
        if (!id || !s || sizeInBytes < sizeof(TChar)) return kInvalidArgument;
        auto it = strs_.find(id);
        if (it == strs_.end()) return kResultFalse;
        size_t maxChars = sizeInBytes / sizeof(TChar);
        size_t copyChars = std::min(maxChars - 1, it->second.size() - 1);
        std::memcpy(s, it->second.data(), copyChars * sizeof(TChar));
        s[copyChars] = 0;
        return kResultOk;
    }
    tresult PLUGIN_API setBinary(AttrID id, const void* data, uint32 sizeInBytes) override {
        if (!id || (!data && sizeInBytes > 0)) return kInvalidArgument;
        const auto* b = static_cast<const uint8_t*>(data);
        bins_[id] = std::vector<uint8_t>(b, b + sizeInBytes);
        return kResultOk;
    }
    tresult PLUGIN_API getBinary(AttrID id, const void*& data, uint32& sizeInBytes) override {
        if (!id) return kInvalidArgument;
        auto it = bins_.find(id);
        if (it == bins_.end()) return kResultFalse;
        data = it->second.empty() ? nullptr : it->second.data();
        sizeInBytes = static_cast<uint32>(it->second.size());
        return kResultOk;
    }

private:
    std::atomic<uint32> ref_{1};
    std::map<std::string, int64> ints_;
    std::map<std::string, double> floats_;
    std::map<std::string, std::vector<TChar>> strs_;
    std::map<std::string, std::vector<uint8_t>> bins_;
};

class HostMessage : public IMessage {
public:
    HostMessage() : attrs_(new HostAttributeList()) {}
    virtual ~HostMessage() {
        if (attrs_) attrs_->release();
    }
    tresult PLUGIN_API queryInterface(const TUID iid, void** obj) override {
        if (!obj) return kInvalidArgument;
        if (FUnknownPrivate::iidEqual(iid, FUnknown::iid) || FUnknownPrivate::iidEqual(iid, IMessage::iid)) {
            addRef();
            *obj = static_cast<IMessage*>(this);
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
    FIDString PLUGIN_API getMessageID() override { return id_.c_str(); }
    void PLUGIN_API setMessageID(FIDString id) override { id_ = id ? id : ""; }
    IAttributeList* PLUGIN_API getAttributes() override { return attrs_; }

private:
    std::atomic<uint32> ref_{1};
    std::string id_;
    HostAttributeList* attrs_ = nullptr;
};

class HostApp : public IHostApplication {
public:
    tresult PLUGIN_API queryInterface(const TUID iid, void** obj) override {
        if (FUnknownPrivate::iidEqual(iid, FUnknown::iid) || FUnknownPrivate::iidEqual(iid, IHostApplication::iid)) {
            *obj = static_cast<IHostApplication*>(this);
            return kResultOk;
        }
        *obj = nullptr;
        return kNoInterface;
    }
    uint32 PLUGIN_API addRef() override { return 2; }
    uint32 PLUGIN_API release() override { return 1; }
    tresult PLUGIN_API getName(String128 name) override {
        const char* n = "JMC SIGNAL HOST";
        int i = 0;
        for (; n[i]; ++i) name[i] = static_cast<TChar>(n[i]);
        name[i] = 0;
        return kResultOk;
    }
    tresult PLUGIN_API createInstance(TUID cid, TUID iid, void** obj) override {
        if (!obj) return kInvalidArgument;
        *obj = nullptr;
        if (FUnknownPrivate::iidEqual(cid, IMessage::iid) || FUnknownPrivate::iidEqual(iid, IMessage::iid)) {
            auto* m = new HostMessage();
            tresult r = m->queryInterface(iid, obj);
            m->release();
            return r;
        }
        if (FUnknownPrivate::iidEqual(cid, IAttributeList::iid) || FUnknownPrivate::iidEqual(iid, IAttributeList::iid)) {
            auto* a = new HostAttributeList();
            tresult r = a->queryInterface(iid, obj);
            a->release();
            return r;
        }
        return kNoInterface;
    }
};

class ComponentHandler : public IComponentHandler {
public:
    std::atomic<bool> restartRequested{false};
    std::atomic<int> editCount{0};
    bool printEdits = false;
    IEditController* ctrl = nullptr;
    std::function<void(ParamID, ParamValue)> onPerformEdit;

    tresult PLUGIN_API queryInterface(const TUID iid, void** obj) override {
        if (FUnknownPrivate::iidEqual(iid, FUnknown::iid) || FUnknownPrivate::iidEqual(iid, IComponentHandler::iid)) {
            *obj = static_cast<IComponentHandler*>(this);
            return kResultOk;
        }
        *obj = nullptr;
        return kNoInterface;
    }
    uint32 PLUGIN_API addRef() override { return 2; }
    uint32 PLUGIN_API release() override { return 1; }
    tresult PLUGIN_API beginEdit(ParamID id) override {
        if (printEdits) {
            std::printf("{\"event\":\"begin_edit\",\"id\":%u}\n", static_cast<unsigned>(id));
            std::fflush(stdout);
        }
        return kResultOk;
    }
    tresult PLUGIN_API performEdit(ParamID id, ParamValue v) override {
        ++editCount;
        if (onPerformEdit) onPerformEdit(id, v);
        if (printEdits) {
            double plain = ctrl ? ctrl->normalizedParamToPlain(id, v) : v;
            std::printf("{\"event\":\"param\",\"id\":%u,\"normalized\":%.9f,\"plain\":%.9f}\n",
                        static_cast<unsigned>(id), v, plain);
            std::fflush(stdout);
        }
        return kResultOk;
    }
    tresult PLUGIN_API endEdit(ParamID id) override {
        if (printEdits) {
            std::printf("{\"event\":\"end_edit\",\"id\":%u}\n", static_cast<unsigned>(id));
            std::fflush(stdout);
        }
        return kResultOk;
    }
    tresult PLUGIN_API restartComponent(int32 flags) override {
        restartRequested = true;
        if (printEdits) {
            std::printf("{\"event\":\"restart_component\",\"flags\":%d}\n", static_cast<int>(flags));
            std::fflush(stdout);
        }
        return kResultOk;
    }
};

class ParamQueue : public IParamValueQueue {
public:
    ParamID id = 0;
    ParamValue value = 0;
    tresult PLUGIN_API queryInterface(const TUID, void** obj) override { *obj = nullptr; return kNoInterface; }
    uint32 PLUGIN_API addRef() override { return 2; }
    uint32 PLUGIN_API release() override { return 1; }
    ParamID PLUGIN_API getParameterId() override { return id; }
    int32 PLUGIN_API getPointCount() override { return 1; }
    tresult PLUGIN_API getPoint(int32 i, int32& off, ParamValue& v) override {
        if (i != 0) return kResultFalse;
        off = 0;
        v = value;
        return kResultOk;
    }
    tresult PLUGIN_API addPoint(int32, ParamValue, int32&) override { return kResultFalse; }
};

class ParamChanges : public IParameterChanges {
public:
    std::vector<ParamQueue> queues;
    tresult PLUGIN_API queryInterface(const TUID, void** obj) override { *obj = nullptr; return kNoInterface; }
    uint32 PLUGIN_API addRef() override { return 2; }
    uint32 PLUGIN_API release() override { return 1; }
    int32 PLUGIN_API getParameterCount() override { return static_cast<int32>(queues.size()); }
    IParamValueQueue* PLUGIN_API getParameterData(int32 i) override {
        return (i >= 0 && i < static_cast<int32>(queues.size())) ? &queues[static_cast<size_t>(i)] : nullptr;
    }
    IParamValueQueue* PLUGIN_API addParameterData(const ParamID&, int32&) override { return nullptr; }
};

class EventListImpl : public IEventList {
public:
    std::vector<Event> events;
    tresult PLUGIN_API queryInterface(const TUID, void** obj) override { *obj = nullptr; return kNoInterface; }
    uint32 PLUGIN_API addRef() override { return 2; }
    uint32 PLUGIN_API release() override { return 1; }
    int32 PLUGIN_API getEventCount() override { return static_cast<int32>(events.size()); }
    tresult PLUGIN_API getEvent(int32 i, Event& e) override {
        if (i < 0 || i >= static_cast<int32>(events.size())) return kResultFalse;
        e = events[static_cast<size_t>(i)];
        return kResultOk;
    }
    tresult PLUGIN_API addEvent(Event&) override { return kResultFalse; }
};

struct ScheduledEvent {
    size_t frame = 0;  // offset within the block when passed to processBlock
    bool on = false;
    int pitch = 0;
    float velocity = 0.0f;
    uint32_t kind = 0; // 0 = noteOff, 1 = noteOn, 2 = midiCC/PitchBend/Aftertouch via IMidiMapping, 3 = polyPressure

    ScheduledEvent() = default;
    ScheduledEvent(size_t f, bool isOn, int p, float v, uint32_t k = 0xFFFFFFFFu)
        : frame(f), on(isOn), pitch(p), velocity(v), kind(k == 0xFFFFFFFFu ? (isOn ? 1u : 0u) : k) {}
};

// ------------------------------------------------------------------ hosted plugin
class Hosted {
public:
    Module mod;
    HostApp hostApp;
    ComponentHandler handler;
    IComponent* comp = nullptr;
    IAudioProcessor* proc = nullptr;
    IEditController* ctrl = nullptr;
    IConnectionPoint* cpA_ = nullptr;
    IConnectionPoint* cpB_ = nullptr;
    IMidiMapping* midiMap_ = nullptr;
    bool ctrlOwned = false;  // separate controller instance created by us
    std::string name_;
    bool instrument_ = false;
    double sr_ = 48000.0;
    int maxBlock_ = 512;

    struct ParamChangeLite { ParamID id; double norm; };
    std::mutex pendingMtx_;
    std::vector<ParamChangeLite> pending_;

    double sampleRate() const { return sr_; }
    bool isInstrument() const { return instrument_; }
    const std::string& name() const { return name_; }
    size_t latencySamples() const { return proc ? proc->getLatencySamples() : 0; }

    bool load(const std::string& path, int classIndex, double sr, int block, bool realtime, std::string& err) {
        sr_ = sr;
        maxBlock_ = std::max(16, block);
        if (!mod.open(path, err)) return false;
        auto classes = mod.audioClasses();
        if (classIndex < 0 || classIndex >= static_cast<int>(classes.size())) {
            err = "Clase de audio inexistente (index " + std::to_string(classIndex) + ")";
            return false;
        }
        const ClassInfoLite& ci = classes[static_cast<size_t>(classIndex)];
        name_ = ci.name;
        instrument_ = ci.subCategories.find("Instrument") != std::string::npos;
        if (mod.factory->createInstance(ci.cid, IComponent::iid, reinterpret_cast<void**>(&comp)) != kResultOk || !comp) {
            err = "No se pudo instanciar IComponent";
            return false;
        }
        if (comp->initialize(&hostApp) != kResultOk) {
            err = "IComponent::initialize fallo";
            return false;
        }
        if (comp->queryInterface(IAudioProcessor::iid, reinterpret_cast<void**>(&proc)) != kResultOk || !proc) {
            err = "El componente no implementa IAudioProcessor";
            return false;
        }
        // controller: single-component or separate class
        if (comp->queryInterface(IEditController::iid, reinterpret_cast<void**>(&ctrl)) != kResultOk) {
            ctrl = nullptr;
            TUID cc;
            if (comp->getControllerClassId(cc) == kResultOk) {
                if (mod.factory->createInstance(cc, IEditController::iid, reinterpret_cast<void**>(&ctrl)) == kResultOk && ctrl) {
                    ctrlOwned = true;
                    ctrl->initialize(&hostApp);
                    comp->queryInterface(IConnectionPoint::iid, reinterpret_cast<void**>(&cpA_));
                    ctrl->queryInterface(IConnectionPoint::iid, reinterpret_cast<void**>(&cpB_));
                    if (cpA_ && cpB_) {
                        cpA_->connect(cpB_);
                        cpB_->connect(cpA_);
                    }
                }
            }
        }
        if (ctrl) {
            handler.ctrl = ctrl;
            handler.onPerformEdit = [this](ParamID id, ParamValue norm) {
                if (this->ctrl) this->ctrl->setParamNormalized(id, norm);
                std::lock_guard<std::mutex> lk(this->pendingMtx_);
                this->pending_.push_back({id, norm});
            };
            ctrl->setComponentHandler(&handler);
            ctrl->queryInterface(IMidiMapping::iid, reinterpret_cast<void**>(&midiMap_));
            jmc::MemoryStream* ms = new jmc::MemoryStream();
            if (comp->getState(ms) == kResultOk) {
                ms->rewind();
                ctrl->setComponentState(ms);
            }
            ms->release();
        }

        // buses: activate all audio buses and the first event bus
        int32 nIn = comp->getBusCount(kAudio, kInput), nOut = comp->getBusCount(kAudio, kOutput);
        std::vector<SpeakerArrangement> ins(static_cast<size_t>(std::max(nIn, 0)), SpeakerArr::kStereo);
        std::vector<SpeakerArrangement> outs(static_cast<size_t>(std::max(nOut, 0)), SpeakerArr::kStereo);
        if (proc->setBusArrangements(ins.data(), nIn, outs.data(), nOut) != kResultTrue) {
            for (int32 i = 0; i < nIn; ++i) proc->getBusArrangement(kInput, i, ins[static_cast<size_t>(i)]);
            for (int32 i = 0; i < nOut; ++i) proc->getBusArrangement(kOutput, i, outs[static_cast<size_t>(i)]);
        }
        busIn_ = nIn;
        busOut_ = nOut;
        for (int32 i = 0; i < nIn; ++i) {
            comp->activateBus(kAudio, kInput, i, true);
            chIn_.push_back(SpeakerArr::getChannelCount(ins[static_cast<size_t>(i)]));
        }
        for (int32 i = 0; i < nOut; ++i) {
            comp->activateBus(kAudio, kOutput, i, true);
            chOut_.push_back(SpeakerArr::getChannelCount(outs[static_cast<size_t>(i)]));
        }
        if (comp->getBusCount(kEvent, kInput) > 0) comp->activateBus(kEvent, kInput, 0, true);

        if (proc->canProcessSampleSize(kSample32) != kResultTrue) {
            err = "El plugin no soporta procesamiento float32";
            return false;
        }
        ProcessSetup ps;
        ps.processMode = realtime ? kRealtime : kOffline;
        procMode_ = ps.processMode;
        ps.symbolicSampleSize = kSample32;
        ps.maxSamplesPerBlock = std::max(maxBlock_, 4096);
        ps.sampleRate = sr_;
        maxBlock_ = ps.maxSamplesPerBlock;
        if (proc->setupProcessing(ps) != kResultOk) {
            err = "setupProcessing fallo";
            return false;
        }
        if (comp->setActive(true) != kResultOk) {
            err = "setActive(true) fallo";
            return false;
        }
        proc->setProcessing(true);
        return true;
    }

    JsonValue describe() {
        JsonValue o = JsonValue::makeObject();
        o.set("name", JsonValue::makeString(name_));
        o.set("vendor", JsonValue::makeString(mod.vendor));
        o.set("instrument", JsonValue::makeBool(instrument_));
        o.set("latencySamples", JsonValue::makeInt(static_cast<int64_t>(latencySamples())));
        o.set("tailSamples", JsonValue::makeInt(static_cast<int64_t>(proc->getTailSamples())));
        o.set("audioInputs", JsonValue::makeInt(busIn_));
        o.set("audioOutputs", JsonValue::makeInt(busOut_));
        o.set("eventInputs", JsonValue::makeInt(comp->getBusCount(kEvent, kInput)));
        o.set("hasEditor", JsonValue::makeBool(hasEditor()));
        o.set("hasMidiMapping", JsonValue::makeBool(midiMap_ != nullptr));
        JsonValue ps = JsonValue::makeArray();
        if (ctrl) {
            int32 n = ctrl->getParameterCount();
            for (int32 i = 0; i < n; ++i) {
                ParameterInfo pi;
                if (ctrl->getParameterInfo(i, pi) != kResultOk) continue;
                JsonValue p = JsonValue::makeObject();
                p.set("id", JsonValue::makeInt(pi.id));
                p.set("title", JsonValue::makeString(jmc::utf16ToUtf8(pi.title)));
                p.set("units", JsonValue::makeString(jmc::utf16ToUtf8(pi.units)));
                p.set("stepCount", JsonValue::makeInt(pi.stepCount));
                p.set("defaultNormalized", JsonValue::makeNumber(pi.defaultNormalizedValue));
                p.set("normalized", JsonValue::makeNumber(ctrl->getParamNormalized(pi.id)));
                p.set("plain", JsonValue::makeNumber(ctrl->normalizedParamToPlain(pi.id, ctrl->getParamNormalized(pi.id))));
                p.set("automatable", JsonValue::makeBool((pi.flags & ParameterInfo::kCanAutomate) != 0));
                ps.push(std::move(p));
            }
        }
        o.set("parameters", std::move(ps));
        return o;
    }

    bool hasEditor() {
        if (!ctrl) return false;
        IPlugView* v = ctrl->createView(ViewType::kEditor);
        if (!v) return false;
        v->release();
        return true;
    }

    void setParamPlain(ParamID id, double plain) {
        if (!ctrl) return;
        double n = ctrl->plainParamToNormalized(id, plain);
        ctrl->setParamNormalized(id, n);
        std::lock_guard<std::mutex> lk(pendingMtx_);
        pending_.push_back({id, n});
    }

    void setParamNormalizedLive(ParamID id, double norm) {
        norm = std::max(0.0, std::min(1.0, norm));
        if (ctrl) ctrl->setParamNormalized(id, norm);
        std::lock_guard<std::mutex> lk(pendingMtx_);
        pending_.push_back({id, norm});
    }

    std::vector<uint8_t> getState() {
        jmc::MemoryStream* c = new jmc::MemoryStream();
        comp->getState(c);
        std::vector<uint8_t> cb = c->bytes();
        c->release();
        std::vector<uint8_t> kb;
        if (ctrl && ctrlOwned) {
            jmc::MemoryStream* k = new jmc::MemoryStream();
            if (ctrl->getState(k) == kResultOk) kb = k->bytes();
            k->release();
        }
        return jmc::packDualVstState(cb, kb);
    }

    bool setState(const std::vector<uint8_t>& raw, std::string& err) {
        std::vector<uint8_t> cb, kb;
        jmc::unpackDualVstState(raw, cb, kb);
        jmc::MemoryStream* c = new jmc::MemoryStream(cb);
        tresult r = comp->setState(c);
        if (r != kResultOk && r != kNotImplemented) {
            c->release();
            err = "IComponent::setState rechazo el estado";
            return false;
        }
        if (ctrl) {
            c->rewind();
            ctrl->setComponentState(c);
        }
        c->release();
        if (ctrl && ctrlOwned && !kb.empty()) {
            jmc::MemoryStream* k = new jmc::MemoryStream(kb);
            ctrl->setState(k);
            k->release();
        }
        return true;
    }

    // Process any number of frames, slicing to the negotiated max block. inL/inR are ignored by pure instruments.
    bool processBlock(const float* inL, const float* inR, float* outL, float* outR, int n, const std::vector<ScheduledEvent>& evs,
                      size_t absPos, std::string& err) {
        int done = 0;
        while (done < n) {
            int cnt = std::min(maxBlock_, n - done);
            std::vector<ScheduledEvent> local;
            for (const ScheduledEvent& e : evs)
                if (static_cast<int>(e.frame) >= done && static_cast<int>(e.frame) < done + cnt) {
                    ScheduledEvent x = e;
                    x.frame -= static_cast<size_t>(done);
                    local.push_back(x);
                }
            if (!processSlice(inL + done, inR + done, outL + done, outR + done, cnt, local, absPos + static_cast<size_t>(done), err)) return false;
            done += cnt;
        }
        return true;
    }

    ~Hosted() {
        if (proc) proc->setProcessing(false);
        if (comp) comp->setActive(false);
        if (midiMap_) { midiMap_->release(); midiMap_ = nullptr; }
        if (cpA_ && cpB_) {
            cpA_->disconnect(cpB_);
            cpB_->disconnect(cpA_);
        }
        if (cpA_) { cpA_->release(); cpA_ = nullptr; }
        if (cpB_) { cpB_->release(); cpB_ = nullptr; }
        if (ctrl) ctrl->setComponentHandler(nullptr);
        if (ctrl && ctrlOwned) { ctrl->terminate(); ctrl->release(); }
        else if (ctrl) ctrl->release();
        if (proc) proc->release();
        if (comp) { comp->terminate(); comp->release(); }
        mod.close();
    }

private:
    int32 procMode_ = kOffline;
    int32 busIn_ = 0, busOut_ = 0;
    std::vector<int32> chIn_, chOut_;

    bool processSlice(const float* inL, const float* inR, float* outL, float* outR, int n, const std::vector<ScheduledEvent>& evs,
                      size_t absPos, std::string& err) {
        std::vector<float> ibufL(inL, inL + n), ibufR(inR, inR + n);
        std::vector<AudioBusBuffers> inBus(static_cast<size_t>(busIn_)), outBus(static_cast<size_t>(busOut_));
        std::vector<std::vector<float*>> inPtrs(inBus.size()), outPtrs(outBus.size());
        for (size_t b = 0; b < inBus.size(); ++b) {
            int ch = std::max(1, chIn_[b]);
            inPtrs[b].assign(static_cast<size_t>(ch), nullptr);
            for (int c = 0; c < ch; ++c) inPtrs[b][static_cast<size_t>(c)] = (b == 0 && c == 1) ? ibufR.data() : ibufL.data();
            inBus[b].numChannels = ch;
            inBus[b].silenceFlags = 0;
            inBus[b].channelBuffers32 = inPtrs[b].data();
        }
        std::vector<float> oL(static_cast<size_t>(n), 0.0f), oR(static_cast<size_t>(n), 0.0f), sink(static_cast<size_t>(n), 0.0f);
        for (size_t b = 0; b < outBus.size(); ++b) {
            int ch = std::max(1, chOut_[b]);
            outPtrs[b].assign(static_cast<size_t>(ch), nullptr);
            for (int c = 0; c < ch; ++c) outPtrs[b][static_cast<size_t>(c)] = (b == 0) ? (c == 0 ? oL.data() : (c == 1 ? oR.data() : sink.data())) : sink.data();
            outBus[b].numChannels = ch;
            outBus[b].silenceFlags = 0;
            outBus[b].channelBuffers32 = outPtrs[b].data();
        }

        ParamChanges pc;
        {
            std::lock_guard<std::mutex> lk(pendingMtx_);
            for (const auto& p : pending_) {
                ParamQueue q;
                q.id = p.id;
                q.value = p.norm;
                pc.queues.push_back(q);
            }
            pending_.clear();
        }

        EventListImpl el;
        for (const ScheduledEvent& e : evs) {
            if (e.kind == 2) {
                // MIDI Controller / PitchBend / Aftertouch mapped via IMidiMapping -> IParameterChanges
                if (midiMap_) {
                    auto ctrlNum = static_cast<CtrlNumber>(e.pitch & 0xFFFF);
                    auto ch = static_cast<int16>((e.pitch >> 16) & 0x0F);
                    ParamID pid = 0;
                    if (midiMap_->getMidiControllerAssignment(0, ch, ctrlNum, pid) == kResultOk) {
                        double normVal = std::max(0.0, std::min(1.0, static_cast<double>(e.velocity)));
                        if (ctrl) ctrl->setParamNormalized(pid, normVal);
                        ParamQueue q;
                        q.id = pid;
                        q.value = normVal;
                        pc.queues.push_back(q);
                    }
                }
                continue;
            }
            Event ev;
            std::memset(&ev, 0, sizeof(ev));
            ev.busIndex = 0;
            ev.sampleOffset = static_cast<int32>(e.frame);
            ev.flags = Event::kIsLive;
            int16 ch = static_cast<int16>((e.pitch >> 8) & 0x0F);
            int16 notePitch = static_cast<int16>(e.pitch & 0xFF);
            if (e.kind == 3) {
                ev.type = Event::kPolyPressureEvent;
                ev.polyPressure.channel = ch;
                ev.polyPressure.pitch = notePitch;
                ev.polyPressure.pressure = e.velocity;
                ev.polyPressure.noteId = notePitch;
            } else if (e.kind == 1 || e.on) {
                ev.type = Event::kNoteOnEvent;
                ev.noteOn.channel = ch;
                ev.noteOn.pitch = notePitch;
                ev.noteOn.velocity = e.velocity;
                ev.noteOn.length = 0;
                ev.noteOn.noteId = notePitch;
            } else {
                ev.type = Event::kNoteOffEvent;
                ev.noteOff.channel = ch;
                ev.noteOff.pitch = notePitch;
                ev.noteOff.velocity = 0.0f;
                ev.noteOff.noteId = notePitch;
            }
            el.events.push_back(ev);
        }

        ProcessContext ctx;
        std::memset(&ctx, 0, sizeof(ctx));
        ctx.state = ProcessContext::kPlaying | ProcessContext::kTempoValid | ProcessContext::kTimeSigValid;
        ctx.sampleRate = sr_;
        ctx.projectTimeSamples = static_cast<TSamples>(absPos);
        ctx.tempo = 120.0;
        ctx.timeSigNumerator = 4;
        ctx.timeSigDenominator = 4;

        ProcessData data;
        std::memset(&data, 0, sizeof(data));
        data.processMode = procMode_;
        data.symbolicSampleSize = kSample32;
        data.numSamples = n;
        data.numInputs = busIn_;
        data.numOutputs = busOut_;
        data.inputs = inBus.empty() ? nullptr : inBus.data();
        data.outputs = outBus.empty() ? nullptr : outBus.data();
        data.inputParameterChanges = &pc;
        data.inputEvents = &el;
        data.processContext = &ctx;

        tresult r = proc->process(data);
        if (r != kResultOk && r != kResultTrue) {
            err = "IAudioProcessor::process devolvio error " + std::to_string(r);
            return false;
        }
        std::memcpy(outL, oL.data(), static_cast<size_t>(n) * 4);
        std::memcpy(outR, oR.data(), static_cast<size_t>(n) * 4);
        return true;
    }
};

}  // namespace jmchost
