#pragma once
/**
 * JMC Studio ATLAS 4.0 — Real Physical Audio & MIDI Driver Layer (ASIO + WASAPI Exclusive + WinMM MIDI).
 *
 * Fase 1 & Fase 2 Invariants:
 *  - Real hardware ASIO (priority) and WASAPI Exclusive/Shared full-duplex callbacks directly invoke
 *    `AudioGraphEngine::processAudioCallback` with preallocated non-interleaved channel buffers.
 *  - ZERO `sleep_until` in physical backends.
 *  - ZERO silent fallback to synthetic when a physical backend fails.
 *  - Prevents opening two concurrent ASIO sessions simultaneously.
 *  - Real WinMM MIDI input (`midiInOpen`) delivers physical USB/Bluetooth MIDI events lock-free.
 */
#include "vst3_unified_instance.h"

#include <atomic>
#include <cstdint>
#include <functional>
#include <memory>
#include <string>
#include <vector>

namespace jmc::engine {

struct AudioDeviceDescriptor {
    std::string backend;   // "asio" | "wasapi"
    std::string id;        // ASIO CLSID or WASAPI Endpoint ID
    std::string name;      // Friendly name (e.g. "UMC ASIO Driver")
    std::string flow;      // "duplex" | "capture" | "render"
    bool physical = true;
    bool fullDuplex = false;
    int32_t inputChannels = 0;
    int32_t outputChannels = 0;
    double defaultSampleRate = 48000.0;
};

struct MidiDeviceDescriptor {
    int32_t index = 0;
    std::string id;
    std::string name;
    std::string direction; // "in" | "out"
};

struct DeviceEnumerationResult {
    std::vector<AudioDeviceDescriptor> audioDevices;
    std::vector<MidiDeviceDescriptor> midiDevices;
};

struct PhysicalDriverConfig {
    std::string backend;         // "asio" | "wasapi-exclusive" | "wasapi-shared"
    std::string inputDeviceId;   // ASIO CLSID/name or WASAPI capture ID
    std::string outputDeviceId;  // WASAPI render ID (unused for ASIO)
    double sampleRate = 48000.0;
    int32_t bufferSize = 128;
    int32_t outPairL = 0;
    int32_t outPairR = 1;
};

struct PhysicalDriverInfo {
    std::string backend;
    std::string driverName;
    std::string outputDriverName;
    bool isPhysical = false;
    double effectiveSampleRate = 48000.0;
    int32_t effectiveBufferSize = 128;
    int32_t minBufferSize = 64;
    int32_t maxBufferSize = 2048;
    int32_t inputChannels = 0;
    int32_t outputChannels = 0;
    int32_t inputLatencySamples = 0;
    int32_t outputLatencySamples = 0;
    std::vector<std::string> inputChannelNames;
    std::vector<std::string> outputChannelNames;
    std::string discrepancyReason;
};

using PhysicalAudioCallback = std::function<void(const float* const* hwIn,
                                                 int32_t numIn,
                                                 float* const* hwOut,
                                                 int32_t numOut,
                                                 int32_t numFrames,
                                                 uint64_t hardwareClockEpoch)>;

class IPhysicalAudioDriver {
public:
    virtual ~IPhysicalAudioDriver() = default;
    virtual bool open(const PhysicalDriverConfig& cfg, PhysicalDriverInfo& outInfo, std::string& errOut) = 0;
    virtual bool start(PhysicalAudioCallback cb, std::string& errOut) = 0;
    virtual void stop() = 0;
    virtual bool isRunning() const noexcept = 0;
    virtual bool isDisconnected() const noexcept = 0;
    virtual uint64_t deviceXruns() const noexcept = 0;
    virtual uint64_t clockEpoch() const noexcept = 0;
    virtual const PhysicalDriverInfo& info() const noexcept = 0;
};

// Enumerate real OS physical audio (ASIO + WASAPI) and MIDI (WinMM) devices.
DeviceEnumerationResult enumeratePhysicalDevices();

// Factory for physical ASIO or WASAPI driver. Returns nullptr with real error if unsupported/unavailable.
std::unique_ptr<IPhysicalAudioDriver> createPhysicalAudioDriver(const std::string& backend, std::string& errOut);

// Real physical MIDI input manager (WinMM on Windows; no-op returning empty on Linux).
struct IncomingPhysicalMidi {
    std::string deviceId;
    RtMidiEvent event{};
    uint64_t timestampMs = 0;
};

using PhysicalMidiCallback = std::function<void(const IncomingPhysicalMidi&)>;

class PhysicalMidiInputManager {
public:
    PhysicalMidiInputManager();
    ~PhysicalMidiInputManager();

    bool startAll(PhysicalMidiCallback cb, std::string& errOut);
    void stopAll();
    int32_t openPortCount() const noexcept;

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

} // namespace jmc::engine
