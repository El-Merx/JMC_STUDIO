#pragma once
// JMC SIGNAL CORE - capture & full-duplex audio abstractions shared by synthetic (test), WASAPI and ASIO backends.
#include <atomic>
#include <cstdint>
#include <functional>
#include <memory>
#include <string>
#include <vector>
#include "../vst3/common/json_min.h"

namespace jmcsig {

struct CaptureConfig {
    std::string deviceId;      // backend specific; empty = default
    uint32_t sampleRate = 48000;
    uint32_t channels = 2;     // requested channels (0 = native max)
    uint32_t bufferFrames = 256;
    bool exclusive = false;
};

using CaptureCallback = std::function<void(const float* interleaved, size_t frames, size_t channels)>;

class ICapture {
public:
    virtual ~ICapture() = default;
    virtual bool open(const CaptureConfig& cfg, std::string& err) = 0;
    virtual bool start(CaptureCallback cb, std::string& err) = 0;
    virtual void stop() = 0;
    virtual uint32_t sampleRate() const = 0;
    virtual uint32_t channels() const = 0;
    virtual uint32_t latencyFrames() const = 0;
    virtual std::string backendName() const = 0;
    std::atomic<uint64_t> deviceXruns{0};
};

// ---------------- Full-Duplex Bidirectional Audio Core (ASIO / WASAPI / Synthetic) ----------------
struct DuplexConfig {
    std::string inputDeviceId;   // ASIO CLSID/name or WASAPI capture endpoint ID; empty = default
    std::string outputDeviceId;  // WASAPI render endpoint ID (ASIO uses same driver for full-duplex)
    uint32_t sampleRate = 48000;
    uint32_t bufferFrames = 128;
    uint32_t maxInputChannels = 0;   // 0 = open all available physical inputs (up to 32)
    uint32_t maxOutputChannels = 0;  // 0 = open available physical outputs (up to 16)
    bool exclusive = false;
};

struct DuplexInfo {
    std::string backend;             // "asio", "wasapi-exclusive", "wasapi-shared", "synthetic"
    std::string requestedDevice;
    std::string openedDevice;
    std::string openedOutputDevice;
    uint32_t requestedSampleRate = 48000;
    uint32_t effectiveSampleRate = 48000;
    uint32_t requestedBuffer = 128;
    uint32_t effectiveBuffer = 128;
    uint32_t minBuffer = 64;
    uint32_t maxBuffer = 1024;
    uint32_t preferredBuffer = 128;
    int32_t bufferGranularity = 0;
    uint32_t inputChannels = 0;
    uint32_t outputChannels = 0;
    uint32_t inputLatencyFrames = 0;
    uint32_t outputLatencyFrames = 0;
    std::vector<std::string> inputChannelNames;
    std::vector<std::string> outputChannelNames;
    std::string discrepancyReason;
};

// Real-time full-duplex callback:
//   inInterleaved:  [frames * nIn]
//   outInterleaved: [frames * nOut] (must be filled by callback)
using DuplexCallback = std::function<void(const float* inInterleaved, float* outInterleaved, size_t frames, size_t nIn, size_t nOut)>;

class IDuplexAudio {
public:
    virtual ~IDuplexAudio() = default;
    virtual bool open(const DuplexConfig& cfg, DuplexInfo& info, std::string& err) = 0;
    virtual bool start(DuplexCallback cb, std::string& err) = 0;
    virtual void stop() = 0;
    virtual const DuplexInfo& info() const = 0;
    std::atomic<uint64_t> deviceXruns{0};
    std::atomic<uint64_t> underruns{0};
    std::atomic<uint64_t> overruns{0};
    std::atomic<bool> disconnected{false};
    std::atomic<bool> resetRequested{false};
    std::atomic<bool> bufferSizeChanged{false};
    std::atomic<bool> resyncRequested{false};
    std::atomic<bool> latenciesChanged{false};
    std::atomic<int32_t> lastAsioSelector{0};
    std::atomic<uint64_t> absSamplePos{0};
    std::atomic<uint32_t> clockEpoch{1};
    std::atomic<uint64_t> clockDiscontinuities{0};
    std::atomic<bool> supportsHardwareTimeInfo{false};
};

#if defined(_WIN32)
std::unique_ptr<ICapture> makeWasapiCapture();
std::unique_ptr<ICapture> makeAsioCapture();
std::unique_ptr<IDuplexAudio> makeAsioDuplex();
std::unique_ptr<IDuplexAudio> makeWasapiDuplex();
void enumerateWindowsDevices(jmc::JsonValue& root);
void enumerateCameras(jmc::JsonValue& root);
#endif

}  // namespace jmcsig
