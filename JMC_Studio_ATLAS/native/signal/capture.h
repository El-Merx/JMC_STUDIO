#pragma once
// JMC SIGNAL CORE - capture abstraction shared by synthetic (test), WASAPI and ASIO backends.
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
    // Zero preserves capture-only legacy behavior. Duplex uses one device for both directions.
    uint32_t outputChannels = 0;
    uint32_t outputFirst = 0;
};

using CaptureCallback = std::function<void(const float* interleaved, size_t frames, size_t channels)>;
using DuplexCallback = std::function<void(const float* input, float* output, size_t frames, size_t inChannels, size_t outChannels, uint64_t framePosition)>;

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
    virtual uint32_t bufferFrames() const { return 0; }
    virtual uint32_t outputChannels() const { return 0; }
    virtual uint32_t availableInputChannels() const { return channels(); }
    virtual uint32_t availableOutputChannels() const { return 0; }
    virtual int32_t inputLatencyFrames() const { return -1; }
    virtual int32_t outputLatencyFrames() const { return -1; }
    virtual bool startDuplex(DuplexCallback, std::string& err) { err = "Backend sin salida nativa bidireccional"; return false; }
    virtual bool needsReopen() const { return false; }
    virtual void serviceEvents() {}
    std::atomic<uint64_t> deviceXruns{0};
};

#if defined(_WIN32)
std::unique_ptr<ICapture> makeWasapiCapture();
std::unique_ptr<ICapture> makeAsioCapture();
void enumerateWindowsDevices(jmc::JsonValue& root);
void enumerateCameras(jmc::JsonValue& root);
#endif

}  // namespace jmcsig
