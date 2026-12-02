// Windows backends: WASAPI shared/exclusive (capture & full-duplex, event-driven, MMCSS "Pro Audio"),
// clean-room COM ASIO x64 (capture & FULL-DUPLEX BIDIRECTIONAL input+output with outputReady()),
// device enumeration (WASAPI endpoints, ASIO registry + capabilities, WinMM MIDI, Media Foundation cameras).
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
#include "ring.h"

#include <algorithm>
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

struct WasapiFmtInfo {
    uint32_t ch = 0, bits = 0, valid = 0, sampleRate = 0;
    bool isFloat = false;
};

static WasapiFmtInfo parseWaveFormat(const WAVEFORMATEX* fmt) {
    WasapiFmtInfo info;
    if (!fmt) return info;
    info.ch = fmt->nChannels;
    info.bits = fmt->wBitsPerSample;
    info.valid = info.bits;
    info.sampleRate = fmt->nSamplesPerSec;
    info.isFloat = fmt->wFormatTag == WAVE_FORMAT_IEEE_FLOAT;
    if (fmt->wFormatTag == WAVE_FORMAT_EXTENSIBLE) {
        const auto* ex = reinterpret_cast<const WAVEFORMATEXTENSIBLE*>(fmt);
        info.isFloat = IsEqualGUID(ex->SubFormat, KSDATAFORMAT_SUBTYPE_IEEE_FLOAT) != 0;
        if (ex->Samples.wValidBitsPerSample) info.valid = ex->Samples.wValidBitsPerSample;
    }
    return info;
}

static void convertFromWasapi(const BYTE* src, UINT32 frames, const WasapiFmtInfo& f, float* dst) {
    const size_t n = static_cast<size_t>(frames) * f.ch;
    if (f.isFloat && f.bits == 32) { std::memcpy(dst, src, n * 4); return; }
    if (f.bits == 16) { const auto* p = reinterpret_cast<const int16_t*>(src); for (size_t i = 0; i < n; ++i) dst[i] = p[i] / 32768.0f; return; }
    if (f.bits == 24) {
        for (size_t i = 0; i < n; ++i) {
            int32_t v = (src[i * 3] << 8) | (src[i * 3 + 1] << 16) | (static_cast<int32_t>(src[i * 3 + 2]) << 24);
            dst[i] = static_cast<float>(v) / 2147483648.0f;
        }
        return;
    }
    if (f.bits == 32) { const auto* p = reinterpret_cast<const int32_t*>(src); for (size_t i = 0; i < n; ++i) dst[i] = static_cast<float>(p[i]) / 2147483648.0f; return; }
    std::fill(dst, dst + n, 0.0f);
}

static void convertToWasapi(const float* src, UINT32 frames, const WasapiFmtInfo& f, BYTE* dst) {
    const size_t n = static_cast<size_t>(frames) * f.ch;
    if (f.isFloat && f.bits == 32) { std::memcpy(dst, src, n * 4); return; }
    if (f.bits == 16) {
        auto* p = reinterpret_cast<int16_t*>(dst);
        for (size_t i = 0; i < n; ++i) {
            float v = std::max(-1.0f, std::min(1.0f, src[i]));
            p[i] = static_cast<int16_t>(std::lrint(v * 32767.0f));
        }
        return;
    }
    if (f.bits == 24) {
        for (size_t i = 0; i < n; ++i) {
            float v = std::max(-1.0f, std::min(1.0f, src[i]));
            int32_t iv = static_cast<int32_t>(std::lrint(v * 8388607.0f));
            dst[i * 3]     = static_cast<BYTE>(iv & 0xFF);
            dst[i * 3 + 1] = static_cast<BYTE>((iv >> 8) & 0xFF);
            dst[i * 3 + 2] = static_cast<BYTE>((iv >> 16) & 0xFF);
        }
        return;
    }
    if (f.bits == 32) {
        auto* p = reinterpret_cast<int32_t*>(dst);
        for (size_t i = 0; i < n; ++i) {
            float v = std::max(-1.0f, std::min(1.0f, src[i]));
            p[i] = static_cast<int32_t>(std::llrint(static_cast<double>(v) * 2147483647.0));
        }
        return;
    }
    std::memset(dst, 0, n * (f.bits / 8));
}

static std::string getDeviceFriendlyName(IMMDevice* dev) {
    if (!dev) return "";
    IPropertyStore* ps = nullptr;
    std::string out;
    if (SUCCEEDED(dev->OpenPropertyStore(STGM_READ, &ps))) {
        PROPVARIANT v;
        PropVariantInit(&v);
        if (SUCCEEDED(ps->GetValue(kPkeyFriendlyName, &v)) && v.vt == VT_LPWSTR) out = narrow(v.pwszVal);
        PropVariantClear(&v);
        ps->Release();
    }
    return out;
}

// ---------------------------------------------------------------- WASAPI capture (legacy `record` command)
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
        fmtStore_ = fmtBuf;
        fmt_ = reinterpret_cast<WAVEFORMATEX*>(fmtStore_.data());
        finfo_ = parseWaveFormat(fmt_);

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
                    conv.resize(static_cast<size_t>(frames) * finfo_.ch);
                    if (fl & AUDCLNT_BUFFERFLAGS_SILENT) std::fill(conv.begin(), conv.end(), 0.0f);
                    else convertFromWasapi(data, frames, finfo_, conv.data());
                    cb(conv.data(), frames, finfo_.ch);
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
    uint32_t sampleRate() const override { return finfo_.sampleRate; }
    uint32_t channels() const override { return finfo_.ch; }
    uint32_t latencyFrames() const override { return bufferFrames_; }
    std::string backendName() const override { return cfg_.exclusive ? "wasapi-exclusive" : "wasapi-shared"; }

private:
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
    WasapiFmtInfo finfo_;
    uint32_t bufferFrames_ = 0;
    bool comInit_ = false;
    std::atomic<bool> running_{false};
    std::thread thread_;
};

std::unique_ptr<ICapture> makeWasapiCapture() { return std::make_unique<WasapiCapture>(); }

// ---------------------------------------------------------------- WASAPI FULL-DUPLEX (Capture + Render, explicit fallback)
class WasapiDuplex : public IDuplexAudio {
public:
    ~WasapiDuplex() override { stop(); cleanup(); }

    bool open(const DuplexConfig& cfg, DuplexInfo& outInfo, std::string& err) override {
        cfg_ = cfg;
        comInit_ = SUCCEEDED(CoInitializeEx(nullptr, COINIT_MULTITHREADED));
        IMMDeviceEnumerator* en = nullptr;
        if (FAILED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, __uuidof(IMMDeviceEnumerator), reinterpret_cast<void**>(&en)))) {
            err = "MMDeviceEnumerator fallo"; return false;
        }
        HRESULT hrIn = cfg.inputDeviceId.empty()
                           ? en->GetDefaultAudioEndpoint(eCapture, eConsole, &inDev_)
                           : en->GetDevice(widen(cfg.inputDeviceId).c_str(), &inDev_);
        HRESULT hrOut = cfg.outputDeviceId.empty()
                            ? en->GetDefaultAudioEndpoint(eRender, eConsole, &outDev_)
                            : en->GetDevice(widen(cfg.outputDeviceId).c_str(), &outDev_);
        en->Release();
        if (FAILED(hrIn) || !inDev_) { err = "Dispositivo WASAPI de entrada no encontrado: " + cfg.inputDeviceId; return false; }
        if (FAILED(hrOut) || !outDev_) { err = "Dispositivo WASAPI de salida no encontrado: " + cfg.outputDeviceId; return false; }

        if (!openEndpoint(inDev_, true, cfg, inClient_, inFmtStore_, inInfo_, inBufFrames_, inEvent_, err)) return false;
        if (!openEndpoint(outDev_, false, cfg, outClient_, outFmtStore_, outInfo_, outBufFrames_, outEvent_, err)) return false;

        if (FAILED(inClient_->GetService(__uuidof(IAudioCaptureClient), reinterpret_cast<void**>(&capture_)))) {
            err = "IAudioCaptureClient fallo"; return false;
        }
        if (FAILED(outClient_->GetService(__uuidof(IAudioRenderClient), reinterpret_cast<void**>(&render_)))) {
            err = "IAudioRenderClient fallo"; return false;
        }

        info_ = {};
        info_.backend = cfg.exclusive ? "wasapi-exclusive" : "wasapi-shared";
        info_.requestedDevice = cfg.inputDeviceId.empty() ? "default" : cfg.inputDeviceId;
        info_.openedDevice = getDeviceFriendlyName(inDev_);
        info_.openedOutputDevice = getDeviceFriendlyName(outDev_);
        info_.requestedSampleRate = cfg.sampleRate;
        info_.effectiveSampleRate = outInfo_.sampleRate;
        info_.requestedBuffer = cfg.bufferFrames;
        info_.effectiveBuffer = outBufFrames_;
        info_.minBuffer = std::min(inBufFrames_, outBufFrames_);
        info_.maxBuffer = std::max(inBufFrames_, outBufFrames_);
        info_.preferredBuffer = outBufFrames_;
        info_.inputChannels = inInfo_.ch;
        info_.outputChannels = outInfo_.ch;
        REFERENCE_TIME inLat = 0, outLat = 0;
        inClient_->GetStreamLatency(&inLat);
        outClient_->GetStreamLatency(&outLat);
        info_.inputLatencyFrames = static_cast<uint32_t>(std::llround((inLat / 10000000.0) * inInfo_.sampleRate)) + inBufFrames_;
        info_.outputLatencyFrames = static_cast<uint32_t>(std::llround((outLat / 10000000.0) * outInfo_.sampleRate)) + outBufFrames_;
        for (uint32_t c = 0; c < inInfo_.ch; ++c) info_.inputChannelNames.push_back("WASAPI In " + std::to_string(c + 1));
        for (uint32_t c = 0; c < outInfo_.ch; ++c) info_.outputChannelNames.push_back("WASAPI Out " + std::to_string(c + 1));
        if (inInfo_.sampleRate != outInfo_.sampleRate) {
            info_.discrepancyReason = "Frecuencia WASAPI captura (" + std::to_string(inInfo_.sampleRate) + " Hz) difiere de salida (" + std::to_string(outInfo_.sampleRate) + " Hz).";
        } else if (cfg.sampleRate != outInfo_.sampleRate) {
            info_.discrepancyReason = "WASAPI negocio " + std::to_string(outInfo_.sampleRate) + " Hz en lugar de " + std::to_string(cfg.sampleRate) + " Hz.";
        }
        inRing_ = std::make_unique<SpscRing>(std::max<size_t>(4096, static_cast<size_t>(inBufFrames_) * 8), inInfo_.ch);
        outInfo = info_;
        return true;
    }

    bool start(DuplexCallback cb, std::string& err) override {
        cb_ = std::move(cb);
        // Pre-fill initial render buffer with silence so Start() begins cleanly
        BYTE* pre = nullptr;
        if (SUCCEEDED(render_->GetBuffer(outBufFrames_, &pre)) && pre) {
            std::memset(pre, 0, static_cast<size_t>(outBufFrames_) * outInfo_.ch * (outInfo_.bits / 8));
            render_->ReleaseBuffer(outBufFrames_, AUDCLNT_BUFFERFLAGS_SILENT);
        }
        running_ = true;
        if (FAILED(inClient_->Start())) { running_ = false; err = "WASAPI capture Start fallo"; return false; }
        if (FAILED(outClient_->Start())) { inClient_->Stop(); running_ = false; err = "WASAPI render Start fallo"; return false; }

        capThread_ = std::thread([this] {
            DWORD task = 0;
            HANDLE mm = AvSetMmThreadCharacteristicsW(L"Pro Audio", &task);
            CoInitializeEx(nullptr, COINIT_MULTITHREADED);
            std::vector<float> conv(static_cast<size_t>(std::max<uint32_t>(inBufFrames_, 2048)) * inInfo_.ch, 0.0f);
            while (running_) {
                DWORD w = WaitForSingleObject(inEvent_, 200);
                if (w != WAIT_OBJECT_0) continue;
                UINT32 packet = 0;
                HRESULT hr = S_OK;
                while (running_ && SUCCEEDED(hr = capture_->GetNextPacketSize(&packet)) && packet > 0) {
                    BYTE* data = nullptr;
                    UINT32 frames = 0;
                    DWORD fl = 0;
                    hr = capture_->GetBuffer(&data, &frames, &fl, nullptr, nullptr);
                    if (hr == AUDCLNT_E_DEVICE_INVALIDATED) { disconnected = true; break; }
                    if (FAILED(hr)) break;
                    if (fl & AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY) ++deviceXruns;
                    size_t need = static_cast<size_t>(frames) * inInfo_.ch;
                    if (conv.size() < need) conv.resize(need);
                    if (fl & AUDCLNT_BUFFERFLAGS_SILENT) std::fill(conv.begin(), conv.begin() + need, 0.0f);
                    else convertFromWasapi(data, frames, inInfo_, conv.data());
                    size_t written = inRing_->write(conv.data(), frames);
                    if (written < frames) ++overruns;
                    capture_->ReleaseBuffer(frames);
                }
                if (hr == AUDCLNT_E_DEVICE_INVALIDATED) { disconnected = true; break; }
            }
            if (mm) AvRevertMmThreadCharacteristics(mm);
            CoUninitialize();
        });

        renThread_ = std::thread([this] {
            DWORD task = 0;
            HANDLE mm = AvSetMmThreadCharacteristicsW(L"Pro Audio", &task);
            CoInitializeEx(nullptr, COINIT_MULTITHREADED);
            std::vector<float> inTmp(static_cast<size_t>(std::max<uint32_t>(outBufFrames_, 2048)) * inInfo_.ch, 0.0f);
            std::vector<float> outTmp(static_cast<size_t>(std::max<uint32_t>(outBufFrames_, 2048)) * outInfo_.ch, 0.0f);
            while (running_) {
                DWORD w = WaitForSingleObject(outEvent_, 200);
                if (w != WAIT_OBJECT_0) continue;
                UINT32 avail = outBufFrames_;
                if (!cfg_.exclusive) {
                    UINT32 pad = 0;
                    HRESULT hrPad = outClient_->GetCurrentPadding(&pad);
                    if (hrPad == AUDCLNT_E_DEVICE_INVALIDATED) { disconnected = true; break; }
                    if (FAILED(hrPad)) continue;
                    avail = (pad < outBufFrames_) ? (outBufFrames_ - pad) : 0;
                }
                if (avail == 0) continue;
                BYTE* dst = nullptr;
                HRESULT hr = render_->GetBuffer(avail, &dst);
                if (hr == AUDCLNT_E_DEVICE_INVALIDATED) { disconnected = true; break; }
                if (FAILED(hr) || !dst) continue;
                size_t inNeed = static_cast<size_t>(avail) * inInfo_.ch;
                size_t outNeed = static_cast<size_t>(avail) * outInfo_.ch;
                if (inTmp.size() < inNeed) inTmp.resize(inNeed);
                if (outTmp.size() < outNeed) outTmp.resize(outNeed);
                size_t got = inRing_->read(inTmp.data(), avail);
                if (got < avail) {
                    std::fill(inTmp.begin() + got * inInfo_.ch, inTmp.begin() + inNeed, 0.0f);
                    if (got > 0) ++underruns;
                }
                if (cb_) cb_(inTmp.data(), outTmp.data(), avail, inInfo_.ch, outInfo_.ch);
                else std::fill(outTmp.begin(), outTmp.begin() + outNeed, 0.0f);
                convertToWasapi(outTmp.data(), avail, outInfo_, dst);
                render_->ReleaseBuffer(avail, 0);
            }
            if (mm) AvRevertMmThreadCharacteristics(mm);
            CoUninitialize();
        });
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
    const DuplexInfo& info() const override { return info_; }

private:
    static bool openEndpoint(IMMDevice* dev, bool isCapture, const DuplexConfig& cfg,
                             IAudioClient*& client, std::vector<uint8_t>& fmtStore,
                             WasapiFmtInfo& finfo, uint32_t& bufFrames, HANDLE& ev, std::string& err) {
        if (FAILED(dev->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(&client)))) {
            err = isCapture ? "IAudioClient::Activate (entrada) fallo" : "IAudioClient::Activate (salida) fallo";
            return false;
        }
        WAVEFORMATEX* mix = nullptr;
        client->GetMixFormat(&mix);
        std::vector<uint8_t> fmtBuf;
        WAVEFORMATEXTENSIBLE want = {};
        if (cfg.exclusive) {
            uint32_t ch = mix ? mix->nChannels : 2;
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
                want.SubFormat = c.isFloat ? KSDATAFORMAT_SUBTYPE_IEEE_FLOAT : KSDATAFORMAT_SUBTYPE_PCM;
                if (client->IsFormatSupported(AUDCLNT_SHAREMODE_EXCLUSIVE, &want.Format, nullptr) == S_OK) { ok = true; break; }
            }
            if (!ok) {
                err = isCapture ? "Entrada WASAPI no soporta formato exclusivo solicitado" : "Salida WASAPI no soporta formato exclusivo solicitado";
                if (mix) CoTaskMemFree(mix);
                return false;
            }
            fmtBuf.assign(reinterpret_cast<uint8_t*>(&want), reinterpret_cast<uint8_t*>(&want) + sizeof(want));
        } else {
            if (!mix) { err = "GetMixFormat fallo"; return false; }
            fmtBuf.assign(reinterpret_cast<uint8_t*>(mix), reinterpret_cast<uint8_t*>(mix) + sizeof(WAVEFORMATEX) + mix->cbSize);
        }
        if (mix) CoTaskMemFree(mix);
        fmtStore = fmtBuf;
        auto* fmt = reinterpret_cast<WAVEFORMATEX*>(fmtStore.data());
        finfo = parseWaveFormat(fmt);

        REFERENCE_TIME defP = 0, minP = 0;
        client->GetDevicePeriod(&defP, &minP);
        REFERENCE_TIME reqP = static_cast<REFERENCE_TIME>(10000000.0 * cfg.bufferFrames / std::max<uint32_t>(8000, fmt->nSamplesPerSec));
        REFERENCE_TIME period = cfg.exclusive ? std::max<REFERENCE_TIME>(minP, reqP) : defP;
        DWORD flags = AUDCLNT_STREAMFLAGS_EVENTCALLBACK;
        HRESULT hr = client->Initialize(cfg.exclusive ? AUDCLNT_SHAREMODE_EXCLUSIVE : AUDCLNT_SHAREMODE_SHARED, flags, period, cfg.exclusive ? period : 0, fmt, nullptr);
        if (hr == AUDCLNT_E_BUFFER_SIZE_NOT_ALIGNED && cfg.exclusive) {
            UINT32 fr = 0;
            client->GetBufferSize(&fr);
            safeRelease(client);
            dev->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(&client));
            period = static_cast<REFERENCE_TIME>(10000000.0 * fr / fmt->nSamplesPerSec + 0.5);
            hr = client->Initialize(AUDCLNT_SHAREMODE_EXCLUSIVE, flags, period, period, fmt, nullptr);
        }
        if (FAILED(hr)) {
            char b[128];
            std::snprintf(b, sizeof(b), "WASAPI %s Initialize fallo (0x%08lX)", isCapture ? "entrada" : "salida", static_cast<unsigned long>(hr));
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

    void cleanup() {
        safeRelease(capture_);
        safeRelease(render_);
        safeRelease(inClient_);
        safeRelease(outClient_);
        safeRelease(inDev_);
        safeRelease(outDev_);
        if (inEvent_) { CloseHandle(inEvent_); inEvent_ = nullptr; }
        if (outEvent_) { CloseHandle(outEvent_); outEvent_ = nullptr; }
        if (comInit_) { CoUninitialize(); comInit_ = false; }
    }

    DuplexConfig cfg_;
    DuplexInfo info_;
    IMMDevice* inDev_ = nullptr;
    IMMDevice* outDev_ = nullptr;
    IAudioClient* inClient_ = nullptr;
    IAudioClient* outClient_ = nullptr;
    IAudioCaptureClient* capture_ = nullptr;
    IAudioRenderClient* render_ = nullptr;
    HANDLE inEvent_ = nullptr;
    HANDLE outEvent_ = nullptr;
    std::vector<uint8_t> inFmtStore_, outFmtStore_;
    WasapiFmtInfo inInfo_, outInfo_;
    uint32_t inBufFrames_ = 0, outBufFrames_ = 0;
    std::unique_ptr<SpscRing> inRing_;
    DuplexCallback cb_;
    bool comInit_ = false;
    std::atomic<bool> running_{false};
    std::thread capThread_, renThread_;
};

std::unique_ptr<IDuplexAudio> makeWasapiDuplex() { return std::make_unique<WasapiDuplex>(); }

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

static inline void readAsioChannel(const void* src, int32_t type, size_t frames, size_t ch, size_t stride, float* dst, std::atomic<uint64_t>& xruns) {
    switch (type) {
        case asio::kInt16LSB: { const auto* p = static_cast<const int16_t*>(src); for (size_t i = 0; i < frames; ++i) dst[i * stride + ch] = p[i] / 32768.0f; break; }
        case asio::kInt24LSB: { const auto* p = static_cast<const uint8_t*>(src); for (size_t i = 0; i < frames; ++i) { int32_t v = (p[i * 3] << 8) | (p[i * 3 + 1] << 16) | (static_cast<int32_t>(p[i * 3 + 2]) << 24); dst[i * stride + ch] = static_cast<float>(v) / 2147483648.0f; } break; }
        case asio::kInt32LSB: { const auto* p = static_cast<const int32_t*>(src); for (size_t i = 0; i < frames; ++i) dst[i * stride + ch] = static_cast<float>(p[i]) / 2147483648.0f; break; }
        case asio::kFloat32LSB: { const auto* p = static_cast<const float*>(src); for (size_t i = 0; i < frames; ++i) dst[i * stride + ch] = p[i]; break; }
        case asio::kFloat64LSB: { const auto* p = static_cast<const double*>(src); for (size_t i = 0; i < frames; ++i) dst[i * stride + ch] = static_cast<float>(p[i]); break; }
        default: for (size_t i = 0; i < frames; ++i) dst[i * stride + ch] = 0.0f; ++xruns; break;
    }
}

static inline void writeAsioChannel(void* dst, int32_t type, size_t frames, size_t ch, size_t stride, const float* src) {
    switch (type) {
        case asio::kInt16LSB: {
            auto* p = static_cast<int16_t*>(dst);
            for (size_t i = 0; i < frames; ++i) {
                float v = std::max(-1.0f, std::min(1.0f, src[i * stride + ch]));
                p[i] = static_cast<int16_t>(std::lrint(v * 32767.0f));
            }
            break;
        }
        case asio::kInt24LSB: {
            auto* p = static_cast<uint8_t*>(dst);
            for (size_t i = 0; i < frames; ++i) {
                float v = std::max(-1.0f, std::min(1.0f, src[i * stride + ch]));
                int32_t iv = static_cast<int32_t>(std::lrint(v * 8388607.0f));
                p[i * 3]     = static_cast<uint8_t>(iv & 0xFF);
                p[i * 3 + 1] = static_cast<uint8_t>((iv >> 8) & 0xFF);
                p[i * 3 + 2] = static_cast<uint8_t>((iv >> 16) & 0xFF);
            }
            break;
        }
        case asio::kInt32LSB: {
            auto* p = static_cast<int32_t*>(dst);
            for (size_t i = 0; i < frames; ++i) {
                float v = std::max(-1.0f, std::min(1.0f, src[i * stride + ch]));
                p[i] = static_cast<int32_t>(std::llrint(static_cast<double>(v) * 2147483647.0));
            }
            break;
        }
        case asio::kFloat32LSB: {
            auto* p = static_cast<float*>(dst);
            for (size_t i = 0; i < frames; ++i) p[i] = src[i * stride + ch];
            break;
        }
        case asio::kFloat64LSB: {
            auto* p = static_cast<double*>(dst);
            for (size_t i = 0; i < frames; ++i) p[i] = static_cast<double>(src[i * stride + ch]);
            break;
        }
        default: break;
    }
}

// ---------------------------------------------------------------- ASIO capture (legacy `record` command)
class AsioCapture;
static AsioCapture* g_asio = nullptr;

class AsioCapture : public ICapture {
public:
    ~AsioCapture() override { stop(); if (drv_) { drv_->disposeBuffers(); drv_->Release(); drv_ = nullptr; } g_asio = nullptr; if (comInit_) CoUninitialize(); }

    bool open(const CaptureConfig& cfg, std::string& err) override {
        cfg_ = cfg;
        comInit_ = SUCCEEDED(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED));
        std::string clsid;
        for (const auto& d : listAsioDrivers())
            if (cfg.deviceId.empty() || d.clsid == cfg.deviceId || d.name == cfg.deviceId) { clsid = d.clsid; driverName_ = d.name; break; }
        if (clsid.empty()) { err = "No hay drivers ASIO de 64 bits registrados"; return false; }
        drv_ = loadAsioDriver(clsid);
        if (!drv_) { err = "No se pudo instanciar el driver ASIO " + driverName_; return false; }
        if (!drv_->init(GetDesktopWindow())) { char m[128] = {}; drv_->getErrorMessage(m); err = std::string("ASIO init fallo: ") + m; return false; }
        int32_t nIn = 0, nOut = 0;
        drv_->getChannels(&nIn, &nOut);
        if (cfg.sampleRate && drv_->canSampleRate(cfg.sampleRate) == asio::kOK) drv_->setSampleRate(cfg.sampleRate);
        double sr = 0;
        drv_->getSampleRate(&sr);
        sampleRate_ = static_cast<uint32_t>(sr);
        int32_t mn = 64, mx = 2048, pref = 256, gran = 0;
        drv_->getBufferSize(&mn, &mx, &pref, &gran);
        bufSize_ = pref;
        if (cfg.bufferFrames >= static_cast<uint32_t>(mn) && cfg.bufferFrames <= static_cast<uint32_t>(mx) && cfg.bufferFrames > 0) {
            if (gran <= 0 || (cfg.bufferFrames - mn) % gran == 0 || gran == -1) bufSize_ = static_cast<int32_t>(cfg.bufferFrames);
        }
        nChannels_ = cfg.channels ? std::min<uint32_t>(cfg.channels, static_cast<uint32_t>(nIn)) : static_cast<uint32_t>(nIn);
        infos_.resize(nChannels_);
        types_.resize(nChannels_);
        for (uint32_t i = 0; i < nChannels_; ++i) {
            infos_[i].isInput = 1; infos_[i].channelNum = static_cast<int32_t>(i);
            asio::ChannelInfo ci = {}; ci.channel = static_cast<int32_t>(i); ci.isInput = 1;
            drv_->getChannelInfo(&ci);
            types_[i] = ci.type;
        }
        cbs_.bufferSwitch = &AsioCapture::onBufferSwitch;
        cbs_.sampleRateDidChange = [](double) {};
        cbs_.asioMessage = &AsioCapture::onMessage;
        cbs_.bufferSwitchTimeInfo = [](void*, int32_t idx, asio::Bool direct) -> void* { AsioCapture::onBufferSwitch(idx, direct); return nullptr; };
        g_asio = this;
        asio::Error e = drv_->createBuffers(infos_.data(), static_cast<int32_t>(nChannels_), bufSize_, &cbs_);
        if (e != asio::kOK) { err = "ASIO createBuffers fallo"; return false; }
        int32_t li = 0, lo = 0;
        drv_->getLatencies(&li, &lo);
        latency_ = static_cast<uint32_t>(li);
        mix_.assign(static_cast<size_t>(bufSize_) * nChannels_, 0.0f);
        return true;
    }
    bool start(CaptureCallback cb, std::string& err) override {
        cb_ = std::move(cb);
        if (drv_->start() != asio::kOK) { err = "ASIO start fallo"; return false; }
        return true;
    }
    void stop() override { if (drv_) drv_->stop(); }
    uint32_t sampleRate() const override { return sampleRate_; }
    uint32_t channels() const override { return nChannels_; }
    uint32_t latencyFrames() const override { return latency_ + static_cast<uint32_t>(bufSize_); }
    std::string backendName() const override { return "asio:" + driverName_; }

private:
    static void onBufferSwitch(int32_t index, asio::Bool) {
        AsioCapture* s = g_asio;
        if (!s || !s->cb_) return;
        const size_t n = static_cast<size_t>(s->bufSize_);
        for (uint32_t c = 0; c < s->nChannels_; ++c) {
            readAsioChannel(s->infos_[c].buffers[index ? 1 : 0], s->types_[c], n, c, s->nChannels_, s->mix_.data(), s->deviceXruns);
        }
        s->cb_(s->mix_.data(), n, s->nChannels_);
    }
    static int32_t onMessage(int32_t selector, int32_t value, void*, double*) {
        switch (selector) {
            case asio::kSelectorSupported: return (value == asio::kEngineVersion || value == asio::kResetRequest || value == asio::kSupportsTimeInfo) ? 1 : 0;
            case asio::kEngineVersion: return 2;
            case asio::kSupportsTimeInfo: return 0;
            case asio::kResetRequest: if (g_asio) ++g_asio->deviceXruns; return 1;
            default: return 0;
        }
    }
    CaptureConfig cfg_;
    asio::IASIO* drv_ = nullptr;
    std::string driverName_;
    std::vector<asio::BufferInfo> infos_;
    std::vector<int32_t> types_;
    std::vector<float> mix_;
    asio::Callbacks cbs_ = {};
    CaptureCallback cb_;
    uint32_t sampleRate_ = 0, nChannels_ = 0, latency_ = 0;
    int32_t bufSize_ = 0;
    bool comInit_ = false;
};

std::unique_ptr<ICapture> makeAsioCapture() { return std::make_unique<AsioCapture>(); }

// ---------------------------------------------------------------- ASIO FULL-DUPLEX BIDIRECTIONAL (Inputs + Outputs + outputReady)
class AsioDuplex;
static AsioDuplex* g_asioDuplex = nullptr;

class AsioDuplex : public IDuplexAudio {
public:
    ~AsioDuplex() override {
        stop();
        if (drv_) {
            drv_->disposeBuffers();
            drv_->Release();
            drv_ = nullptr;
        }
        if (g_asioDuplex == this) g_asioDuplex = nullptr;
        if (comInit_) { CoUninitialize(); comInit_ = false; }
    }

    bool open(const DuplexConfig& cfg, DuplexInfo& outInfo, std::string& err) override {
        cfg_ = cfg;
        comInit_ = SUCCEEDED(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED));
        const auto drivers = listAsioDrivers();
        if (drivers.empty()) { err = "No hay drivers ASIO de 64 bits registrados en HKLM\\SOFTWARE\\ASIO"; return false; }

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
                err = "Driver ASIO solicitado no encontrado: " + cfg.inputDeviceId + " (sin fallback silencioso).";
                return false;
            }
        }

        drv_ = loadAsioDriver(clsid);
        if (!drv_) { err = "No se pudo instanciar COM ASIO para " + name + " (" + clsid + ")"; return false; }
        if (!drv_->init(GetDesktopWindow())) {
            char m[128] = {};
            drv_->getErrorMessage(m);
            err = std::string("ASIO init fallo para ") + name + ": " + (m[0] ? m : "dispositivo desconectado u ocupado");
            return false;
        }

        int32_t rawIn = 0, rawOut = 0;
        if (drv_->getChannels(&rawIn, &rawOut) != asio::kOK || rawOut <= 0) {
            err = "ASIO getChannels invalido para " + name + " (in=" + std::to_string(rawIn) + ", out=" + std::to_string(rawOut) + ")";
            return false;
        }

        std::string discrepancy;
        if (cfg.sampleRate > 0) {
            if (drv_->canSampleRate(cfg.sampleRate) == asio::kOK) {
                drv_->setSampleRate(cfg.sampleRate);
            } else {
                discrepancy += "Sample rate " + std::to_string(cfg.sampleRate) + " Hz no soportado por " + name + ". ";
            }
        }
        double sr = 48000.0;
        drv_->getSampleRate(&sr);
        uint32_t effSr = static_cast<uint32_t>(std::llround(sr > 0 ? sr : 48000.0));

        int32_t mn = 64, mx = 2048, pref = 256, gran = 0;
        drv_->getBufferSize(&mn, &mx, &pref, &gran);
        bufSize_ = pref > 0 ? pref : 256;
        if (cfg.bufferFrames > 0) {
            int32_t req = static_cast<int32_t>(cfg.bufferFrames);
            if (req >= mn && req <= mx) {
                if (gran == -1) {
                    // Power-of-two buffer sizes
                    bool isPow2 = (req & (req - 1)) == 0;
                    if (isPow2) bufSize_ = req;
                } else if (gran == 0) {
                    if (req == mn || req == mx || req == pref) bufSize_ = req;
                } else if (((req - mn) % gran) == 0) {
                    bufSize_ = req;
                }
            }
            if (bufSize_ != req) {
                discrepancy += "Buffer efectivo ASIO=" + std::to_string(bufSize_) + " smp (solicitado " + std::to_string(req) + "; rango " + std::to_string(mn) + ".." + std::to_string(mx) + "). ";
            }
        }

        nIn_ = std::min<uint32_t>(static_cast<uint32_t>(std::max<int32_t>(0, rawIn)), cfg.maxInputChannels ? cfg.maxInputChannels : 32u);
        nOut_ = std::min<uint32_t>(static_cast<uint32_t>(std::max<int32_t>(0, rawOut)), cfg.maxOutputChannels ? cfg.maxOutputChannels : 16u);
        const uint32_t totalBufs = nIn_ + nOut_;
        infos_.assign(totalBufs, asio::BufferInfo{});
        inTypes_.assign(nIn_, asio::kInt32LSB);
        outTypes_.assign(nOut_, asio::kInt32LSB);

        info_ = {};
        info_.backend = "asio";
        info_.requestedDevice = cfg.inputDeviceId.empty() ? name : cfg.inputDeviceId;
        info_.openedDevice = name;
        info_.openedOutputDevice = name;
        info_.requestedSampleRate = cfg.sampleRate;
        info_.effectiveSampleRate = effSr;
        info_.requestedBuffer = cfg.bufferFrames;
        info_.effectiveBuffer = static_cast<uint32_t>(bufSize_);
        info_.minBuffer = static_cast<uint32_t>(std::max<int32_t>(1, mn));
        info_.maxBuffer = static_cast<uint32_t>(std::max<int32_t>(1, mx));
        info_.preferredBuffer = static_cast<uint32_t>(std::max<int32_t>(1, pref));
        info_.bufferGranularity = gran;
        info_.inputChannels = nIn_;
        info_.outputChannels = nOut_;
        info_.discrepancyReason = discrepancy;

        for (uint32_t i = 0; i < nIn_; ++i) {
            infos_[i].isInput = 1;
            infos_[i].channelNum = static_cast<int32_t>(i);
            asio::ChannelInfo ci = {};
            ci.channel = static_cast<int32_t>(i);
            ci.isInput = 1;
            drv_->getChannelInfo(&ci);
            inTypes_[i] = ci.type;
            info_.inputChannelNames.push_back(ci.name[0] ? std::string(ci.name) : ("ASIO In " + std::to_string(i + 1)));
        }
        for (uint32_t o = 0; o < nOut_; ++o) {
            infos_[nIn_ + o].isInput = 0;
            infos_[nIn_ + o].channelNum = static_cast<int32_t>(o);
            asio::ChannelInfo ci = {};
            ci.channel = static_cast<int32_t>(o);
            ci.isInput = 0;
            drv_->getChannelInfo(&ci);
            outTypes_[o] = ci.type;
            info_.outputChannelNames.push_back(ci.name[0] ? std::string(ci.name) : ("ASIO Out " + std::to_string(o + 1)));
        }

        // Preallocate interleaved working buffers ONCE outside the real-time callback
        inInterleaved_.assign(static_cast<size_t>(bufSize_) * std::max<uint32_t>(1, nIn_), 0.0f);
        outInterleaved_.assign(static_cast<size_t>(bufSize_) * std::max<uint32_t>(1, nOut_), 0.0f);

        cbs_.bufferSwitch = &AsioDuplex::onBufferSwitch;
        cbs_.sampleRateDidChange = [](double) {};
        cbs_.asioMessage = &AsioDuplex::onMessage;
        cbs_.bufferSwitchTimeInfo = &AsioDuplex::onBufferSwitchTimeInfo;
        g_asioDuplex = this;
        supportsHardwareTimeInfo.store(true, std::memory_order_relaxed);
        absSamplePos.store(0, std::memory_order_relaxed);
        clockEpoch.fetch_add(1, std::memory_order_relaxed);
        clockDiscontinuities.store(0, std::memory_order_relaxed);

        asio::Error e = drv_->createBuffers(infos_.data(), static_cast<int32_t>(totalBufs), bufSize_, &cbs_);
        if (e != asio::kOK) {
            char m[128] = {};
            drv_->getErrorMessage(m);
            err = std::string("ASIO createBuffers full-duplex fallo: ") + (m[0] ? m : std::to_string(e));
            return false;
        }
        int32_t li = 0, lo = 0;
        drv_->getLatencies(&li, &lo);
        info_.inputLatencyFrames = static_cast<uint32_t>(std::max<int32_t>(0, li));
        info_.outputLatencyFrames = static_cast<uint32_t>(std::max<int32_t>(0, lo));
        outInfo = info_;
        return true;
    }

    bool start(DuplexCallback cb, std::string& err) override {
        cb_ = std::move(cb);
        running_ = true;
        absSamplePos.store(0, std::memory_order_relaxed);
        clockEpoch.fetch_add(1, std::memory_order_relaxed);
        if (drv_->start() != asio::kOK) {
            running_ = false;
            char m[128] = {};
            drv_->getErrorMessage(m);
            err = std::string("ASIO start full-duplex fallo: ") + (m[0] ? m : "error");
            return false;
        }
        return true;
    }

    void stop() override {
        if (running_.exchange(false) && drv_) {
            drv_->stop();
        }
    }

    const DuplexInfo& info() const override { return info_; }

private:
    static void* onBufferSwitchTimeInfo(void*, int32_t index, asio::Bool direct) {
        AsioDuplex::onBufferSwitch(index, direct);
        return nullptr;
    }

    static void onBufferSwitch(int32_t index, asio::Bool) {
        AsioDuplex* s = g_asioDuplex;
        if (!s || !s->running_.load(std::memory_order_acquire)) return;
        const size_t frames = static_cast<size_t>(s->bufSize_);
        const int bufIdx = index ? 1 : 0;

        // Track monotonic 64-bit hardware sample position & detect clock discontinuities
        const uint64_t prevPos = s->absSamplePos.load(std::memory_order_relaxed);
        uint64_t nextPos = prevPos + frames;
        if (s->drv_) {
            struct AsioInt64 { uint32_t hi; uint32_t lo; };
            AsioInt64 sp = {0, 0};
            AsioInt64 ts = {0, 0};
            if (s->drv_->getSamplePosition(&sp, &ts) == asio::kOK) {
                const uint64_t hwPos = (static_cast<uint64_t>(sp.hi) << 32) | static_cast<uint64_t>(sp.lo);
                if (hwPos > prevPos) {
                    const uint64_t delta = hwPos - prevPos;
                    if (prevPos > 0 && (delta > frames * 4 || delta == 0)) {
                        s->clockDiscontinuities.fetch_add(1, std::memory_order_relaxed);
                    }
                    nextPos = hwPos;
                }
            }
        }
        s->absSamplePos.store(nextPos, std::memory_order_release);

        for (uint32_t c = 0; c < s->nIn_; ++c) {
            readAsioChannel(s->infos_[c].buffers[bufIdx], s->inTypes_[c], frames, c, s->nIn_, s->inInterleaved_.data(), s->deviceXruns);
        }

        if (s->cb_) {
            s->cb_(s->inInterleaved_.data(), s->outInterleaved_.data(), frames, s->nIn_, s->nOut_);
        } else {
            std::memset(s->outInterleaved_.data(), 0, frames * s->nOut_ * sizeof(float));
        }

        for (uint32_t o = 0; o < s->nOut_; ++o) {
            writeAsioChannel(s->infos_[s->nIn_ + o].buffers[bufIdx], s->outTypes_[o], frames, o, s->nOut_, s->outInterleaved_.data());
        }

        if (s->drv_) s->drv_->outputReady();
    }

    static int32_t onMessage(int32_t selector, int32_t value, void*, double*) {
        switch (selector) {
            case asio::kSelectorSupported:
                return (value == asio::kEngineVersion || value == asio::kResetRequest ||
                        value == asio::kResyncRequest || value == asio::kBufferSizeChange ||
                        value == asio::kLatenciesChanged || value == asio::kSupportsTimeInfo)
                           ? 1
                           : 0;
            case asio::kEngineVersion: return 2;
            case asio::kSupportsTimeInfo: return 1;
            case asio::kResetRequest:
                if (g_asioDuplex) {
                    ++g_asioDuplex->deviceXruns;
                    g_asioDuplex->clockEpoch.fetch_add(1, std::memory_order_relaxed);
                    g_asioDuplex->clockDiscontinuities.fetch_add(1, std::memory_order_relaxed);
                    g_asioDuplex->lastAsioSelector.store(asio::kResetRequest, std::memory_order_relaxed);
                    g_asioDuplex->resetRequested.store(true, std::memory_order_release);
                }
                return 1;
            case asio::kResyncRequest:
                if (g_asioDuplex) {
                    ++g_asioDuplex->deviceXruns;
                    g_asioDuplex->clockEpoch.fetch_add(1, std::memory_order_relaxed);
                    g_asioDuplex->clockDiscontinuities.fetch_add(1, std::memory_order_relaxed);
                    g_asioDuplex->lastAsioSelector.store(asio::kResyncRequest, std::memory_order_relaxed);
                    g_asioDuplex->resyncRequested.store(true, std::memory_order_release);
                }
                return 1;
            case asio::kBufferSizeChange:
                if (g_asioDuplex) {
                    g_asioDuplex->clockEpoch.fetch_add(1, std::memory_order_relaxed);
                    g_asioDuplex->lastAsioSelector.store(asio::kBufferSizeChange, std::memory_order_relaxed);
                    g_asioDuplex->bufferSizeChanged.store(true, std::memory_order_release);
                }
                return 1;
            case asio::kLatenciesChanged:
                if (g_asioDuplex) {
                    g_asioDuplex->lastAsioSelector.store(asio::kLatenciesChanged, std::memory_order_relaxed);
                    g_asioDuplex->latenciesChanged.store(true, std::memory_order_release);
                }
                return 1;
            default: return 0;
        }
    }

    DuplexConfig cfg_;
    DuplexInfo info_;
    asio::IASIO* drv_ = nullptr;
    std::vector<asio::BufferInfo> infos_;
    std::vector<int32_t> inTypes_, outTypes_;
    std::vector<float> inInterleaved_, outInterleaved_;
    asio::Callbacks cbs_ = {};
    DuplexCallback cb_;
    uint32_t nIn_ = 0, nOut_ = 0;
    int32_t bufSize_ = 0;
    bool comInit_ = false;
    std::atomic<bool> running_{false};
};

std::unique_ptr<IDuplexAudio> makeAsioDuplex() { return std::make_unique<AsioDuplex>(); }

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
                o.set("name", JsonValue::makeString(getDeviceFriendlyName(d)));
                IAudioClient* ac = nullptr;
                if (SUCCEEDED(d->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(&ac)))) {
                    WAVEFORMATEX* mf = nullptr;
                    if (SUCCEEDED(ac->GetMixFormat(&mf)) && mf) {
                        o.set("mixChannels", JsonValue::makeInt(mf->nChannels));
                        o.set("mixSampleRate", JsonValue::makeInt(static_cast<int64_t>(mf->nSamplesPerSec)));
                        if (flow == 0) o.set("outputChannels", JsonValue::makeInt(mf->nChannels));
                        else o.set("inputChannels", JsonValue::makeInt(mf->nChannels));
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
        o.set("flow", JsonValue::makeString("duplex"));
        o.set("fullDuplex", JsonValue::makeBool(true));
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
