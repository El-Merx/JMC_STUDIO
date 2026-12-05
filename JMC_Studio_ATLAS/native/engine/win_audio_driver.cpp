#include "win_audio_driver.h"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <mutex>
#include <thread>

#if defined(_WIN32)
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <audioclient.h>
#include <avrt.h>
#include <mmdeviceapi.h>
#include <mmsystem.h>
#endif

namespace jmc::engine {

#if defined(_WIN32)

static const PROPERTYKEY kPkeyFriendlyName = {{0xa45c254e, 0xdf1c, 0x4efd, {0x80, 0x20, 0x67, 0xd1, 0x46, 0xa8, 0x50, 0xe0}}, 14};
static const GUID kSubFormatPcm = {0x00000001, 0x0000, 0x0010, {0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71}};
static const GUID kSubFormatFloat = {0x00000003, 0x0000, 0x0010, {0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71}};

static std::string wideToUtf8(const wchar_t* w) {
    if (!w) return "";
    int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, nullptr, 0, nullptr, nullptr);
    std::string s(static_cast<size_t>(n > 0 ? n - 1 : 0), '\0');
    if (n > 1) WideCharToMultiByte(CP_UTF8, 0, w, -1, &s[0], n, nullptr, nullptr);
    return s;
}

static std::wstring utf8ToWide(const std::string& s) {
    if (s.empty()) return {};
    int n = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), -1, nullptr, 0);
    std::wstring w(static_cast<size_t>(n > 0 ? n - 1 : 0), L'\0');
    if (n > 1) MultiByteToWideChar(CP_UTF8, 0, s.c_str(), -1, &w[0], n);
    return w;
}

template <class T>
static void safeRel(T*& p) {
    if (p) {
        p->Release();
        p = nullptr;
    }
}

static std::string getEndpointName(IMMDevice* dev) {
    if (!dev) return "";
    IPropertyStore* ps = nullptr;
    std::string out;
    if (SUCCEEDED(dev->OpenPropertyStore(STGM_READ, &ps))) {
        PROPVARIANT v;
        PropVariantInit(&v);
        if (SUCCEEDED(ps->GetValue(kPkeyFriendlyName, &v)) && v.vt == VT_LPWSTR) {
            out = wideToUtf8(v.pwszVal);
        }
        PropVariantClear(&v);
        ps->Release();
    }
    return out;
}

// ==================== ASIO COM INTERFACE (x64) ====================

namespace asio_abi {
using Bool = int32_t;
using Error = int32_t;
constexpr Error kOK = 0;
struct ChannelInfo { int32_t channel; Bool isInput; Bool isActive; int32_t channelGroup; int32_t type; char name[32]; };
struct BufferInfo { Bool isInput; int32_t channelNum; void* buffers[2]; };
struct Callbacks {
    void (*bufferSwitch)(int32_t index, Bool directProcess);
    void (*sampleRateDidChange)(double rate);
    int32_t (*asioMessage)(int32_t selector, int32_t value, void* message, double* opt);
    void* (*bufferSwitchTimeInfo)(void* params, int32_t index, Bool directProcess);
};
enum { kSelectorSupported = 1, kEngineVersion = 2, kResetRequest = 3, kBufferSizeChange = 4, kResyncRequest = 5, kLatenciesChanged = 6, kSupportsTimeInfo = 7 };
enum { kInt16LSB = 16, kInt24LSB = 17, kInt32LSB = 18, kFloat32LSB = 19, kFloat64LSB = 20 };

struct IASIO : public IUnknown {
    virtual Bool init(void* sysHandle) = 0;
    virtual void getDriverName(char* name) = 0;
    virtual int32_t getDriverVersion() = 0;
    virtual void getErrorMessage(char* string) = 0;
    virtual Error start() = 0;
    virtual Error stop() = 0;
    virtual Error getChannels(int32_t* numIn, int32_t* numOut) = 0;
    virtual Error getLatencies(int32_t* in, int32_t* out) = 0;
    virtual Error getBufferSize(int32_t* minSize, int32_t* maxSize, int32_t* preferred, int32_t* granularity) = 0;
    virtual Error canSampleRate(double rate) = 0;
    virtual Error getSampleRate(double* rate) = 0;
    virtual Error setSampleRate(double rate) = 0;
    virtual Error getClockSources(void* clocks, int32_t* num) = 0;
    virtual Error setClockSource(int32_t ref) = 0;
    virtual Error getSamplePosition(void* sPos, void* tStamp) = 0;
    virtual Error getChannelInfo(ChannelInfo* info) = 0;
    virtual Error createBuffers(BufferInfo* infos, int32_t numChannels, int32_t bufferSize, Callbacks* cbs) = 0;
    virtual Error disposeBuffers() = 0;
    virtual Error controlPanel() = 0;
    virtual Error future(int32_t selector, void* opt) = 0;
    virtual Error outputReady() = 0;
};
} // namespace asio_abi

struct AsioRegEntry {
    std::string name;
    std::string clsid;
};

static std::vector<AsioRegEntry> listAsioRegistryDrivers() {
    std::vector<AsioRegEntry> out;
    HKEY root = nullptr;
    if (RegOpenKeyExW(HKEY_LOCAL_MACHINE, L"SOFTWARE\\ASIO", 0, KEY_READ | KEY_WOW64_64KEY, &root) != ERROR_SUCCESS) return out;
    wchar_t name[256];
    for (DWORD i = 0;; ++i) {
        DWORD len = 256;
        if (RegEnumKeyExW(root, i, name, &len, nullptr, nullptr, nullptr, nullptr) != ERROR_SUCCESS) break;
        HKEY sub = nullptr;
        if (RegOpenKeyExW(root, name, 0, KEY_READ | KEY_WOW64_64KEY, &sub) != ERROR_SUCCESS) continue;
        wchar_t clsid[128];
        DWORD sz = sizeof(clsid), type = 0;
        if (RegQueryValueExW(sub, L"CLSID", nullptr, &type, reinterpret_cast<LPBYTE>(clsid), &sz) == ERROR_SUCCESS && type == REG_SZ) {
            out.push_back({wideToUtf8(name), wideToUtf8(clsid)});
        }
        RegCloseKey(sub);
    }
    RegCloseKey(root);
    return out;
}

static inline void readAsioToPlanar(const void* src, int32_t type, size_t frames, float* dst, std::atomic<uint64_t>& xruns) noexcept {
    switch (type) {
        case asio_abi::kInt16LSB: {
            const auto* p = static_cast<const int16_t*>(src);
            for (size_t i = 0; i < frames; ++i) dst[i] = static_cast<float>(p[i]) / 32768.0f;
            break;
        }
        case asio_abi::kInt24LSB: {
            const auto* p = static_cast<const uint8_t*>(src);
            for (size_t i = 0; i < frames; ++i) {
                int32_t v = (static_cast<int32_t>(p[i * 3]) << 8) |
                            (static_cast<int32_t>(p[i * 3 + 1]) << 16) |
                            (static_cast<int32_t>(p[i * 3 + 2]) << 24);
                dst[i] = static_cast<float>(v) / 2147483648.0f;
            }
            break;
        }
        case asio_abi::kInt32LSB: {
            const auto* p = static_cast<const int32_t*>(src);
            for (size_t i = 0; i < frames; ++i) dst[i] = static_cast<float>(p[i]) / 2147483648.0f;
            break;
        }
        case asio_abi::kFloat32LSB:
            std::memcpy(dst, src, frames * sizeof(float));
            break;
        case asio_abi::kFloat64LSB: {
            const auto* p = static_cast<const double*>(src);
            for (size_t i = 0; i < frames; ++i) dst[i] = static_cast<float>(p[i]);
            break;
        }
        default:
            std::memset(dst, 0, frames * sizeof(float));
            xruns.fetch_add(1, std::memory_order_relaxed);
            break;
    }
}

static inline void writePlanarToAsio(void* dst, int32_t type, size_t frames, const float* src) noexcept {
    switch (type) {
        case asio_abi::kInt16LSB: {
            auto* p = static_cast<int16_t*>(dst);
            for (size_t i = 0; i < frames; ++i) {
                float v = std::max(-1.0f, std::min(1.0f, src[i]));
                p[i] = static_cast<int16_t>(std::lrint(v * 32767.0f));
            }
            break;
        }
        case asio_abi::kInt24LSB: {
            auto* p = static_cast<uint8_t*>(dst);
            for (size_t i = 0; i < frames; ++i) {
                float v = std::max(-1.0f, std::min(1.0f, src[i]));
                int32_t iv = static_cast<int32_t>(std::lrint(v * 8388607.0f));
                p[i * 3]     = static_cast<uint8_t>(iv & 0xFF);
                p[i * 3 + 1] = static_cast<uint8_t>((iv >> 8) & 0xFF);
                p[i * 3 + 2] = static_cast<uint8_t>((iv >> 16) & 0xFF);
            }
            break;
        }
        case asio_abi::kInt32LSB: {
            auto* p = static_cast<int32_t*>(dst);
            for (size_t i = 0; i < frames; ++i) {
                float v = std::max(-1.0f, std::min(1.0f, src[i]));
                p[i] = static_cast<int32_t>(std::llrint(static_cast<double>(v) * 2147483647.0));
            }
            break;
        }
        case asio_abi::kFloat32LSB:
            std::memcpy(dst, src, frames * sizeof(float));
            break;
        case asio_abi::kFloat64LSB: {
            auto* p = static_cast<double*>(dst);
            for (size_t i = 0; i < frames; ++i) p[i] = static_cast<double>(src[i]);
            break;
        }
        default:
            break;
    }
}

// Single-session ASIO guard (never allow two concurrent ASIO instances)
static std::mutex g_asioOwnershipMtx;
class AsioPhysicalDriver;
static AsioPhysicalDriver* g_activeAsio = nullptr;

class AsioPhysicalDriver final : public IPhysicalAudioDriver {
public:
    ~AsioPhysicalDriver() override {
        stop();
        closeInternal();
    }

    bool open(const PhysicalDriverConfig& cfg, PhysicalDriverInfo& outInfo, std::string& errOut) override {
        std::lock_guard<std::mutex> lk(g_asioOwnershipMtx);
        if (g_activeAsio && g_activeAsio != this) {
            errOut = "Ya existe una sesion ASIO abierta. Cierra la sesion actual antes de abrir otra.";
            return false;
        }
        closeInternal();
        cfg_ = cfg;
        comInit_ = SUCCEEDED(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED));

        const auto drivers = listAsioRegistryDrivers();
        if (drivers.empty()) {
            errOut = "No hay drivers ASIO x64 registrados en HKLM\\SOFTWARE\\ASIO.";
            return false;
        }

        std::string clsid, name;
        if (cfg.inputDeviceId.empty()) {
            clsid = drivers[0].clsid;
            name = drivers[0].name;
        } else {
            for (const auto& d : drivers) {
                if (d.clsid == cfg.inputDeviceId || d.name == cfg.inputDeviceId) {
                    clsid = d.clsid;
                    name = d.name;
                    break;
                }
            }
            if (clsid.empty()) {
                errOut = "Driver ASIO solicitado no encontrado: " + cfg.inputDeviceId;
                return false;
            }
        }

        CLSID id{};
        if (FAILED(CLSIDFromString(utf8ToWide(clsid).c_str(), &id)) ||
            FAILED(CoCreateInstance(id, nullptr, CLSCTX_INPROC_SERVER, id, reinterpret_cast<void**>(&drv_))) || !drv_) {
            errOut = "No se pudo instanciar COM ASIO para " + name;
            return false;
        }
        if (!drv_->init(GetDesktopWindow())) {
            char m[128] = {};
            drv_->getErrorMessage(m);
            errOut = "ASIO init fallo para " + name + ": " + (m[0] ? m : "dispositivo desconectado u ocupado");
            closeInternal();
            return false;
        }

        int32_t rawIn = 0, rawOut = 0;
        if (drv_->getChannels(&rawIn, &rawOut) != asio_abi::kOK || rawOut <= 0) {
            errOut = "ASIO getChannels invalido para " + name;
            closeInternal();
            return false;
        }

        std::string disc;
        if (cfg.sampleRate > 0.0) {
            if (drv_->canSampleRate(cfg.sampleRate) == asio_abi::kOK) drv_->setSampleRate(cfg.sampleRate);
            else disc += "Sample rate " + std::to_string(static_cast<int>(cfg.sampleRate)) + " Hz no soportado. ";
        }
        double sr = 48000.0;
        drv_->getSampleRate(&sr);
        if (sr <= 0.0) sr = 48000.0;

        int32_t mn = 64, mx = 2048, pref = 256, gran = 0;
        drv_->getBufferSize(&mn, &mx, &pref, &gran);
        bufSize_ = pref > 0 ? pref : 256;
        if (cfg.bufferSize > 0 && cfg.bufferSize >= mn && cfg.bufferSize <= mx) {
            if (gran == -1 && (cfg.bufferSize & (cfg.bufferSize - 1)) == 0) bufSize_ = cfg.bufferSize;
            else if (gran == 0 && (cfg.bufferSize == mn || cfg.bufferSize == mx || cfg.bufferSize == pref)) bufSize_ = cfg.bufferSize;
            else if (gran > 0 && ((cfg.bufferSize - mn) % gran) == 0) bufSize_ = cfg.bufferSize;
        }
        if (cfg.bufferSize > 0 && bufSize_ != cfg.bufferSize) {
            disc += "Buffer efectivo ASIO=" + std::to_string(bufSize_) + " smp (solicitado " + std::to_string(cfg.bufferSize) + "). ";
        }

        nIn_ = std::min<int32_t>(std::max<int32_t>(0, rawIn), 32);
        nOut_ = std::min<int32_t>(std::max<int32_t>(0, rawOut), 16);
        infos_.assign(static_cast<size_t>(nIn_ + nOut_), asio_abi::BufferInfo{});
        inTypes_.assign(static_cast<size_t>(nIn_), asio_abi::kInt32LSB);
        outTypes_.assign(static_cast<size_t>(nOut_), asio_abi::kInt32LSB);

        info_ = {};
        info_.backend = "asio";
        info_.driverName = name;
        info_.outputDriverName = name;
        info_.isPhysical = true;
        info_.effectiveSampleRate = sr;
        info_.effectiveBufferSize = bufSize_;
        info_.minBufferSize = mn;
        info_.maxBufferSize = mx;
        info_.inputChannels = nIn_;
        info_.outputChannels = nOut_;
        info_.discrepancyReason = disc;

        for (int32_t i = 0; i < nIn_; ++i) {
            infos_[static_cast<size_t>(i)].isInput = 1;
            infos_[static_cast<size_t>(i)].channelNum = i;
            asio_abi::ChannelInfo ci{};
            ci.channel = i;
            ci.isInput = 1;
            drv_->getChannelInfo(&ci);
            inTypes_[static_cast<size_t>(i)] = ci.type;
            info_.inputChannelNames.push_back(ci.name[0] ? std::string(ci.name) : ("ASIO In " + std::to_string(i + 1)));
        }
        for (int32_t o = 0; o < nOut_; ++o) {
            infos_[static_cast<size_t>(nIn_ + o)].isInput = 0;
            infos_[static_cast<size_t>(nIn_ + o)].channelNum = o;
            asio_abi::ChannelInfo ci{};
            ci.channel = o;
            ci.isInput = 0;
            drv_->getChannelInfo(&ci);
            outTypes_[static_cast<size_t>(o)] = ci.type;
            info_.outputChannelNames.push_back(ci.name[0] ? std::string(ci.name) : ("ASIO Out " + std::to_string(o + 1)));
        }

        // Preallocate planar RT channel buffers ONCE (zero heap alloc in bufferSwitch!)
        inPlanar_.assign(static_cast<size_t>(std::max<int32_t>(1, nIn_)), std::vector<float>(static_cast<size_t>(bufSize_), 0.0f));
        outPlanar_.assign(static_cast<size_t>(std::max<int32_t>(2, nOut_)), std::vector<float>(static_cast<size_t>(bufSize_), 0.0f));
        inPtrs_.resize(static_cast<size_t>(nIn_));
        for (int32_t i = 0; i < nIn_; ++i) inPtrs_[static_cast<size_t>(i)] = inPlanar_[static_cast<size_t>(i)].data();
        outPtrs_.resize(static_cast<size_t>(nOut_));
        for (int32_t o = 0; o < nOut_; ++o) outPtrs_[static_cast<size_t>(o)] = outPlanar_[static_cast<size_t>(o)].data();

        cbs_.bufferSwitch = &AsioPhysicalDriver::onBufferSwitch;
        cbs_.sampleRateDidChange = [](double) {};
        cbs_.asioMessage = &AsioPhysicalDriver::onMessage;
        cbs_.bufferSwitchTimeInfo = [](void*, int32_t idx, asio_abi::Bool direct) -> void* {
            AsioPhysicalDriver::onBufferSwitch(idx, direct);
            return nullptr;
        };

        g_activeAsio = this;
        clockEpoch_.fetch_add(1, std::memory_order_release);
        if (drv_->createBuffers(infos_.data(), nIn_ + nOut_, bufSize_, &cbs_) != asio_abi::kOK) {
            char m[128] = {};
            drv_->getErrorMessage(m);
            errOut = std::string("ASIO createBuffers fallo: ") + (m[0] ? m : "error");
            closeInternal();
            return false;
        }
        int32_t li = 0, lo = 0;
        drv_->getLatencies(&li, &lo);
        info_.inputLatencySamples = std::max<int32_t>(0, li);
        info_.outputLatencySamples = std::max<int32_t>(0, lo);
        outInfo = info_;
        return true;
    }

    bool start(PhysicalAudioCallback cb, std::string& errOut) override {
        if (!drv_) {
            errOut = "Driver ASIO no abierto.";
            return false;
        }
        cb_ = std::move(cb);
        disconnected_.store(false, std::memory_order_release);
        running_.store(true, std::memory_order_release);
        if (drv_->start() != asio_abi::kOK) {
            running_.store(false, std::memory_order_release);
            char m[128] = {};
            drv_->getErrorMessage(m);
            errOut = std::string("ASIO start fallo: ") + (m[0] ? m : "error");
            return false;
        }
        return true;
    }

    void stop() override {
        if (running_.exchange(false) && drv_) {
            drv_->stop();
        }
    }

    bool isRunning() const noexcept override { return running_.load(std::memory_order_acquire); }
    bool isDisconnected() const noexcept override { return disconnected_.load(std::memory_order_acquire); }
    uint64_t deviceXruns() const noexcept override { return xruns_.load(std::memory_order_relaxed); }
    uint64_t clockEpoch() const noexcept override { return clockEpoch_.load(std::memory_order_acquire); }
    const PhysicalDriverInfo& info() const noexcept override { return info_; }

private:
    void closeInternal() {
        if (drv_) {
            drv_->disposeBuffers();
            drv_->Release();
            drv_ = nullptr;
        }
        if (g_activeAsio == this) g_activeAsio = nullptr;
        if (comInit_) {
            CoUninitialize();
            comInit_ = false;
        }
    }

    static void onBufferSwitch(int32_t index, asio_abi::Bool) {
        // RAII MMCSS Pro Audio Critical priority for ASIO callback thread (reverts cleanly on thread exit)
        struct ThreadMmcssGuard {
            HANDLE hTask = nullptr;
            ThreadMmcssGuard() noexcept {
                DWORD taskIndex = 0;
                hTask = AvSetMmThreadCharacteristicsW(L"Pro Audio", &taskIndex);
                if (hTask) AvSetMmThreadPriority(hTask, AVRT_PRIORITY_CRITICAL);
            }
            ~ThreadMmcssGuard() noexcept {
                if (hTask) AvRevertMmThreadCharacteristics(hTask);
            }
        };
        thread_local ThreadMmcssGuard mmcssGuard;
        (void)mmcssGuard;

        AsioPhysicalDriver* self = g_activeAsio;
        if (!self || !self->running_.load(std::memory_order_acquire)) return;
        const size_t frames = static_cast<size_t>(self->bufSize_);
        const int bufIdx = index ? 1 : 0;

        for (int32_t c = 0; c < self->nIn_; ++c) {
            readAsioToPlanar(self->infos_[static_cast<size_t>(c)].buffers[bufIdx],
                             self->inTypes_[static_cast<size_t>(c)],
                             frames,
                             self->inPlanar_[static_cast<size_t>(c)].data(),
                             self->xruns_);
        }

        // Route engine stereo master to configured physical output pair (outPairL, outPairR)
        const int32_t pL = (self->cfg_.outPairL >= 0 && self->cfg_.outPairL < self->nOut_) ? self->cfg_.outPairL : 0;
        const int32_t pR = (self->cfg_.outPairR >= 0 && self->cfg_.outPairR < self->nOut_) ? self->cfg_.outPairR : std::min(1, self->nOut_ - 1);
        std::memset(self->outPlanar_[static_cast<size_t>(pL)].data(), 0, frames * sizeof(float));
        if (pR != pL) std::memset(self->outPlanar_[static_cast<size_t>(pR)].data(), 0, frames * sizeof(float));
        float* stereoOut[2] = {self->outPlanar_[static_cast<size_t>(pL)].data(), self->outPlanar_[static_cast<size_t>(pR)].data()};

        if (self->cb_) {
            self->cb_(self->inPtrs_.data(), self->nIn_, stereoOut, 2, self->bufSize_, self->clockEpoch_.load(std::memory_order_relaxed));
        }

        auto sampleByteWidth = [](int32_t type) -> size_t {
            switch (type) {
                case asio_abi::kInt16LSB: return 2;
                case asio_abi::kInt24LSB: return 3;
                case asio_abi::kInt32LSB:
                case asio_abi::kFloat32LSB: return 4;
                case asio_abi::kFloat64LSB: return 8;
                default: return 0;
            }
        };

        for (int32_t o = 0; o < self->nOut_; ++o) {
            void* dstBuf = self->infos_[static_cast<size_t>(self->nIn_ + o)].buffers[bufIdx];
            if (!dstBuf) continue;
            if (o == pL || o == pR) {
                writePlanarToAsio(dstBuf,
                                  self->outTypes_[static_cast<size_t>(o)],
                                  frames,
                                  self->outPlanar_[static_cast<size_t>(o)].data());
            } else {
                const size_t w = sampleByteWidth(self->outTypes_[static_cast<size_t>(o)]);
                if (w > 0) std::memset(dstBuf, 0, frames * w);
            }
        }
        if (self->drv_) self->drv_->outputReady();
    }

    static int32_t onMessage(int32_t selector, int32_t value, void*, double*) {
        switch (selector) {
            case asio_abi::kSelectorSupported:
                return (value == asio_abi::kEngineVersion || value == asio_abi::kResetRequest ||
                        value == asio_abi::kResyncRequest || value == asio_abi::kBufferSizeChange ||
                        value == asio_abi::kLatenciesChanged || value == asio_abi::kSupportsTimeInfo) ? 1 : 0;
            case asio_abi::kEngineVersion: return 2;
            case asio_abi::kSupportsTimeInfo: return 1;
            case asio_abi::kResetRequest:
            case asio_abi::kResyncRequest:
                if (g_activeAsio) {
                    g_activeAsio->xruns_.fetch_add(1, std::memory_order_relaxed);
                    g_activeAsio->clockEpoch_.fetch_add(1, std::memory_order_release);
                    if (selector == asio_abi::kResetRequest) g_activeAsio->disconnected_.store(true, std::memory_order_release);
                }
                return 1;
            case asio_abi::kBufferSizeChange:
            case asio_abi::kLatenciesChanged:
                if (g_activeAsio) g_activeAsio->clockEpoch_.fetch_add(1, std::memory_order_release);
                return 1;
            default:
                return 0;
        }
    }

    PhysicalDriverConfig cfg_;
    PhysicalDriverInfo info_;
    asio_abi::IASIO* drv_ = nullptr;
    std::vector<asio_abi::BufferInfo> infos_;
    std::vector<int32_t> inTypes_, outTypes_;
    std::vector<std::vector<float>> inPlanar_, outPlanar_;
    std::vector<const float*> inPtrs_;
    std::vector<float*> outPtrs_;
    asio_abi::Callbacks cbs_{};
    PhysicalAudioCallback cb_;
    int32_t nIn_ = 0, nOut_ = 0, bufSize_ = 0;
    bool comInit_ = false;
    std::atomic<bool> running_{false};
    std::atomic<bool> disconnected_{false};
    std::atomic<uint64_t> xruns_{0};
    std::atomic<uint64_t> clockEpoch_{0};
};

// ==================== WASAPI EXCLUSIVE / SHARED FULL-DUPLEX ====================

struct WasapiFmt {
    uint32_t ch = 2, bits = 32, sampleRate = 48000;
    bool isFloat = true;
};

static WasapiFmt parseFmt(const WAVEFORMATEX* fmt) {
    WasapiFmt f;
    if (!fmt) return f;
    f.ch = fmt->nChannels;
    f.bits = fmt->wBitsPerSample;
    f.sampleRate = fmt->nSamplesPerSec;
    f.isFloat = (fmt->wFormatTag == WAVE_FORMAT_IEEE_FLOAT);
    if (fmt->wFormatTag == WAVE_FORMAT_EXTENSIBLE) {
        const auto* ex = reinterpret_cast<const WAVEFORMATEXTENSIBLE*>(fmt);
        f.isFloat = (IsEqualGUID(ex->SubFormat, kSubFormatFloat) != 0);
    }
    return f;
}

class WasapiPhysicalDriver final : public IPhysicalAudioDriver {
public:
    explicit WasapiPhysicalDriver(bool exclusive) : exclusive_(exclusive) {}
    ~WasapiPhysicalDriver() override { stop(); cleanup(); }

    bool open(const PhysicalDriverConfig& cfg, PhysicalDriverInfo& outInfo, std::string& errOut) override {
        cleanup();
        cfg_ = cfg;
        comInit_ = SUCCEEDED(CoInitializeEx(nullptr, COINIT_MULTITHREADED));
        IMMDeviceEnumerator* en = nullptr;
        if (FAILED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, __uuidof(IMMDeviceEnumerator), reinterpret_cast<void**>(&en)))) {
            errOut = "MMDeviceEnumerator fallo.";
            return false;
        }
        HRESULT hrIn = cfg.inputDeviceId.empty() ? en->GetDefaultAudioEndpoint(eCapture, eConsole, &inDev_)
                                                 : en->GetDevice(utf8ToWide(cfg.inputDeviceId).c_str(), &inDev_);
        HRESULT hrOut = cfg.outputDeviceId.empty() ? en->GetDefaultAudioEndpoint(eRender, eConsole, &outDev_)
                                                   : en->GetDevice(utf8ToWide(cfg.outputDeviceId).c_str(), &outDev_);
        en->Release();
        if (FAILED(hrIn) || !inDev_) { errOut = "Dispositivo WASAPI entrada no encontrado."; cleanup(); return false; }
        if (FAILED(hrOut) || !outDev_) { errOut = "Dispositivo WASAPI salida no encontrado."; cleanup(); return false; }

        if (!initEndpoint(inDev_, true, inClient_, inFmt_, inBufFrames_, inEvent_, errOut)) { cleanup(); return false; }
        if (!initEndpoint(outDev_, false, outClient_, outFmt_, outBufFrames_, outEvent_, errOut)) { cleanup(); return false; }
        if (FAILED(inClient_->GetService(__uuidof(IAudioCaptureClient), reinterpret_cast<void**>(&capture_)))) {
            errOut = "IAudioCaptureClient fallo."; cleanup(); return false;
        }
        if (FAILED(outClient_->GetService(__uuidof(IAudioRenderClient), reinterpret_cast<void**>(&render_)))) {
            errOut = "IAudioRenderClient fallo."; cleanup(); return false;
        }

        info_ = {};
        info_.backend = exclusive_ ? "wasapi-exclusive" : "wasapi-shared";
        info_.driverName = getEndpointName(inDev_);
        info_.outputDriverName = getEndpointName(outDev_);
        info_.isPhysical = true;
        info_.effectiveSampleRate = static_cast<double>(outFmt_.sampleRate);
        info_.effectiveBufferSize = static_cast<int32_t>(outBufFrames_);
        info_.minBufferSize = static_cast<int32_t>(std::min(inBufFrames_, outBufFrames_));
        info_.maxBufferSize = static_cast<int32_t>(std::max(inBufFrames_, outBufFrames_));
        info_.inputChannels = static_cast<int32_t>(inFmt_.ch);
        info_.outputChannels = static_cast<int32_t>(outFmt_.ch);
        REFERENCE_TIME inLat = 0, outLat = 0;
        inClient_->GetStreamLatency(&inLat);
        outClient_->GetStreamLatency(&outLat);
        info_.inputLatencySamples = static_cast<int32_t>(std::llround((inLat / 10000000.0) * inFmt_.sampleRate)) + static_cast<int32_t>(inBufFrames_);
        info_.outputLatencySamples = static_cast<int32_t>(std::llround((outLat / 10000000.0) * outFmt_.sampleRate)) + static_cast<int32_t>(outBufFrames_);
        for (uint32_t i = 0; i < inFmt_.ch; ++i) info_.inputChannelNames.push_back("WASAPI In " + std::to_string(i + 1));
        for (uint32_t o = 0; o < outFmt_.ch; ++o) info_.outputChannelNames.push_back("WASAPI Out " + std::to_string(o + 1));

        ringCap_ = 16384;
        ringMask_ = ringCap_ - 1;
        ringData_.assign(ringCap_ * inFmt_.ch, 0.0f);
        ringHead_.store(0);
        ringTail_.store(0);
        clockEpoch_.fetch_add(1, std::memory_order_release);
        outInfo = info_;
        return true;
    }

    bool start(PhysicalAudioCallback cb, std::string& errOut) override {
        cb_ = std::move(cb);
        BYTE* pre = nullptr;
        if (SUCCEEDED(render_->GetBuffer(outBufFrames_, &pre)) && pre) {
            std::memset(pre, 0, static_cast<size_t>(outBufFrames_) * outFmt_.ch * (outFmt_.bits / 8));
            render_->ReleaseBuffer(outBufFrames_, AUDCLNT_BUFFERFLAGS_SILENT);
        }
        disconnected_.store(false, std::memory_order_release);
        running_.store(true, std::memory_order_release);
        if (FAILED(inClient_->Start())) { running_.store(false); errOut = "WASAPI capture Start fallo."; return false; }
        if (FAILED(outClient_->Start())) { inClient_->Stop(); running_.store(false); errOut = "WASAPI render Start fallo."; return false; }

        capThread_ = std::thread([this]() { captureLoop(); });
        renThread_ = std::thread([this]() { renderLoop(); });
        return true;
    }

    void stop() override {
        if (running_.exchange(false)) {
            if (capThread_.joinable()) capThread_.join();
            if (renThread_.joinable()) renThread_.join();
        }
        if (inClient_) inClient_->Stop();
        if (outClient_) outClient_->Stop();
    }

    bool isRunning() const noexcept override { return running_.load(std::memory_order_acquire); }
    bool isDisconnected() const noexcept override { return disconnected_.load(std::memory_order_acquire); }
    uint64_t deviceXruns() const noexcept override { return xruns_.load(std::memory_order_relaxed); }
    uint64_t clockEpoch() const noexcept override { return clockEpoch_.load(std::memory_order_acquire); }
    const PhysicalDriverInfo& info() const noexcept override { return info_; }

private:
    bool initEndpoint(IMMDevice* dev, bool isCapture, IAudioClient*& client, WasapiFmt& finfo, uint32_t& bufFrames, HANDLE& ev, std::string& err) {
        if (FAILED(dev->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(&client)))) {
            err = isCapture ? "IAudioClient::Activate (entrada) fallo." : "IAudioClient::Activate (salida) fallo.";
            return false;
        }
        WAVEFORMATEX* mix = nullptr;
        client->GetMixFormat(&mix);
        std::vector<uint8_t> fmtBuf;
        WAVEFORMATEXTENSIBLE want{};
        if (exclusive_) {
            uint32_t ch = mix ? mix->nChannels : 2;
            const struct { WORD bits, valid; bool isFloat; } cands[] = {{32, 32, true}, {32, 24, false}, {24, 24, false}, {16, 16, false}};
            bool ok = false;
            for (const auto& c : cands) {
                want = {};
                want.Format.wFormatTag = WAVE_FORMAT_EXTENSIBLE;
                want.Format.nChannels = static_cast<WORD>(ch);
                want.Format.nSamplesPerSec = static_cast<DWORD>(cfg_.sampleRate);
                want.Format.wBitsPerSample = c.bits;
                want.Format.nBlockAlign = static_cast<WORD>(ch * c.bits / 8);
                want.Format.nAvgBytesPerSec = want.Format.nBlockAlign * want.Format.nSamplesPerSec;
                want.Format.cbSize = 22;
                want.Samples.wValidBitsPerSample = c.valid;
                want.SubFormat = c.isFloat ? kSubFormatFloat : kSubFormatPcm;
                if (client->IsFormatSupported(AUDCLNT_SHAREMODE_EXCLUSIVE, &want.Format, nullptr) == S_OK) { ok = true; break; }
            }
            if (!ok) {
                if (mix) CoTaskMemFree(mix);
                err = isCapture ? "Entrada WASAPI no acepta formato exclusivo." : "Salida WASAPI no acepta formato exclusivo.";
                return false;
            }
            fmtBuf.assign(reinterpret_cast<uint8_t*>(&want), reinterpret_cast<uint8_t*>(&want) + sizeof(want));
        } else {
            if (!mix) { err = "GetMixFormat fallo."; return false; }
            fmtBuf.assign(reinterpret_cast<uint8_t*>(mix), reinterpret_cast<uint8_t*>(mix) + sizeof(WAVEFORMATEX) + mix->cbSize);
        }
        if (mix) CoTaskMemFree(mix);
        auto* fmt = reinterpret_cast<WAVEFORMATEX*>(fmtBuf.data());
        finfo = parseFmt(fmt);

        REFERENCE_TIME defP = 0, minP = 0;
        client->GetDevicePeriod(&defP, &minP);
        REFERENCE_TIME reqP = static_cast<REFERENCE_TIME>(10000000.0 * cfg_.bufferSize / std::max<uint32_t>(8000, fmt->nSamplesPerSec));
        REFERENCE_TIME period = exclusive_ ? std::max<REFERENCE_TIME>(minP, reqP) : defP;
        HRESULT hr = client->Initialize(exclusive_ ? AUDCLNT_SHAREMODE_EXCLUSIVE : AUDCLNT_SHAREMODE_SHARED,
                                        AUDCLNT_STREAMFLAGS_EVENTCALLBACK, period, exclusive_ ? period : 0, fmt, nullptr);
        if (hr == AUDCLNT_E_BUFFER_SIZE_NOT_ALIGNED && exclusive_) {
            UINT32 fr = 0;
            client->GetBufferSize(&fr);
            safeRel(client);
            dev->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(&client));
            period = static_cast<REFERENCE_TIME>(10000000.0 * fr / fmt->nSamplesPerSec + 0.5);
            hr = client->Initialize(AUDCLNT_SHAREMODE_EXCLUSIVE, AUDCLNT_STREAMFLAGS_EVENTCALLBACK, period, period, fmt, nullptr);
        }
        if (FAILED(hr)) {
            char b[128];
            std::snprintf(b, sizeof(b), "WASAPI Initialize fallo (0x%08lX)", static_cast<unsigned long>(hr));
            err = b;
            return false;
        }
        ev = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        client->SetEventHandle(ev);
        UINT32 bf = 0;
        client->GetBufferSize(&bf);
        bufFrames = bf;
        return true;
    }

    static float readSample(const BYTE* p, const WasapiFmt& f) noexcept {
        if (f.isFloat && f.bits == 32) { float v = 0.0f; std::memcpy(&v, p, 4); return v; }
        if (f.bits == 16) { int16_t v = 0; std::memcpy(&v, p, 2); return static_cast<float>(v) / 32768.0f; }
        if (f.bits == 24) {
            int32_t v = (static_cast<int32_t>(p[0]) << 8) | (static_cast<int32_t>(p[1]) << 16) | (static_cast<int32_t>(p[2]) << 24);
            return static_cast<float>(v) / 2147483648.0f;
        }
        if (f.bits == 32) { int32_t v = 0; std::memcpy(&v, p, 4); return static_cast<float>(v) / 2147483648.0f; }
        return 0.0f;
    }

    static void writeSample(BYTE* p, float v, const WasapiFmt& f) noexcept {
        v = std::max(-1.0f, std::min(1.0f, v));
        if (f.isFloat && f.bits == 32) { std::memcpy(p, &v, 4); return; }
        if (f.bits == 16) { int16_t iv = static_cast<int16_t>(std::lrint(v * 32767.0f)); std::memcpy(p, &iv, 2); return; }
        if (f.bits == 24) {
            int32_t iv = static_cast<int32_t>(std::lrint(v * 8388607.0f));
            p[0] = static_cast<BYTE>(iv & 0xFF); p[1] = static_cast<BYTE>((iv >> 8) & 0xFF); p[2] = static_cast<BYTE>((iv >> 16) & 0xFF);
            return;
        }
        if (f.bits == 32) { int32_t iv = static_cast<int32_t>(std::llrint(static_cast<double>(v) * 2147483647.0)); std::memcpy(p, &iv, 4); return; }
    }

    void captureLoop() {
        DWORD task = 0;
        HANDLE mm = AvSetMmThreadCharacteristicsW(L"Pro Audio", &task);
        CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        const size_t bps = inFmt_.bits / 8;
        while (running_.load(std::memory_order_acquire)) {
            if (WaitForSingleObject(inEvent_, 200) != WAIT_OBJECT_0) continue;
            UINT32 pkt = 0;
            HRESULT hr = S_OK;
            while (running_.load(std::memory_order_acquire) && SUCCEEDED(hr = capture_->GetNextPacketSize(&pkt)) && pkt > 0) {
                BYTE* data = nullptr;
                UINT32 frames = 0;
                DWORD fl = 0;
                hr = capture_->GetBuffer(&data, &frames, &fl, nullptr, nullptr);
                if (hr == AUDCLNT_E_DEVICE_INVALIDATED) { disconnected_.store(true); break; }
                if (FAILED(hr)) break;
                if (fl & AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY) xruns_.fetch_add(1, std::memory_order_relaxed);

                size_t h = ringHead_.load(std::memory_order_relaxed);
                const size_t t = ringTail_.load(std::memory_order_acquire);
                const size_t freeF = ringCap_ - 1 - ((h - t) & ringMask_);
                const size_t n = std::min<size_t>(frames, freeF);
                for (size_t i = 0; i < n; ++i) {
                    const size_t slot = ((h + i) & ringMask_) * inFmt_.ch;
                    for (uint32_t c = 0; c < inFmt_.ch; ++c) {
                        ringData_[slot + c] = (fl & AUDCLNT_BUFFERFLAGS_SILENT)
                            ? 0.0f
                            : readSample(data + (i * inFmt_.ch + c) * bps, inFmt_);
                    }
                }
                ringHead_.store((h + n) & ringMask_, std::memory_order_release);
                capture_->ReleaseBuffer(frames);
            }
            if (hr == AUDCLNT_E_DEVICE_INVALIDATED) { disconnected_.store(true); break; }
        }
        if (mm) AvRevertMmThreadCharacteristics(mm);
        CoUninitialize();
    }

    void renderLoop() {
        DWORD task = 0;
        HANDLE mm = AvSetMmThreadCharacteristicsW(L"Pro Audio", &task);
        CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        const size_t maxF = std::max<size_t>(outBufFrames_, 2048);
        std::vector<std::vector<float>> inPlanar(inFmt_.ch, std::vector<float>(maxF, 0.0f));
        std::vector<const float*> inPtrs(inFmt_.ch);
        for (uint32_t c = 0; c < inFmt_.ch; ++c) inPtrs[c] = inPlanar[c].data();
        std::vector<float> outL(maxF, 0.0f), outR(maxF, 0.0f);
        float* stereoOut[2] = {outL.data(), outR.data()};
        const size_t bps = outFmt_.bits / 8;

        while (running_.load(std::memory_order_acquire)) {
            if (WaitForSingleObject(outEvent_, 200) != WAIT_OBJECT_0) continue;
            UINT32 avail = outBufFrames_;
            if (!exclusive_) {
                UINT32 pad = 0;
                HRESULT hrPad = outClient_->GetCurrentPadding(&pad);
                if (hrPad == AUDCLNT_E_DEVICE_INVALIDATED) { disconnected_.store(true); break; }
                if (FAILED(hrPad)) continue;
                avail = (pad < outBufFrames_) ? (outBufFrames_ - pad) : 0;
            }
            if (avail == 0 || avail > maxF) continue;
            BYTE* dst = nullptr;
            HRESULT hr = render_->GetBuffer(avail, &dst);
            if (hr == AUDCLNT_E_DEVICE_INVALIDATED) { disconnected_.store(true); break; }
            if (FAILED(hr) || !dst) continue;

            size_t t = ringTail_.load(std::memory_order_relaxed);
            const size_t h = ringHead_.load(std::memory_order_acquire);
            const size_t got = std::min<size_t>(avail, (h - t) & ringMask_);
            for (size_t i = 0; i < got; ++i) {
                const size_t slot = ((t + i) & ringMask_) * inFmt_.ch;
                for (uint32_t c = 0; c < inFmt_.ch; ++c) inPlanar[c][i] = ringData_[slot + c];
            }
            for (size_t i = got; i < avail; ++i) {
                for (uint32_t c = 0; c < inFmt_.ch; ++c) inPlanar[c][i] = 0.0f;
            }
            ringTail_.store((t + got) & ringMask_, std::memory_order_release);

            std::memset(outL.data(), 0, avail * sizeof(float));
            std::memset(outR.data(), 0, avail * sizeof(float));
            if (cb_) {
                cb_(inPtrs.data(), static_cast<int32_t>(inFmt_.ch), stereoOut, 2, static_cast<int32_t>(avail), clockEpoch_.load(std::memory_order_relaxed));
            }
            for (UINT32 i = 0; i < avail; ++i) {
                for (uint32_t c = 0; c < outFmt_.ch; ++c) {
                    const float val = (c == 0) ? outL[i] : (c == 1 ? outR[i] : 0.0f);
                    writeSample(dst + (i * outFmt_.ch + c) * bps, val, outFmt_);
                }
            }
            render_->ReleaseBuffer(avail, 0);
        }
        if (mm) AvRevertMmThreadCharacteristics(mm);
        CoUninitialize();
    }

    void cleanup() {
        safeRel(capture_); safeRel(render_);
        safeRel(inClient_); safeRel(outClient_);
        safeRel(inDev_); safeRel(outDev_);
        if (inEvent_) { CloseHandle(inEvent_); inEvent_ = nullptr; }
        if (outEvent_) { CloseHandle(outEvent_); outEvent_ = nullptr; }
        if (comInit_) { CoUninitialize(); comInit_ = false; }
    }

    bool exclusive_ = true;
    PhysicalDriverConfig cfg_;
    PhysicalDriverInfo info_;
    IMMDevice* inDev_ = nullptr;
    IMMDevice* outDev_ = nullptr;
    IAudioClient* inClient_ = nullptr;
    IAudioClient* outClient_ = nullptr;
    IAudioCaptureClient* capture_ = nullptr;
    IAudioRenderClient* render_ = nullptr;
    HANDLE inEvent_ = nullptr;
    HANDLE outEvent_ = nullptr;
    WasapiFmt inFmt_, outFmt_;
    uint32_t inBufFrames_ = 0, outBufFrames_ = 0;
    size_t ringCap_ = 0, ringMask_ = 0;
    std::vector<float> ringData_;
    std::atomic<size_t> ringHead_{0}, ringTail_{0};
    PhysicalAudioCallback cb_;
    bool comInit_ = false;
    std::atomic<bool> running_{false};
    std::atomic<bool> disconnected_{false};
    std::atomic<uint64_t> xruns_{0};
    std::atomic<uint64_t> clockEpoch_{0};
    std::thread capThread_, renThread_;
};

// ==================== WINMM PHYSICAL MIDI INPUT ====================

struct PhysicalMidiInputManager::Impl {
    struct Port {
        HMIDIIN handle = nullptr;
        std::string id;
        PhysicalMidiCallback* cbPtr = nullptr;
    };
    std::vector<std::unique_ptr<Port>> ports;
    PhysicalMidiCallback cb;

    static void CALLBACK midiProc(HMIDIIN /*hMidiIn*/, UINT wMsg, DWORD_PTR dwInstance, DWORD_PTR dwParam1, DWORD_PTR dwParam2) {
        if (wMsg != MIM_DATA) return;
        auto* port = reinterpret_cast<Port*>(dwInstance);
        if (!port || !port->cbPtr || !(*port->cbPtr)) return;

        const uint8_t status = static_cast<uint8_t>(dwParam1 & 0xFF);
        const uint8_t d1 = static_cast<uint8_t>((dwParam1 >> 8) & 0x7F);
        const uint8_t d2 = static_cast<uint8_t>((dwParam1 >> 16) & 0x7F);
        const uint8_t cmd = status & 0xF0;
        const int16_t ch = static_cast<int16_t>(status & 0x0F);

        IncomingPhysicalMidi msg;
        msg.deviceId = port->id;
        msg.timestampMs = static_cast<uint64_t>(dwParam2);
        msg.event.channel = ch;
        msg.event.sampleOffset = 0;

        if (cmd == 0x90 && d2 > 0) {
            msg.event.kind = RtMidiEvent::Kind::NoteOn;
            msg.event.data1 = d1;
            msg.event.value = static_cast<float>(d2) / 127.0f;
        } else if (cmd == 0x80 || (cmd == 0x90 && d2 == 0)) {
            msg.event.kind = RtMidiEvent::Kind::NoteOff;
            msg.event.data1 = d1;
            msg.event.value = 0.0f;
        } else if (cmd == 0xB0) {
            msg.event.kind = RtMidiEvent::Kind::ControlChange;
            msg.event.data1 = d1;
            msg.event.value = static_cast<float>(d2) / 127.0f;
        } else if (cmd == 0xE0) {
            msg.event.kind = RtMidiEvent::Kind::PitchBend;
            msg.event.data1 = 0;
            const int bend14 = (static_cast<int>(d2) << 7) | static_cast<int>(d1);
            msg.event.value = static_cast<float>(bend14) / 16383.0f;
        } else if (cmd == 0xD0) {
            msg.event.kind = RtMidiEvent::Kind::ChannelPressure;
            msg.event.data1 = 0;
            msg.event.value = static_cast<float>(d1) / 127.0f;
        } else {
            return;
        }
        (*port->cbPtr)(msg);
    }
};

PhysicalMidiInputManager::PhysicalMidiInputManager() : impl_(std::make_unique<Impl>()) {}
PhysicalMidiInputManager::~PhysicalMidiInputManager() { stopAll(); }

bool PhysicalMidiInputManager::startAll(PhysicalMidiCallback cb, std::string& /*errOut*/) {
    stopAll();
    impl_->cb = std::move(cb);
    const UINT n = midiInGetNumDevs();
    for (UINT i = 0; i < n; ++i) {
        MIDIINCAPSW caps{};
        if (midiInGetDevCapsW(i, &caps, sizeof(caps)) != MMSYSERR_NOERROR) continue;
        auto p = std::make_unique<Impl::Port>();
        p->id = "winmm:" + std::to_string(i) + ":" + wideToUtf8(caps.szPname);
        p->cbPtr = &impl_->cb;
        if (midiInOpen(&p->handle, i, reinterpret_cast<DWORD_PTR>(&Impl::midiProc), reinterpret_cast<DWORD_PTR>(p.get()), CALLBACK_FUNCTION) == MMSYSERR_NOERROR) {
            midiInStart(p->handle);
            impl_->ports.push_back(std::move(p));
        }
    }
    return true;
}

void PhysicalMidiInputManager::stopAll() {
    for (auto& p : impl_->ports) {
        if (p && p->handle) {
            midiInStop(p->handle);
            midiInReset(p->handle);
            midiInClose(p->handle);
            p->handle = nullptr;
        }
    }
    impl_->ports.clear();
}

int32_t PhysicalMidiInputManager::openPortCount() const noexcept {
    return static_cast<int32_t>(impl_->ports.size());
}

DeviceEnumerationResult enumeratePhysicalDevices() {
    DeviceEnumerationResult res;
    const bool comInit = SUCCEEDED(CoInitializeEx(nullptr, COINIT_MULTITHREADED));

    for (const auto& a : listAsioRegistryDrivers()) {
        AudioDeviceDescriptor d;
        d.backend = "asio";
        d.id = a.clsid;
        d.name = a.name;
        d.flow = "duplex";
        d.physical = true;
        d.fullDuplex = true;
        res.audioDevices.push_back(std::move(d));
    }

    IMMDeviceEnumerator* en = nullptr;
    if (SUCCEEDED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, __uuidof(IMMDeviceEnumerator), reinterpret_cast<void**>(&en)))) {
        for (int flow = 0; flow < 2; ++flow) {
            IMMDeviceCollection* col = nullptr;
            if (FAILED(en->EnumAudioEndpoints(flow == 0 ? eRender : eCapture, DEVICE_STATE_ACTIVE, &col))) continue;
            UINT n = 0;
            col->GetCount(&n);
            for (UINT i = 0; i < n; ++i) {
                IMMDevice* dev = nullptr;
                if (FAILED(col->Item(i, &dev))) continue;
                LPWSTR idW = nullptr;
                dev->GetId(&idW);
                AudioDeviceDescriptor d;
                d.backend = "wasapi";
                d.id = wideToUtf8(idW);
                d.name = getEndpointName(dev);
                d.flow = (flow == 0) ? "render" : "capture";
                d.physical = true;
                d.fullDuplex = false;
                IAudioClient* ac = nullptr;
                if (SUCCEEDED(dev->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(&ac)))) {
                    WAVEFORMATEX* mf = nullptr;
                    if (SUCCEEDED(ac->GetMixFormat(&mf)) && mf) {
                        d.defaultSampleRate = static_cast<double>(mf->nSamplesPerSec);
                        if (flow == 0) d.outputChannels = static_cast<int32_t>(mf->nChannels);
                        else d.inputChannels = static_cast<int32_t>(mf->nChannels);
                        CoTaskMemFree(mf);
                    }
                    ac->Release();
                }
                CoTaskMemFree(idW);
                dev->Release();
                res.audioDevices.push_back(std::move(d));
            }
            col->Release();
        }
        en->Release();
    }

    for (UINT i = 0, n = midiInGetNumDevs(); i < n; ++i) {
        MIDIINCAPSW c{};
        if (midiInGetDevCapsW(i, &c, sizeof(c)) == MMSYSERR_NOERROR) {
            std::string name = wideToUtf8(c.szPname);
            res.midiDevices.push_back({static_cast<int32_t>(i), "winmm:" + std::to_string(i) + ":" + name, name, "in"});
        }
    }
    for (UINT i = 0, n = midiOutGetNumDevs(); i < n; ++i) {
        MIDIOUTCAPSW c{};
        if (midiOutGetDevCapsW(i, &c, sizeof(c)) == MMSYSERR_NOERROR) {
            std::string name = wideToUtf8(c.szPname);
            res.midiDevices.push_back({static_cast<int32_t>(i), "winmm-out:" + std::to_string(i) + ":" + name, name, "out"});
        }
    }

    if (comInit) CoUninitialize();
    return res;
}

std::unique_ptr<IPhysicalAudioDriver> createPhysicalAudioDriver(const std::string& backend, std::string& errOut) {
    if (backend == "asio") return std::make_unique<AsioPhysicalDriver>();
    if (backend == "wasapi-exclusive") return std::make_unique<WasapiPhysicalDriver>(true);
    if (backend == "wasapi-shared") return std::make_unique<WasapiPhysicalDriver>(false);
    errOut = "Backend fisico no soportado: " + backend;
    return nullptr;
}

#else // Non-Windows (Linux CI): explicit real errors for physical Windows backends, never faked!

struct PhysicalMidiInputManager::Impl {};
PhysicalMidiInputManager::PhysicalMidiInputManager() : impl_(std::make_unique<Impl>()) {}
PhysicalMidiInputManager::~PhysicalMidiInputManager() = default;
bool PhysicalMidiInputManager::startAll(PhysicalMidiCallback, std::string&) { return true; }
void PhysicalMidiInputManager::stopAll() {}
int32_t PhysicalMidiInputManager::openPortCount() const noexcept { return 0; }

DeviceEnumerationResult enumeratePhysicalDevices() {
    return {};
}

std::unique_ptr<IPhysicalAudioDriver> createPhysicalAudioDriver(const std::string& backend, std::string& errOut) {
    errOut = "Backend fisico '" + backend + "' requiere Windows x64 (ASIO/WASAPI). No existe fallback silencioso a synthetic.";
    return nullptr;
}

#endif

} // namespace jmc::engine
