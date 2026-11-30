// JMC Reference ChannelFX - gain / low-pass / dry-wet with a fixed 64-sample look-ahead (reports PDC latency).
#include "jmc_plugin_base.h"
#include <algorithm>

using namespace jmcref;

namespace {
constexpr uint32 kLatency = 64;
enum : ParamID { kGain = 0, kCutoff = 1, kMix = 2, kBypass = 3 };

class ChannelFx : public PluginBase {
public:
    ChannelFx()
        : PluginBase({{kGain, "Gain", "dB", -24.0, 24.0, 0.0, 0, false},
                      {kCutoff, "Cutoff", "Hz", 100.0, 20000.0, 20000.0, 0, true},
                      {kMix, "Mix", "%", 0.0, 100.0, 100.0, 0, false},
                      {kBypass, "Bypass", "", 0.0, 1.0, 0.0, 1, false}},
                     false, kLatency, true) {
        reset();
    }

protected:
    void onActivate() override { reset(); }
    void onSetup() override { reset(); }

    void reset() {
        for (int c = 0; c < 2; ++c) {
            lp_[c] = 0.0f;
            std::fill(dly_[c], dly_[c] + kLatency, 0.0f);
        }
        pos_ = 0;
    }

    tresult processAudio(ProcessData& d) override {
        if (d.numInputs < 1 || d.numOutputs < 1 || !d.inputs || !d.outputs) return kResultOk;
        const int32 n = d.numSamples;
        const int chans = std::min(d.inputs[0].numChannels, d.outputs[0].numChannels);
        const float gain = static_cast<float>(std::pow(10.0, plain(kGain) / 20.0));
        const double fc = plain(kCutoff);
        const float a = static_cast<float>(1.0 - std::exp(-2.0 * M_PI * fc / sampleRate_));
        const float mix = static_cast<float>(plain(kMix) / 100.0);
        const bool bypass = plain(kBypass) > 0.5;
        for (int c = 0; c < chans && c < 2; ++c) {
            const float* in = d.inputs[0].channelBuffers32[c];
            float* out = d.outputs[0].channelBuffers32[c];
            uint32 p = pos_;
            float lp = lp_[c];
            for (int32 i = 0; i < n; ++i) {
                const float x = in[i];
                lp += a * (x - lp);
                const float wet = lp * gain;
                const float y = bypass ? x : (x * (1.0f - mix) + wet * mix);
                const float delayed = dly_[c][p];
                dly_[c][p] = y;
                p = (p + 1) % kLatency;
                out[i] = delayed;
            }
            lp_[c] = lp;
            if (c == chans - 1 || c == 1) pos_ = p;
        }
        return kResultOk;
    }

private:
    float lp_[2];
    float dly_[2][kLatency];
    uint32 pos_ = 0;
};

IComponent* create() { return new ChannelFx(); }
const ClassDesc kDesc = {{'\x4A', '\x4D', '\x43', '\x52', '\x65', '\x66', '\x43', '\x68', '\x61', '\x6E', '\x46', '\x58', '\x00', '\x00', '\x00', '\x01'},
                         "JMC Reference ChannelFX", "Fx", "1.0.0", &create};
}  // namespace

JMC_DEFINE_PLUGIN_ENTRYPOINTS(kDesc, "JMC Studio ATLAS (MIT)")
