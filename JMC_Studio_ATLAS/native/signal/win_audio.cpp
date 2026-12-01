// Windows backends: WASAPI shared/exclusive (event-driven, MMCSS "Pro Audio"), clean-room COM ASIO (x64),
// device enumeration (WASAPI endpoints, ASIO registry, WinMM MIDI, Media Foundation cameras).
// NOTE: this file is compiled on Windows / MinGW only. It could not be executed against real hardware in the
// cloud build VM; physical validation on the owner's Behringer UMC1820 is tracked as an open NO-GO item.
#if defined(_WIN32)
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <audioclient.h>
#include <avrt.h>
#include <mmdeviceapi.h>
#include <mmsystem.h>

#include "capture.h"
#include "asio_contract.h"

#include <atomic>
#include <cmath>
#include <cstring>
#include <string>
#include <thread>
#include <vector>

namespace jmcsig {
using jmc::JsonValue;

static const PROPERTYKEY kPkeyFriendlyName = {{0xa45c254e, 0xdf1c, 0x4efd, {0x80, 0x20, 0x67, 0xd1, 0x46, 0xa8, 0x50, 0xe0}}, 14};
// WAVEFORMATEXTENSIBLE sub-format GUIDs (defined locally: <ksmedia.h> conflicts with Media Foundation headers under MinGW)
static const GUID KSDATAFORMAT_SUBTYPE_PCM = {0x00000001, 0x0000, 0x0010, {0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71}};
static const GUID KSDATAFORMAT_SUBTYPE_IEEE_FLOAT = {0x00000003, 0x0000, 0x0010, {0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71}};


static std::string narrow(const wchar_t* w) {
    if (!w) return "";
    int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, nullptr, 0, nullptr, nullptr);
    std::string s(static_cast<size_t>(n > 0 ? n - 1 : 0), '\0');
    if (n > 1) WideCharToMultiByte(CP_UTF8, 0, w, -1, &s[0], n, nullptr, nullptr);
    return s;
}
static std::wstring widen(const std::string& s) {
    int n = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), -1, nullptr, 0);
    std::wstring w(static_cast<size_t>(n > 0 ? n - 1 : 0), L'\0');
    if (n > 1) MultiByteToWideChar(CP_UTF8, 0, s.c_str(), -1, &w[0], n);
    return w;
}
template <class T> static void safeRelease(T*& p) { if (p) { p->Release(); p = nullptr; } }

// ---------------------------------------------------------------- WASAPI capture
class WasapiCapture : public ICapture {
public:
    ~WasapiCapture() override { stop(); cleanup(); }

    bool open(const CaptureConfig& cfg, std::string& err) override {
        cfg_ = cfg;
        HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        comInit_ = SUCCEEDED(hr);
        IMMDeviceEnumerator* en = nullptr;
        hr = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, __uuidof(IMMDeviceEnumerator), reinterpret_cast<void**>(&en));
        if (FAILED(hr)) { err = "MMDeviceEnumerator fallo"; return false; }
        if (cfg.deviceId.empty()) hr = en->GetDefaultAudioEndpoint(eCapture, eConsole, &dev_);
        else hr = en->GetDevice(widen(cfg.deviceId).c_str(), &dev_);
        en->Release();
        if (FAILED(hr) || !dev_) { err = "Dispositivo de captura no encontrado"; return false; }
        hr = dev_->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(&client_));
        if (FAILED(hr)) { err = "IAudioClient::Activate fallo"; return false; }

        WAVEFORMATEX* mix = nullptr;
        client_->GetMixFormat(&mix);
        std::vector<uint8_t> fmtBuf;
        WAVEFORMATEXTENSIBLE want = {};
        if (cfg.exclusive) {
            uint32_t ch = cfg.channels ? cfg.channels : (mix ? mix->nChannels : 2);
            const struct { WORD bits, valid; bool isFloat; } cands[] = {{32, 32, true}, {32, 24, false}, {24, 24, false}, {16, 16, false}};
            bool ok = false;
            for (const auto& c : cands) {
                want = {};
                want.Format.wFormatTag = WAVE_FORMAT_EXTENSIBLE;
                want.Format.nChannels = static_cast<WORD>(ch);
                want.Format.nSamplesPerSec = cfg.sampleRate;
                want.Format.wBitsPerSample = c.bits;
                want.Format.nBlockAlign = static_cast<WORD>(ch * c.bits / 8);
                want.Format.nAvgBytesPerSec = want.Format.nBlockAlign * cfg.sampleRate;
                want.Format.cbSize = 22;
                want.Samples.wValidBitsPerSample = c.valid;
                want.dwChannelMask = 0;
                want.SubFormat = c.isFloat ? KSDATAFORMAT_SUBTYPE_IEEE_FLOAT : KSDATAFORMAT_SUBTYPE_PCM;
                if (client_->IsFormatSupported(AUDCLNT_SHAREMODE_EXCLUSIVE, &want.Format, nullptr) == S_OK) { ok = true; break; }
            }
            if (!ok) { err = "El dispositivo no acepta el formato exclusivo solicitado"; if (mix) CoTaskMemFree(mix); return false; }
            fmtBuf.assign(reinterpret_cast<uint8_t*>(&want), reinterpret_cast<uint8_t*>(&want) + sizeof(want));
        } else {
            if (!mix) { err = "GetMixFormat fallo"; return false; }
            fmtBuf.assign(reinterpret_cast<uint8_t*>(mix), reinterpret_cast<uint8_t*>(mix) + sizeof(WAVEFORMATEX) + mix->cbSize);
        }
        if (mix) CoTaskMemFree(mix);
        fmt_ = reinterpret_cast<WAVEFORMATEX*>(fmtBuf.data());
        fmtStore_ = fmtBuf;
        fmt_ = reinterpret_cast<WAVEFORMATEX*>(fmtStore_.data());
        parseFormat();

        REFERENCE_TIME defP = 0, minP = 0;
        client_->GetDevicePeriod(&defP, &minP);
        REFERENCE_TIME period = cfg.exclusive ? std::max<REFERENCE_TIME>(minP, static_cast<REFERENCE_TIME>(10000000.0 * cfg.bufferFrames / fmt_->nSamplesPerSec)) : defP;
        DWORD flags = AUDCLNT_STREAMFLAGS_EVENTCALLBACK;
        hr = client_->Initialize(cfg.exclusive ? AUDCLNT_SHAREMODE_EXCLUSIVE : AUDCLNT_SHAREMODE_SHARED, flags, period, cfg.exclusive ? period : 0, fmt_, nullptr);
        if (hr == AUDCLNT_E_BUFFER_SIZE_NOT_ALIGNED && cfg.exclusive) {
            UINT32 frames = 0;
            client_->GetBufferSize(&frames);
            safeRelease(client_);
            dev_->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(&client_));
            period = static_cast<REFERENCE_TIME>(10000000.0 * frames / fmt_->nSamplesPerSec + 0.5);
            hr = client_->Initialize(AUDCLNT_SHAREMODE_EXCLUSIVE, flags, period, period, fmt_, nullptr);
        }
        if (FAILED(hr)) { char b[96]; std::snprintf(b, sizeof(b), "IAudioClient::Initialize fallo (0x%08lX)", static_cast<unsigned long>(hr)); err = b; return false; }
        event_ = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        client_->SetEventHandle(event_);
        UINT32 bufFrames = 0;
        client_->GetBufferSize(&bufFrames);
        bufferFrames_ = bufFrames;
        hr = client_->GetService(__uuidof(IAudioCaptureClient), reinterpret_cast<void**>(&capture_));
        if (FAILED(hr)) { err = "IAudioCaptureClient fallo"; return false; }
        return true;
    }

    bool start(CaptureCallback cb, std::string& err) override {
        running_ = true;
        if (FAILED(client_->Start())) { err = "IAudioClient::Start fallo"; return false; }
        thread_ = std::thread([this, cb] {
            DWORD task = 0;
            HANDLE mm = AvSetMmThreadCharacteristicsW(L"Pro Audio", &task);
            CoInitializeEx(nullptr, COINIT_MULTITHREADED);
            std::vector<float> conv;
            while (running_) {
                DWORD w = WaitForSingleObject(event_, 200);
                if (w != WAIT_OBJECT_0) continue;
                UINT32 packet = 0;
                while (running_ && SUCCEEDED(capture_->GetNextPacketSize(&packet)) && packet > 0) {
                    BYTE* data = nullptr;
                    UINT32 frames = 0;
                    DWORD fl = 0;
                    if (FAILED(capture_->GetBuffer(&data, &frames, &fl, nullptr, nullptr))) break;
                    if (fl & AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY) ++deviceXruns;
                    conv.resize(static_cast<size_t>(frames) * ch_);
                    if (fl & AUDCLNT_BUFFERFLAGS_SILENT) std::fill(conv.begin(), conv.end(), 0.0f);
                    else convert(data, frames, conv.data());
                    cb(conv.data(), frames, ch_);
                    capture_->ReleaseBuffer(frames);
                }
            }
            if (mm) AvRevertMmThreadCharacteristics(mm);
            CoUninitialize();
        });
        return true;
    }
    void stop() override {
        if (running_.exchange(false) && thread_.joinable()) thread_.join();
        if (client_) client_->Stop();
    }
    uint32_t sampleRate() const override { return fmt_ ? fmt_->nSamplesPerSec : 0; }
    uint32_t channels() const override { return ch_; }
    uint32_t latencyFrames() const override { return bufferFrames_; }
    uint32_t bufferFrames() const override { return bufferFrames_; }
    std::string backendName() const override { return cfg_.exclusive ? "wasapi-exclusive" : "wasapi-shared"; }

private:
    void parseFormat() {
        ch_ = fmt_->nChannels;
        bits_ = fmt_->wBitsPerSample;
        valid_ = bits_;
        isFloat_ = fmt_->wFormatTag == WAVE_FORMAT_IEEE_FLOAT;
        if (fmt_->wFormatTag == WAVE_FORMAT_EXTENSIBLE) {
            auto* ex = reinterpret_cast<WAVEFORMATEXTENSIBLE*>(fmt_);
            isFloat_ = IsEqualGUID(ex->SubFormat, KSDATAFORMAT_SUBTYPE_IEEE_FLOAT) != 0;
            if (ex->Samples.wValidBitsPerSample) valid_ = ex->Samples.wValidBitsPerSample;
        }
    }
    void convert(const BYTE* src, UINT32 frames, float* dst) const {
        const size_t n = static_cast<size_t>(frames) * ch_;
        if (isFloat_ && bits_ == 32) { std::memcpy(dst, src, n * 4); return; }
        if (bits_ == 16) { auto* p = reinterpret_cast<const int16_t*>(src); for (size_t i = 0; i < n; ++i) dst[i] = p[i] / 32768.0f; return; }
        if (bits_ == 24) {
            for (size_t i = 0; i < n; ++i) {
                int32_t v = (src[i * 3] << 8) | (src[i * 3 + 1] << 16) | (static_cast<int32_t>(src[i * 3 + 2]) << 24);
                dst[i] = static_cast<float>(v) / 2147483648.0f;
            }
            return;
        }
        if (bits_ == 32) { auto* p = reinterpret_cast<const int32_t*>(src); for (size_t i = 0; i < n; ++i) dst[i] = static_cast<float>(p[i]) / 2147483648.0f; return; }
        std::fill(dst, dst + n, 0.0f);
    }
    void cleanup() {
        safeRelease(capture_);
        safeRelease(client_);
        safeRelease(dev_);
        if (event_) { CloseHandle(event_); event_ = nullptr; }
        if (comInit_) { CoUninitialize(); comInit_ = false; }
    }
    CaptureConfig cfg_;
    IMMDevice* dev_ = nullptr;
    IAudioClient* client_ = nullptr;
    IAudioCaptureClient* capture_ = nullptr;
    HANDLE event_ = nullptr;
    WAVEFORMATEX* fmt_ = nullptr;
    std::vector<uint8_t> fmtStore_;
    uint32_t ch_ = 0, bits_ = 0, valid_ = 0, bufferFrames_ = 0;
    bool isFloat_ = false, comInit_ = false;
    std::atomic<bool> running_{false};
    std::thread thread_;
};

std::unique_ptr<ICapture> makeWasapiCapture() { return std::make_unique<WasapiCapture>(); }

// ---------------------------------------------------------------- clean-room ASIO (x64 only; binary interface re-implemented from public docs)
namespace asio {
using Bool = int32_t;
using Error = int32_t;
constexpr Error kOK = 0, kSuccess = 0x3f4847a0;
struct ChannelInfo { int32_t channel; Bool isInput; Bool isActive; int32_t channelGroup; int32_t type; char name[32]; };
struct BufferInfo { Bool isInput; int32_t channelNum; void* buffers[2]; };
struct Callbacks {
    void (*bufferSwitch)(int32_t index, Bool directProcess);
    void (*sampleRateDidChange)(double rate);
    int32_t (*asioMessage)(int32_t selector, int32_t value, void* message, double* opt);
    void* (*bufferSwitchTimeInfo)(void* params, int32_t index, Bool directProcess);
};
enum { kSelectorSupported = 1, kEngineVersion = 2, kResetRequest = 3, kBufferSizeChange = 4, kResyncRequest = 5, kLatenciesChanged = 6, kSupportsTimeInfo = 7 };
enum { kInt16MSB = 0, kInt24MSB = 1, kInt32MSB = 2, kFloat32MSB = 3, kFloat64MSB = 4, kInt16LSB = 16, kInt24LSB = 17, kInt32LSB = 18, kFloat32LSB = 19, kFloat64LSB = 20 };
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
}  // namespace asio

struct AsioDriverEntry { std::string name; std::string clsid; };

static std::vector<AsioDriverEntry> listAsioDrivers() {
    std::vector<AsioDriverEntry> out;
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
        if (RegQueryValueExW(sub, L"CLSID", nullptr, &type, reinterpret_cast<LPBYTE>(clsid), &sz) == ERROR_SUCCESS && type == REG_SZ)
            out.push_back({narrow(name), narrow(clsid)});
        RegCloseKey(sub);
    }
    RegCloseKey(root);
    return out;
}

static asio::IASIO* loadAsioDriver(const std::string& clsidStr) {
    CLSID clsid;
    if (FAILED(CLSIDFromString(widen(clsidStr).c_str(), &clsid))) return nullptr;
    asio::IASIO* drv = nullptr;
    // ASIO drivers register their own CLSID as the interface id too.
    if (FAILED(CoCreateInstance(clsid, nullptr, CLSCTX_INPROC_SERVER, clsid, reinterpret_cast<void**>(&drv)))) return nullptr;
    return drv;
}

class AsioCapture;
static std::atomic<AsioCapture*> g_asio{nullptr};

class AsioCapture : public ICapture {
public:
    ~AsioCapture() override {
        stop();
        if (drv_ && buffersCreated_) drv_->disposeBuffers();
        AsioCapture* expected = this;
        g_asio.compare_exchange_strong(expected, nullptr);
        if (drv_) { drv_->Release(); drv_ = nullptr; }
        if (comInit_) CoUninitialize();
    }

    bool open(const CaptureConfig& cfg, std::string& err) override {
        if (drv_) { err = "ASIO ya abierto"; return false; }
        cfg_ = cfg;
        comInit_ = SUCCEEDED(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED));
        if (!comInit_) { err = "No se pudo inicializar COM para ASIO"; return false; }
        std::string clsid;
        for (const auto& d : listAsioDrivers())
            if (cfg.deviceId.empty() || d.clsid == cfg.deviceId || d.name == cfg.deviceId) { clsid = d.clsid; driverName_ = d.name; break; }
        if (clsid.empty()) { err = "Driver ASIO x64 solicitado no encontrado"; return false; }
        drv_ = loadAsioDriver(clsid);
        if (!drv_) { err = "No se pudo instanciar el driver ASIO " + driverName_; return false; }
        if (!drv_->init(GetDesktopWindow())) { char m[128] = {}; drv_->getErrorMessage(m); err = std::string("ASIO init fallo: ") + m; return false; }
        int32_t nIn = 0, nOut = 0;
        if (drv_->getChannels(&nIn, &nOut) != asio::kOK || nIn <= 0 || nOut < 0 || nIn > 256 || nOut > 256) {
            err = "ASIO no devolvio canales validos"; return false;
        }
        availableIn_ = static_cast<uint32_t>(nIn);
        availableOut_ = static_cast<uint32_t>(nOut);
        if (cfg.channels > availableIn_ || cfg.outputFirst > availableOut_ ||
            cfg.outputChannels > availableOut_ - cfg.outputFirst) {
            err = "Canales ASIO solicitados fuera del rango del driver"; return false;
        }
        nChannels_ = cfg.channels ? cfg.channels : availableIn_;
        nOutputs_ = cfg.outputChannels;
        double sr = 0;
        if (drv_->getSampleRate(&sr) != asio::kOK || !std::isfinite(sr) || sr < 8000 || sr > 384000) {
            err = "ASIO no devolvio frecuencia de muestreo valida"; return false;
        }
        if (cfg.sampleRate && std::fabs(sr - cfg.sampleRate) > 0.5) {
            if (drv_->canSampleRate(cfg.sampleRate) == asio::kOK)
                (void)drv_->setSampleRate(cfg.sampleRate);
            // Always report the actual rate. Never label fallback rate as the requested one.
            if (drv_->getSampleRate(&sr) != asio::kOK || !std::isfinite(sr) || sr < 8000 || sr > 384000) {
                err = "ASIO no confirmo la frecuencia activa"; return false;
            }
        }
        sampleRate_ = static_cast<uint32_t>(std::llround(sr));
        int32_t mn = 0, mx = 0, pref = 0, gran = 0;
        if (drv_->getBufferSize(&mn, &mx, &pref, &gran) != asio::kOK ||
            !(bufSize_ = negotiateAsioBlock(cfg.bufferFrames, mn, mx, pref, gran)) || bufSize_ > 32768) {
            err = "ASIO no devolvio un buffer compatible"; return false;
        }
        const uint32_t total = nChannels_ + nOutputs_;
        infos_.resize(total);
        types_.resize(total);
        for (uint32_t i = 0; i < total; ++i) {
            const bool input = i < nChannels_;
            const auto ch = static_cast<int32_t>(input ? i : cfg.outputFirst + i - nChannels_);
            infos_[i] = {};
            infos_[i].isInput = input ? 1 : 0;
            infos_[i].channelNum = ch;
            asio::ChannelInfo ci = {}; ci.channel = ch; ci.isInput = infos_[i].isInput;
            if (drv_->getChannelInfo(&ci) != asio::kOK || !asioSampleBytes(ci.type)) {
                err = "Formato PCM ASIO no soportado en canal " + std::to_string(ch + 1); return false;
            }
            types_[i] = ci.type;
        }
        input_.assign(static_cast<size_t>(bufSize_) * nChannels_, 0.0f);
        output_.assign(static_cast<size_t>(bufSize_) * nOutputs_, 0.0f);
        cbs_.bufferSwitch = &AsioCapture::onBufferSwitch;
        cbs_.sampleRateDidChange = [](double) { if (auto* s = g_asio.load()) s->reopen_ = true; };
        cbs_.asioMessage = &AsioCapture::onMessage;
        cbs_.bufferSwitchTimeInfo = [](void* info, int32_t idx, asio::Bool direct) -> void* { AsioCapture::onBufferSwitch(idx, direct); return info; };
        AsioCapture* expected = nullptr;
        if (!g_asio.compare_exchange_strong(expected, this)) { err = "Ya existe una sesion ASIO en este proceso"; return false; }
        if (drv_->createBuffers(infos_.data(), static_cast<int32_t>(total), bufSize_, &cbs_) != asio::kOK) {
            err = "ASIO createBuffers fallo"; return false;
        }
        buffersCreated_ = true;
        for (uint32_t i = 0; i < total; ++i) {
            if (!infos_[i].buffers[0] || !infos_[i].buffers[1]) { err = "ASIO devolvio buffers nulos"; return false; }
            if (i >= nChannels_) for (int j = 0; j < 2; ++j)
                std::memset(infos_[i].buffers[j], 0, static_cast<size_t>(bufSize_) * asioSampleBytes(types_[i]));
        }
        readLatencies();
        outputReady_ = nOutputs_ > 0 && drv_->outputReady() == asio::kOK;
        return true;
    }
    bool start(CaptureCallback cb, std::string& err) override {
        if (!cb || nOutputs_ != 0) { err = "Usa startDuplex para una sesion con salida"; return false; }
        if (started_) { err = "ASIO ya esta activo"; return false; }
        cb_ = std::move(cb);
        return startDriver(err);
    }
    bool startDuplex(DuplexCallback cb, std::string& err) override {
        if (!cb || !nOutputs_ || started_) { err = "Sesion ASIO duplex no disponible"; return false; }
        duplex_ = std::move(cb);
        return startDriver(err);
    }
    void stop() override {
        if (drv_ && started_) {
            started_ = false;
            (void)drv_->stop();
        }
    }
    uint32_t sampleRate() const override { return sampleRate_; }
    uint32_t channels() const override { return nChannels_; }
    uint32_t bufferFrames() const override { return static_cast<uint32_t>(bufSize_); }
    uint32_t outputChannels() const override { return nOutputs_; }
    uint32_t availableInputChannels() const override { return availableIn_; }
    uint32_t availableOutputChannels() const override { return availableOut_; }
    int32_t inputLatencyFrames() const override { return latencyIn_; }
    int32_t outputLatencyFrames() const override { return latencyOut_; }
    uint32_t latencyFrames() const override { return latencyIn_ >= 0 ? static_cast<uint32_t>(latencyIn_) : 0; }
    std::string backendName() const override { return "asio:" + driverName_; }
    bool needsReopen() const override { return reopen_.load(); }
    void serviceEvents() override {
        MSG msg;
        while (PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE)) {
            if (msg.message == WM_QUIT) reopen_ = true;
            else { TranslateMessage(&msg); DispatchMessageW(&msg); }
        }
        if (refreshLatency_.exchange(false)) readLatencies();
    }

private:
    void readLatencies() {
        int32_t li = -1, lo = -1;
        if (drv_->getLatencies(&li, &lo) == asio::kOK) { latencyIn_ = li >= 0 ? li : -1; latencyOut_ = lo >= 0 ? lo : -1; }
    }
    bool startDriver(std::string& err) {
        if (!drv_ || !buffersCreated_ || reopen_) { err = "ASIO requiere una nueva apertura"; return false; }
        framePosition_ = 0;
        if (drv_->start() != asio::kOK) { err = "ASIO start fallo"; return false; }
        started_ = true;
        return true;
    }
    static void onBufferSwitch(int32_t index, asio::Bool) {
        auto* s = g_asio.load(std::memory_order_acquire);
        if (!s || (index != 0 && index != 1)) return;
        const size_t n = static_cast<size_t>(s->bufSize_);
        const bool healthy = !s->reopen_.load(std::memory_order_relaxed);
        if (healthy && (s->cb_ || s->duplex_)) {
            for (uint32_t c = 0; c < s->nChannels_; ++c) {
                const void* src = s->infos_[c].buffers[index];
                for (size_t i = 0; i < n; ++i) s->input_[i * s->nChannels_ + c] = src ? readAsioSample(src, s->types_[c], i) : 0.0f;
            }
        }
        std::fill(s->output_.begin(), s->output_.end(), 0.0f);
        if (healthy) {
            if (s->duplex_) s->duplex_(s->input_.data(), s->output_.data(), n, s->nChannels_, s->nOutputs_, s->framePosition_);
            else if (s->cb_) s->cb_(s->input_.data(), n, s->nChannels_);
        }
        for (uint32_t c = 0; c < s->nOutputs_; ++c) {
            const uint32_t ch = s->nChannels_ + c;
            void* dst = s->infos_[ch].buffers[index];
            if (dst) for (size_t i = 0; i < n; ++i) writeAsioSample(dst, s->types_[ch], i, s->output_[i * s->nOutputs_ + c]);
        }
        s->framePosition_ += n;
        if (s->outputReady_) (void)s->drv_->outputReady();
    }
    static int32_t onMessage(int32_t selector, int32_t value, void*, double*) {
        switch (selector) {
            case asio::kSelectorSupported:
                return value == asio::kEngineVersion || value == asio::kResetRequest || value == asio::kBufferSizeChange ||
                       value == asio::kResyncRequest || value == asio::kLatenciesChanged || value == asio::kSupportsTimeInfo;
            case asio::kEngineVersion: return 2;
            case asio::kSupportsTimeInfo: return 0;
            case asio::kResetRequest: case asio::kBufferSizeChange: case asio::kResyncRequest:
                if (auto* s = g_asio.load()) { ++s->deviceXruns; s->reopen_ = true; } return 1;
            case asio::kLatenciesChanged:
                if (auto* s = g_asio.load()) s->refreshLatency_ = true; return 1;
            default: return 0;
        }
    }
    CaptureConfig cfg_;
    asio::IASIO* drv_ = nullptr;
    std::string driverName_;
    std::vector<asio::BufferInfo> infos_;
    std::vector<int32_t> types_;
    std::vector<float> input_, output_;
    asio::Callbacks cbs_ = {};
    CaptureCallback cb_;
    DuplexCallback duplex_;
    uint32_t sampleRate_ = 0, nChannels_ = 0, nOutputs_ = 0, availableIn_ = 0, availableOut_ = 0;
    int32_t bufSize_ = 0, latencyIn_ = -1, latencyOut_ = -1;
    uint64_t framePosition_ = 0;
    bool comInit_ = false, buffersCreated_ = false, started_ = false, outputReady_ = false;
    std::atomic<bool> reopen_{false}, refreshLatency_{false};
};

std::unique_ptr<ICapture> makeAsioCapture() { return std::make_unique<AsioCapture>(); }

// ---------------------------------------------------------------- enumeration
void enumerateWindowsDevices(JsonValue& root) {
    JsonValue devices = JsonValue::makeArray();
    CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    IMMDeviceEnumerator* en = nullptr;
    if (SUCCEEDED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, __uuidof(IMMDeviceEnumerator), reinterpret_cast<void**>(&en)))) {
        for (int flow = 0; flow < 2; ++flow) {
            IMMDeviceCollection* col = nullptr;
            if (FAILED(en->EnumAudioEndpoints(flow == 0 ? eRender : eCapture, DEVICE_STATE_ACTIVE, &col))) continue;
            UINT n = 0;
            col->GetCount(&n);
            for (UINT i = 0; i < n; ++i) {
                IMMDevice* d = nullptr;
                if (FAILED(col->Item(i, &d))) continue;
                JsonValue o = JsonValue::makeObject();
                LPWSTR id = nullptr;
                d->GetId(&id);
                o.set("backend", JsonValue::makeString("wasapi"));
                o.set("id", JsonValue::makeString(narrow(id)));
                o.set("flow", JsonValue::makeString(flow == 0 ? "render" : "capture"));
                o.set("physical", JsonValue::makeBool(true));
                IPropertyStore* ps = nullptr;
                if (SUCCEEDED(d->OpenPropertyStore(STGM_READ, &ps))) {
                    PROPVARIANT v;
                    PropVariantInit(&v);
                    if (SUCCEEDED(ps->GetValue(kPkeyFriendlyName, &v)) && v.vt == VT_LPWSTR) o.set("name", JsonValue::makeString(narrow(v.pwszVal)));
                    PropVariantClear(&v);
                    ps->Release();
                }
                IAudioClient* ac = nullptr;
                if (SUCCEEDED(d->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(&ac)))) {
                    WAVEFORMATEX* mf = nullptr;
                    if (SUCCEEDED(ac->GetMixFormat(&mf)) && mf) {
                        o.set("mixChannels", JsonValue::makeInt(mf->nChannels));
                        o.set("mixSampleRate", JsonValue::makeInt(static_cast<int64_t>(mf->nSamplesPerSec)));
                        for (int ex = 0; ex < 2; ++ex) {}
                        WAVEFORMATEXTENSIBLE w = {};
                        w.Format.wFormatTag = WAVE_FORMAT_EXTENSIBLE;
                        w.Format.nChannels = mf->nChannels;
                        w.Format.nSamplesPerSec = 48000;
                        w.Format.wBitsPerSample = 32;
                        w.Format.nBlockAlign = static_cast<WORD>(mf->nChannels * 4);
                        w.Format.nAvgBytesPerSec = w.Format.nBlockAlign * 48000;
                        w.Format.cbSize = 22;
                        w.Samples.wValidBitsPerSample = 24;
                        w.SubFormat = KSDATAFORMAT_SUBTYPE_PCM;
                        o.set("exclusive48k24in32", JsonValue::makeBool(ac->IsFormatSupported(AUDCLNT_SHAREMODE_EXCLUSIVE, &w.Format, nullptr) == S_OK));
                        CoTaskMemFree(mf);
                    }
                    REFERENCE_TIME def = 0, mn = 0;
                    if (SUCCEEDED(ac->GetDevicePeriod(&def, &mn))) {
                        o.set("defaultPeriodMs", JsonValue::makeNumber(def / 10000.0));
                        o.set("minPeriodMs", JsonValue::makeNumber(mn / 10000.0));
                    }
                    ac->Release();
                }
                CoTaskMemFree(id);
                d->Release();
                devices.push(std::move(o));
            }
            col->Release();
        }
        en->Release();
    }
    for (const auto& a : listAsioDrivers()) {
        JsonValue o = JsonValue::makeObject();
        o.set("backend", JsonValue::makeString("asio"));
        o.set("id", JsonValue::makeString(a.clsid));
        o.set("name", JsonValue::makeString(a.name));
        o.set("physical", JsonValue::makeBool(true));
        devices.push(std::move(o));
    }
    root.set("devices", std::move(devices));

    JsonValue midi = JsonValue::makeArray();
    for (UINT i = 0, n = midiInGetNumDevs(); i < n; ++i) {
        MIDIINCAPSW c;
        if (midiInGetDevCapsW(i, &c, sizeof(c)) == MMSYSERR_NOERROR) {
            JsonValue o = JsonValue::makeObject();
            o.set("direction", JsonValue::makeString("in")); o.set("index", JsonValue::makeInt(i)); o.set("name", JsonValue::makeString(narrow(c.szPname)));
            midi.push(std::move(o));
        }
    }
    for (UINT i = 0, n = midiOutGetNumDevs(); i < n; ++i) {
        MIDIOUTCAPSW c;
        if (midiOutGetDevCapsW(i, &c, sizeof(c)) == MMSYSERR_NOERROR) {
            JsonValue o = JsonValue::makeObject();
            o.set("direction", JsonValue::makeString("out")); o.set("index", JsonValue::makeInt(i)); o.set("name", JsonValue::makeString(narrow(c.szPname)));
            midi.push(std::move(o));
        }
    }
    root.set("midi", std::move(midi));

    enumerateCameras(root);
}

}  // namespace jmcsig
#endif  // _WIN32
