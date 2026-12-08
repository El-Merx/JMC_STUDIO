#pragma once
// JMC SIGNAL HOST core: module loading, hosted plugin lifecycle and block processing.
#include "pluginterfaces/base/ipluginbase.h"
#include "pluginterfaces/base/ibstream.h"
#include "pluginterfaces/gui/iplugview.h"
#include "pluginterfaces/gui/iplugviewcontentscalesupport.h"
#include "pluginterfaces/vst/ivstaudioprocessor.h"
#include "pluginterfaces/vst/ivstcomponent.h"
#include "pluginterfaces/vst/ivsteditcontroller.h"
#include "pluginterfaces/vst/ivstevents.h"
#include "pluginterfaces/vst/ivsthostapplication.h"
#include "pluginterfaces/vst/ivstmessage.h"
#include "pluginterfaces/vst/ivstmidicontrollers.h"
#include "pluginterfaces/vst/ivstparameterchanges.h"
#include "pluginterfaces/vst/ivstpluginterfacesupport.h"
#include "pluginterfaces/vst/ivstprocesscontext.h"
#include "pluginterfaces/vst/ivstunits.h"
#include "pluginterfaces/vst/vstspeaker.h"

#include "../common/json_min.h"
#include "../common/memory_stream.h"
#include "../common/wav_io.h"

#include <algorithm>
#include <atomic>
#include <chrono>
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

class HostApp : public IHostApplication, public IPlugInterfaceSupport {
public:
    tresult PLUGIN_API queryInterface(const TUID iid, void** obj) override {
        if (!obj) return kInvalidArgument;
        if (FUnknownPrivate::iidEqual(iid, FUnknown::iid) || FUnknownPrivate::iidEqual(iid, IHostApplication::iid)) {
            *obj = static_cast<IHostApplication*>(this);
            return kResultOk;
        }
        if (FUnknownPrivate::iidEqual(iid, IPlugInterfaceSupport::iid)) {
            *obj = static_cast<IPlugInterfaceSupport*>(this);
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
    tresult PLUGIN_API isPlugInterfaceSupported(const TUID _iid) override {
        if (FUnknownPrivate::iidEqual(_iid, IComponent::iid) ||
            FUnknownPrivate::iidEqual(_iid, IAudioProcessor::iid) ||
            FUnknownPrivate::iidEqual(_iid, IEditController::iid) ||
            FUnknownPrivate::iidEqual(_iid, IConnectionPoint::iid) ||
            FUnknownPrivate::iidEqual(_iid, IMidiMapping::iid) ||
            FUnknownPrivate::iidEqual(_iid, IUnitInfo::iid) ||
            FUnknownPrivate::iidEqual(_iid, IPlugView::iid) ||
            FUnknownPrivate::iidEqual(_iid, IPlugViewContentScaleSupport::iid) ||
            FUnknownPrivate::iidEqual(_iid, IMessage::iid) ||
            FUnknownPrivate::iidEqual(_iid, IAttributeList::iid) ||
            FUnknownPrivate::iidEqual(_iid, IHostApplication::iid) ||
            FUnknownPrivate::iidEqual(_iid, IPlugInterfaceSupport::iid)) {
            return kResultTrue;
        }
        return kResultFalse;
    }
};

class ComponentHandler : public IComponentHandler {
public:
    std::atomic<bool> restartRequested{false};
    std::atomic<int> editCount{0};
    bool printEdits = false;
    IEditController* ctrl = nullptr;
    std::function<void(ParamID, ParamValue)> onPerformEdit;
    std::atomic<int32> restartFlags{0};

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
        restartFlags.fetch_or(flags, std::memory_order_acq_rel);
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
    std::vector<std::pair<int32, ParamValue>> points;

    tresult PLUGIN_API queryInterface(const TUID, void** obj) override { *obj = nullptr; return kNoInterface; }
    uint32 PLUGIN_API addRef() override { return 2; }
    uint32 PLUGIN_API release() override { return 1; }
    ParamID PLUGIN_API getParameterId() override { return id; }
    int32 PLUGIN_API getPointCount() override { return static_cast<int32>(points.size()); }
    tresult PLUGIN_API getPoint(int32 i, int32& off, ParamValue& v) override {
        if (i < 0 || i >= static_cast<int32>(points.size())) return kResultFalse;
        off = points[static_cast<size_t>(i)].first;
        v = points[static_cast<size_t>(i)].second;
        return kResultOk;
    }
    tresult PLUGIN_API addPoint(int32 sampleOffset, ParamValue v, int32& index) override {
        // Keep points ordered by sampleOffset; overwrite if exact offset already present
        for (size_t i = 0; i < points.size(); ++i) {
            if (points[i].first == sampleOffset) {
                points[i].second = v;
                index = static_cast<int32>(i);
                return kResultOk;
            }
            if (points[i].first > sampleOffset) {
                points.insert(points.begin() + static_cast<std::ptrdiff_t>(i), {sampleOffset, v});
                index = static_cast<int32>(i);
                return kResultOk;
            }
        }
        points.push_back({sampleOffset, v});
        index = static_cast<int32>(points.size() - 1);
        return kResultOk;
    }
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
    IParamValueQueue* PLUGIN_API addParameterData(const ParamID& id, int32& index) override {
        for (size_t i = 0; i < queues.size(); ++i) {
            if (queues[i].id == id) {
                index = static_cast<int32>(i);
                return &queues[i];
            }
        }
        ParamQueue q;
        q.id = id;
        queues.push_back(std::move(q));
        index = static_cast<int32>(queues.size() - 1);
        return &queues.back();
    }
    void addPoint(ParamID id, int32 sampleOffset, ParamValue value) {
        int32 qIdx = 0;
        IParamValueQueue* q = addParameterData(id, qIdx);
        if (q) {
            int32 pIdx = 0;
            q->addPoint(sampleOffset, value, pIdx);
        }
    }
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

struct TransportContextState {
    bool playing = true;
    double tempo = 120.0;
    int32 timeSigNum = 4;
    int32 timeSigDen = 4;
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
    int maxBlock() const { return maxBlock_; }
    bool isInstrument() const { return instrument_; }
    const std::string& name() const { return name_; }
    size_t latencySamples() const { return proc ? proc->getLatencySamples() : 0; }
    void setTransportContext(const TransportContextState& st) {
        transportCtx_.playing = st.playing;
        transportCtx_.tempo = (st.tempo >= 20.0 && st.tempo <= 400.0) ? st.tempo : 120.0;
        transportCtx_.timeSigNum = (st.timeSigNum >= 1 && st.timeSigNum <= 32) ? st.timeSigNum : 4;
        transportCtx_.timeSigDen = (st.timeSigDen == 1 || st.timeSigDen == 2 || st.timeSigDen == 4 || st.timeSigDen == 8 || st.timeSigDen == 16) ? st.timeSigDen : 4;
    }

    static std::string tresultName(tresult r) {
        if (r == kResultOk) return "kResultOk(0)";
        if (r == kResultFalse) return "kResultFalse(1)";
        if (r == kNotImplemented) return "kNotImplemented";
        if (r == kInvalidArgument) return "kInvalidArgument";
        return "tresult(" + std::to_string(r) + ")";
    }

    bool load(const std::string& path, int classIndex, double sr, int block, bool realtime, std::string& err,
              const std::vector<uint8_t>* initialState = nullptr) {
        sr_ = sr;
        maxBlock_ = std::max(16, block);
        if (!mod.open(path, err)) return false;
        auto classes = mod.audioClasses();
        if (classIndex < 0 || classIndex >= static_cast<int>(classes.size())) {
            err = "stage=createInstance: Clase de audio inexistente (index " + std::to_string(classIndex) + ")";
            return false;
        }
        const ClassInfoLite& ci = classes[static_cast<size_t>(classIndex)];
        name_ = ci.name;
        instrument_ = ci.subCategories.find("Instrument") != std::string::npos;
        tresult r = mod.factory->createInstance(ci.cid, IComponent::iid, reinterpret_cast<void**>(&comp));
        if (r != kResultOk || !comp) {
            err = "stage=createInstance: No se pudo instanciar IComponent (" + tresultName(r) + ")";
            return false;
        }
        r = comp->initialize(static_cast<IHostApplication*>(&hostApp));
        if (r != kResultOk) {
            err = "stage=initialize: IComponent::initialize fallo (" + tresultName(r) + ")";
            return false;
        }
        r = comp->queryInterface(IAudioProcessor::iid, reinterpret_cast<void**>(&proc));
        if (r != kResultOk || !proc) {
            err = "stage=queryProcessor: El componente no implementa IAudioProcessor (" + tresultName(r) + ")";
            return false;
        }
        // controller: single-component or separate class
        if (comp->queryInterface(IEditController::iid, reinterpret_cast<void**>(&ctrl)) != kResultOk) {
            ctrl = nullptr;
            TUID cc;
            if (comp->getControllerClassId(cc) == kResultOk) {
                if (mod.factory->createInstance(cc, IEditController::iid, reinterpret_cast<void**>(&ctrl)) == kResultOk && ctrl) {
                    ctrlOwned = true;
                    ctrl->initialize(static_cast<IHostApplication*>(&hostApp));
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

        if (!negotiateBuses(err)) return false;

        if (proc->canProcessSampleSize(kSample32) != kResultTrue) {
            err = "stage=canProcessSampleSize: El plugin no soporta procesamiento float32";
            return false;
        }
        ProcessSetup ps;
        ps.processMode = realtime ? kRealtime : kOffline;
        procMode_ = ps.processMode;
        ps.symbolicSampleSize = kSample32;
        ps.maxSamplesPerBlock = std::max(maxBlock_, 4096);
        ps.sampleRate = sr_;
        maxBlock_ = ps.maxSamplesPerBlock;
        r = proc->setupProcessing(ps);
        if (r != kResultOk) {
            err = "stage=setupProcessing: fallo (" + tresultName(r) + ")";
            return false;
        }

        // Steinberg VST3 SDK lifecycle: apply initial persisted state BEFORE setActive(true)
        if (initialState && !initialState->empty()) {
            if (!applyStateRaw(*initialState, err)) return false;
            if (handler.restartFlags.load(std::memory_order_acquire) & (kIoChanged | kReloadComponent)) {
                handler.restartFlags.store(0, std::memory_order_release);
                handler.restartRequested = false;
                if (!negotiateBuses(err)) return false;
            }
        }

        r = comp->setActive(true);
        if (r != kResultOk) {
            err = "stage=setActive: fallo (" + tresultName(r) + ")";
            return false;
        }
        active_ = true;
        r = proc->setProcessing(true);
        if (r != kResultOk && r != kNotImplemented) {
            err = "stage=setProcessing: fallo (" + tresultName(r) + ")";
            return false;
        }
        processing_ = true;

        // Preallocate independent, non-aliased per-bus/per-channel scratch buffers ONCE (zero heap allocs in processSlice)
        allocateProcessBuffers();
        return true;
    }

    bool negotiateBuses(std::string& err) {
        int32 nIn = std::max<int32>(0, comp->getBusCount(kAudio, kInput));
        int32 nOut = std::max<int32>(0, comp->getBusCount(kAudio, kOutput));
        std::vector<SpeakerArrangement> ins(static_cast<size_t>(nIn), SpeakerArr::kStereo);
        std::vector<SpeakerArrangement> outs(static_cast<size_t>(nOut), SpeakerArr::kStereo);
        std::vector<BusInfo> inInfos(static_cast<size_t>(nIn));
        std::vector<BusInfo> outInfos(static_cast<size_t>(nOut));

        for (int32 i = 0; i < nIn; ++i) {
            std::memset(&inInfos[static_cast<size_t>(i)], 0, sizeof(BusInfo));
            comp->getBusInfo(kAudio, kInput, i, inInfos[static_cast<size_t>(i)]);
            SpeakerArrangement cur = 0;
            if (proc->getBusArrangement(kInput, i, cur) == kResultOk && cur != 0) {
                ins[static_cast<size_t>(i)] = cur;
            } else {
                ins[static_cast<size_t>(i)] = (inInfos[static_cast<size_t>(i)].channelCount == 1) ? SpeakerArr::kMono : SpeakerArr::kStereo;
            }
        }
        for (int32 i = 0; i < nOut; ++i) {
            std::memset(&outInfos[static_cast<size_t>(i)], 0, sizeof(BusInfo));
            comp->getBusInfo(kAudio, kOutput, i, outInfos[static_cast<size_t>(i)]);
            SpeakerArrangement cur = 0;
            if (proc->getBusArrangement(kOutput, i, cur) == kResultOk && cur != 0) {
                outs[static_cast<size_t>(i)] = cur;
            } else {
                outs[static_cast<size_t>(i)] = (outInfos[static_cast<size_t>(i)].channelCount == 1) ? SpeakerArr::kMono : SpeakerArr::kStereo;
            }
        }

        if (proc->setBusArrangements(ins.empty() ? nullptr : ins.data(), nIn, outs.empty() ? nullptr : outs.data(), nOut) != kResultTrue) {
            for (int32 i = 0; i < nIn; ++i) {
                SpeakerArrangement cur = ins[static_cast<size_t>(i)];
                if (proc->getBusArrangement(kInput, i, cur) == kResultOk && cur != 0) ins[static_cast<size_t>(i)] = cur;
            }
            for (int32 i = 0; i < nOut; ++i) {
                SpeakerArrangement cur = outs[static_cast<size_t>(i)];
                if (proc->getBusArrangement(kOutput, i, cur) == kResultOk && cur != 0) outs[static_cast<size_t>(i)] = cur;
            }
        }

        busIn_ = nIn;
        busOut_ = nOut;
        chIn_.clear();
        chOut_.clear();
        activeIn_.clear();
        activeOut_.clear();

        for (int32 i = 0; i < nIn; ++i) {
            const BusInfo& bi = inInfos[static_cast<size_t>(i)];
            bool shouldActivate = (i == 0 && !instrument_) || bi.busType == kMain || ((bi.flags & BusInfo::kDefaultActive) != 0);
            tresult ar = comp->activateBus(kAudio, kInput, i, shouldActivate);
            bool isActive = shouldActivate;
            if (shouldActivate && ar != kResultOk && ar != kNotImplemented) {
                if (i == 0 && !instrument_) {
                    err = "stage=activateBus(audioIn," + std::to_string(i) + "): fallo (" + tresultName(ar) + ")";
                    return false;
                }
                isActive = false;
            }
            activeIn_.push_back(isActive);
            int32 cnt = SpeakerArr::getChannelCount(ins[static_cast<size_t>(i)]);
            if (cnt <= 0) cnt = std::max<int32>(1, bi.channelCount);
            chIn_.push_back(cnt);
        }
        for (int32 i = 0; i < nOut; ++i) {
            const BusInfo& bi = outInfos[static_cast<size_t>(i)];
            bool shouldActivate = (i == 0) || bi.busType == kMain || ((bi.flags & BusInfo::kDefaultActive) != 0) || (i < 32 && (outputBusMask_ & (1u << i)) != 0);
            tresult ar = comp->activateBus(kAudio, kOutput, i, shouldActivate);
            bool isActive = shouldActivate;
            if (shouldActivate && ar != kResultOk && ar != kNotImplemented) {
                if (i == 0) {
                    err = "stage=activateBus(audioOut," + std::to_string(i) + "): fallo (" + tresultName(ar) + ")";
                    return false;
                }
                isActive = false;
            }
            activeOut_.push_back(isActive);
            int32 cnt = SpeakerArr::getChannelCount(outs[static_cast<size_t>(i)]);
            if (cnt <= 0) cnt = std::max<int32>(1, bi.channelCount);
            chOut_.push_back(cnt);
        }
        int32 nEvIn = std::max<int32>(0, comp->getBusCount(kEvent, kInput));
        for (int32 i = 0; i < nEvIn; ++i) {
            tresult er = comp->activateBus(kEvent, kInput, i, true);
            if (i == 0 && er != kResultOk && er != kNotImplemented) {
                err = "stage=activateBus(eventIn,0): fallo (" + tresultName(er) + ")";
                return false;
            }
        }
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
        JsonValue inChArr = JsonValue::makeArray();
        for (int32 c : chIn_) inChArr.push(JsonValue::makeInt(c));
        JsonValue outChArr = JsonValue::makeArray();
        for (int32 c : chOut_) outChArr.push(JsonValue::makeInt(c));
        o.set("audioInputChannels", std::move(inChArr));
        o.set("audioOutputChannels", std::move(outChArr));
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

    bool applyStateRaw(const std::vector<uint8_t>& raw, std::string& err) {
        std::vector<uint8_t> cb, kb;
        jmc::unpackDualVstState(raw, cb, kb);
        jmc::MemoryStream* c = new jmc::MemoryStream(cb);
        tresult r = comp->setState(c);
        if (r != kResultOk && r != kNotImplemented) {
            c->release();
            err = "stage=setState: IComponent::setState rechazo el estado (" + tresultName(r) + ")";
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

    // Safe VST3 state restoration: suspend processing/active -> setState -> handle IO/latency restart -> resume
    bool setState(const std::vector<uint8_t>& raw, std::string& err) {
        const bool wasProcessing = processing_;
        const bool wasActive = active_;
        if (wasProcessing && proc) {
            proc->setProcessing(false);
            processing_ = false;
        }
        if (wasActive && comp) {
            comp->setActive(false);
            active_ = false;
        }

        const bool ok = applyStateRaw(raw, err);

        const int32 rflags = handler.restartFlags.exchange(0, std::memory_order_acq_rel);
        handler.restartRequested = false;
        if (ok && (rflags & (kIoChanged | kReloadComponent))) {
            std::string busErr;
            if (negotiateBuses(busErr)) {
                allocateProcessBuffers();
            }
        }

        if (wasActive && comp) {
            comp->setActive(true);
            active_ = true;
        }
        if (wasProcessing && proc) {
            proc->setProcessing(true);
            processing_ = true;
        }
        return ok;
    }

    // Handle deferred IComponentHandler::restartComponent(flags) safely between audio blocks
    bool handlePendingRestart(std::string& err) {
        if (!handler.restartRequested.exchange(false, std::memory_order_acq_rel)) return true;
        const int32 flags = handler.restartFlags.exchange(0, std::memory_order_acq_rel);
        if (flags == 0) return true;
        const bool needsSuspend = (flags & (kIoChanged | kLatencyChanged | kReloadComponent)) != 0;
        if (needsSuspend) {
            if (processing_ && proc) {
                proc->setProcessing(false);
                processing_ = false;
            }
            if (active_ && comp) {
                comp->setActive(false);
                active_ = false;
            }
            if (flags & (kIoChanged | kReloadComponent)) {
                if (!negotiateBuses(err)) return false;
                allocateProcessBuffers();
            }
            if (comp) {
                tresult r = comp->setActive(true);
                if (r != kResultOk) {
                    err = "stage=restartComponent(setActive): fallo (" + tresultName(r) + ")";
                    return false;
                }
                active_ = true;
            }
            if (proc) {
                proc->setProcessing(true);
                processing_ = true;
            }
        }
        ++restartHandledCount_;
        return true;
    }

    // Process any number of frames, slicing to the negotiated max block. inL/inR are ignored by pure instruments.
    bool processBlock(const float* inL, const float* inR, float* outL, float* outR, int n, const std::vector<ScheduledEvent>& evs,
                      size_t absPos, std::string& err) {
        if (handler.restartRequested.load(std::memory_order_acquire)) {
            if (!handlePendingRestart(err)) return false;
        }
        int done = 0;
        while (done < n) {
            int cnt = std::min(maxBlock_, n - done);
            sliceEvents_.clear();
            for (const ScheduledEvent& e : evs) {
                if (static_cast<int>(e.frame) >= done && static_cast<int>(e.frame) < done + cnt) {
                    ScheduledEvent x = e;
                    x.frame -= static_cast<size_t>(done);
                    sliceEvents_.push_back(x);
                }
            }
            if (!processSlice(inL + done, inR + done, outL + done, outR + done, cnt, sliceEvents_, absPos + static_cast<size_t>(done), err)) return false;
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
    uint32_t outputBusMask_ = 1u; // U01: Main bus 0 by default; aux buses enabled explicitly to avoid double-summing
    bool active_ = false;
    bool processing_ = false;
    uint64_t restartHandledCount_ = 0;
    uint64_t eventsProcessedCount_ = 0;
    uint32_t lastNonZeroBusMask_ = 0;
    std::vector<float> lastBusPeaks_;
    std::vector<int32> chIn_, chOut_;
    std::vector<bool> activeIn_, activeOut_;
    TransportContextState transportCtx_;

public:
    int32 outputBusCount() const { return busOut_; }
    void setOutputBusMask(uint32_t mask) { outputBusMask_ = mask ? mask : 1u; }
    uint64_t restartHandledCount() const { return restartHandledCount_; }
    uint64_t eventsProcessedCount() const { return eventsProcessedCount_; }
    uint32_t lastNonZeroBusMask() const { return lastNonZeroBusMask_; }
    const std::vector<float>& lastBusPeaks() const { return lastBusPeaks_; }

private:
    // Preallocated non-aliased per-bus/per-channel scratch storage (S05/S06)
    std::vector<std::vector<std::vector<float>>> inScratch_;
    std::vector<std::vector<std::vector<float>>> outScratch_;
    std::vector<std::vector<float*>> inPtrs_;
    std::vector<std::vector<float*>> outPtrs_;
    std::vector<AudioBusBuffers> inBusBuffers_;
    std::vector<AudioBusBuffers> outBusBuffers_;
    std::vector<ScheduledEvent> sliceEvents_;
    ParamChanges reusedParamChanges_;
    EventListImpl reusedEventList_;

    void allocateProcessBuffers() {
        const size_t cap = static_cast<size_t>(std::max(maxBlock_, 16));
        inScratch_.assign(static_cast<size_t>(busIn_), {});
        inPtrs_.assign(static_cast<size_t>(busIn_), {});
        inBusBuffers_.assign(static_cast<size_t>(busIn_), AudioBusBuffers{});
        for (size_t b = 0; b < static_cast<size_t>(busIn_); ++b) {
            const size_t ch = static_cast<size_t>(std::max<int32>(1, chIn_[b]));
            inScratch_[b].assign(ch, std::vector<float>(cap, 0.0f));
            inPtrs_[b].assign(ch, nullptr);
            for (size_t c = 0; c < ch; ++c) inPtrs_[b][c] = inScratch_[b][c].data();
            inBusBuffers_[b].numChannels = static_cast<int32>(ch);
            inBusBuffers_[b].silenceFlags = 0;
            inBusBuffers_[b].channelBuffers32 = inPtrs_[b].data();
        }

        outScratch_.assign(static_cast<size_t>(busOut_), {});
        outPtrs_.assign(static_cast<size_t>(busOut_), {});
        outBusBuffers_.assign(static_cast<size_t>(busOut_), AudioBusBuffers{});
        lastBusPeaks_.assign(static_cast<size_t>(busOut_), 0.0f);
        for (size_t b = 0; b < static_cast<size_t>(busOut_); ++b) {
            const size_t ch = static_cast<size_t>(std::max<int32>(1, chOut_[b]));
            outScratch_[b].assign(ch, std::vector<float>(cap, 0.0f));
            outPtrs_[b].assign(ch, nullptr);
            for (size_t c = 0; c < ch; ++c) outPtrs_[b][c] = outScratch_[b][c].data();
            outBusBuffers_[b].numChannels = static_cast<int32>(ch);
            outBusBuffers_[b].silenceFlags = 0;
            outBusBuffers_[b].channelBuffers32 = outPtrs_[b].data();
        }
        sliceEvents_.reserve(256);
        reusedParamChanges_.queues.reserve(64);
        reusedEventList_.events.reserve(256);
    }

    bool processSlice(const float* inL, const float* inR, float* outL, float* outR, int n, const std::vector<ScheduledEvent>& evs,
                      size_t absPos, std::string& err) {
        const size_t nf = static_cast<size_t>(n);

        // Fill preallocated non-aliased input buffers
        for (size_t b = 0; b < inBusBuffers_.size(); ++b) {
            const size_t ch = inScratch_[b].size();
            if (b == 0 && activeIn_[b]) {
                if (ch == 1) {
                    float* dst = inScratch_[b][0].data();
                    for (size_t i = 0; i < nf; ++i) dst[i] = 0.5f * (inL[i] + inR[i]);
                } else {
                    std::memcpy(inScratch_[b][0].data(), inL, nf * sizeof(float));
                    std::memcpy(inScratch_[b][1].data(), inR, nf * sizeof(float));
                    for (size_t c = 2; c < ch; ++c) std::memset(inScratch_[b][c].data(), 0, nf * sizeof(float));
                }
                inBusBuffers_[b].silenceFlags = 0;
            } else {
                for (size_t c = 0; c < ch; ++c) std::memset(inScratch_[b][c].data(), 0, nf * sizeof(float));
                inBusBuffers_[b].silenceFlags = (ch < 64) ? ((uint64(1) << ch) - 1) : uint64(-1);
            }
        }

        // Clear preallocated non-aliased output buffers
        for (size_t b = 0; b < outBusBuffers_.size(); ++b) {
            for (size_t c = 0; c < outScratch_[b].size(); ++c) {
                std::memset(outScratch_[b][c].data(), 0, nf * sizeof(float));
            }
            outBusBuffers_[b].silenceFlags = 0;
        }

        reusedParamChanges_.queues.clear();
        {
            std::lock_guard<std::mutex> lk(pendingMtx_);
            for (const auto& p : pending_) {
                reusedParamChanges_.addPoint(p.id, 0, p.norm);
            }
            pending_.clear();
        }

        reusedEventList_.events.clear();
        for (const ScheduledEvent& e : evs) {
            ++eventsProcessedCount_;
            if (e.kind == 2) {
                // Multi-point sample-accurate MIDI CC/PitchBend/Aftertouch via IMidiMapping -> IParameterChanges
                if (midiMap_) {
                    auto ctrlNum = static_cast<CtrlNumber>(e.pitch & 0xFFFF);
                    auto ch = static_cast<int16>((e.pitch >> 16) & 0x0F);
                    ParamID pid = 0;
                    if (midiMap_->getMidiControllerAssignment(0, ch, ctrlNum, pid) == kResultOk) {
                        double normVal = std::max(0.0, std::min(1.0, static_cast<double>(e.velocity)));
                        int32 sampleOff = std::max<int32>(0, std::min<int32>(n > 0 ? n - 1 : 0, static_cast<int32>(e.frame)));
                        reusedParamChanges_.addPoint(pid, sampleOff, normVal);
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
            int32 noteId = (static_cast<int32>(ch) << 8) | static_cast<int32>(notePitch);
            if (e.kind == 3) {
                ev.type = Event::kPolyPressureEvent;
                ev.polyPressure.channel = ch;
                ev.polyPressure.pitch = notePitch;
                ev.polyPressure.pressure = e.velocity;
                ev.polyPressure.noteId = noteId;
            } else if ((e.kind == 1 || e.on) && e.velocity > 0.0f) {
                ev.type = Event::kNoteOnEvent;
                ev.noteOn.channel = ch;
                ev.noteOn.pitch = notePitch;
                ev.noteOn.velocity = e.velocity;
                ev.noteOn.length = 0;
                ev.noteOn.noteId = noteId;
            } else {
                ev.type = Event::kNoteOffEvent;
                ev.noteOff.channel = ch;
                ev.noteOff.pitch = notePitch;
                ev.noteOff.velocity = 0.0f;
                ev.noteOff.noteId = noteId;
            }
            reusedEventList_.events.push_back(ev);
        }

        // Complete ProcessContext (musical time + bar position + systemTime + continousTimeSamples)
        ProcessContext ctx;
        std::memset(&ctx, 0, sizeof(ctx));
        ctx.state = ProcessContext::kTempoValid | ProcessContext::kTimeSigValid |
                    ProcessContext::kProjectTimeMusicValid | ProcessContext::kBarPositionValid |
                    ProcessContext::kSystemTimeValid | ProcessContext::kContTimeValid;
        if (transportCtx_.playing) ctx.state |= ProcessContext::kPlaying;
        ctx.sampleRate = sr_;
        ctx.projectTimeSamples = static_cast<TSamples>(absPos);
        ctx.continousTimeSamples = static_cast<TSamples>(absPos);
        ctx.systemTime = static_cast<int64>(std::chrono::duration_cast<std::chrono::nanoseconds>(
            std::chrono::steady_clock::now().time_since_epoch()).count());
        ctx.tempo = transportCtx_.tempo;
        ctx.timeSigNumerator = transportCtx_.timeSigNum;
        ctx.timeSigDenominator = transportCtx_.timeSigDen;
        const double quartersPerSec = transportCtx_.tempo / 60.0;
        const double projectQ = (sr_ > 0.0) ? (static_cast<double>(absPos) / sr_) * quartersPerSec : 0.0;
        const double quartersPerBar = static_cast<double>(transportCtx_.timeSigNum) * (4.0 / static_cast<double>(std::max<int32>(1, transportCtx_.timeSigDen)));
        ctx.projectTimeMusic = projectQ;
        ctx.barPositionMusic = (quartersPerBar > 0.0) ? std::floor(projectQ / quartersPerBar) * quartersPerBar : 0.0;

        ProcessData data;
        std::memset(&data, 0, sizeof(data));
        data.processMode = procMode_;
        data.symbolicSampleSize = kSample32;
        data.numSamples = n;
        data.numInputs = busIn_;
        data.numOutputs = busOut_;
        data.inputs = inBusBuffers_.empty() ? nullptr : inBusBuffers_.data();
        data.outputs = outBusBuffers_.empty() ? nullptr : outBusBuffers_.data();
        data.inputParameterChanges = &reusedParamChanges_;
        data.inputEvents = &reusedEventList_;
        data.processContext = &ctx;

        tresult r = proc->process(data);
        if (r != kResultOk && r != kResultTrue) {
            err = "stage=process: IAudioProcessor::process devolvio error " + tresultName(r);
            return false;
        }

        // Measure per-bus output peaks; copy/sum explicitly enabled active output buses
        std::memset(outL, 0, nf * sizeof(float));
        std::memset(outR, 0, nf * sizeof(float));
        uint32_t nonZeroBusMask = 0;
        if (lastBusPeaks_.size() < outScratch_.size()) lastBusPeaks_.assign(outScratch_.size(), 0.0f);
        for (size_t b = 0; b < outScratch_.size() && b < 32; ++b) {
            float bpk = 0.0f;
            if (b < activeOut_.size() && activeOut_[b] && !outScratch_[b].empty()) {
                const float* srcL = outScratch_[b][0].data();
                const float* srcR = outScratch_[b].size() >= 2 ? outScratch_[b][1].data() : srcL;
                for (size_t i = 0; i < nf; ++i) {
                    float a = std::max(std::fabs(srcL[i]), std::fabs(srcR[i]));
                    if (a > bpk) bpk = a;
                }
                if (bpk > 1e-7f) nonZeroBusMask |= (1u << b);
            }
            lastBusPeaks_[b] = bpk;
        }
        lastNonZeroBusMask_ = nonZeroBusMask;

        uint32_t mask = outputBusMask_ ? outputBusMask_ : 1u;
        if (mask == 1u && (nonZeroBusMask & 1u) == 0u && nonZeroBusMask != 0u) {
            mask = nonZeroBusMask;
        }
        bool copiedFirst = false;
        for (size_t b = 0; b < outScratch_.size() && b < 32; ++b) {
            if ((mask & (1u << b)) == 0) continue;
            if (b >= activeOut_.size() || !activeOut_[b] || outScratch_[b].empty()) continue;
            const float* srcL = outScratch_[b][0].data();
            const float* srcR = outScratch_[b].size() >= 2 ? outScratch_[b][1].data() : srcL;
            if (!copiedFirst) {
                std::memcpy(outL, srcL, nf * sizeof(float));
                std::memcpy(outR, srcR, nf * sizeof(float));
                copiedFirst = true;
            } else {
                for (size_t i = 0; i < nf; ++i) {
                    outL[i] += srcL[i];
                    outR[i] += srcR[i];
                }
            }
        }
        return true;
    }
};

}  // namespace jmchost
