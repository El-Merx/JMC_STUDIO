// Test-only VST3: latency changes via a real kLatencyChanged notification during state hydration.
#include "jmc_plugin_base.h"
#include <algorithm>
#include <array>

using namespace jmcref;

namespace {
constexpr ParamID kDelay = 0;
class LatencyTestPlugin final : public PluginBase {
public:
    LatencyTestPlugin() : PluginBase({{kDelay, "Latency", "samples", 0.0, 128.0, 0.0, 2, false}}, false, 0) {}

    uint32 PLUGIN_API getLatencySamples() override {
        return effectiveLatency_.load(std::memory_order_acquire);
    }

    tresult PLUGIN_API setState(IBStream* state) override {
        const auto result = PluginBase::setState(state);
        if (result != kResultOk) return result;
        const auto next = static_cast<uint32>(std::lround(plain(kDelay) / 64.0)) * 64;
        if (effectiveLatency_.exchange(next, std::memory_order_acq_rel) != next && handler_)
            handler_->restartComponent(kLatencyChanged);
        return kResultOk;
    }

protected:
    void onActivate() override { reset(); }
    void onSetup() override { reset(); }

    tresult processAudio(ProcessData& d) override {
        if (d.numInputs < 1 || d.numOutputs < 1 || !d.inputs || !d.outputs) return kResultOk;
        const auto delay = effectiveLatency_.load(std::memory_order_acquire);
        const int channels = std::min(2, std::min(d.inputs[0].numChannels, d.outputs[0].numChannels));
        for (int c = 0; c < channels; ++c) {
            auto pos = pos_;
            for (int32 i = 0; i < d.numSamples; ++i) {
                const float x = d.inputs[0].channelBuffers32[c][i];
                history_[c][pos] = x;
                d.outputs[0].channelBuffers32[c][i] = history_[c][(pos + 256 - delay) & 255];
                pos = (pos + 1) & 255;
            }
        }
        pos_ = (pos_ + static_cast<uint32>(d.numSamples)) & 255;
        return kResultOk;
    }

private:
    void reset() { for (auto& ch : history_) ch.fill(0.0f); pos_ = 0; }
    std::atomic<uint32> effectiveLatency_{0};
    std::array<std::array<float, 256>, 2> history_{};
    uint32 pos_ = 0;
};
IComponent* create() { return new LatencyTestPlugin(); }
const ClassDesc kDesc = {{'J','M','C','L','a','t','e','n','c','y','T','e','s','t',0,4},
                         "JMC Latency Test Plugin", "Fx", "1.0.0", &create};
}

JMC_DEFINE_PLUGIN_ENTRYPOINTS(kDesc, "JMC Studio ATLAS (MIT)")
