// JMC Fault Test Plugin - deterministic failure injection for crash-isolation tests (mode param).
// mode 0 = ok (pass-through), 1 = crash (null write), 2 = hang, 3 = NaN output, 4 = abort()
#include "jmc_plugin_base.h"
#include <algorithm>
#include <chrono>
#include <cstdlib>
#include <thread>

using namespace jmcref;

namespace {
enum : ParamID { kMode = 0 };

class FaultPlugin : public PluginBase {
public:
    FaultPlugin() : PluginBase({{kMode, "Fault Mode", "", 0.0, 4.0, 0.0, 4, false}}, false, 0) {}

protected:
    tresult processAudio(ProcessData& d) override {
        const int mode = static_cast<int>(std::lround(plain(kMode)));
        if (mode == 1) {
            volatile int* p = nullptr;
            *p = 42;
        } else if (mode == 2) {
            for (;;) std::this_thread::sleep_for(std::chrono::seconds(1));
        } else if (mode == 4) {
            std::abort();
        }
        if (d.numInputs < 1 || d.numOutputs < 1) return kResultOk;
        const int chans = std::min(d.inputs[0].numChannels, d.outputs[0].numChannels);
        for (int c = 0; c < chans; ++c) {
            const float* in = d.inputs[0].channelBuffers32[c];
            float* out = d.outputs[0].channelBuffers32[c];
            for (int32 i = 0; i < d.numSamples; ++i) out[i] = (mode == 3) ? std::nanf("") : in[i];
        }
        return kResultOk;
    }
};

IComponent* create() { return new FaultPlugin(); }
const ClassDesc kDesc = {{'\x4A', '\x4D', '\x43', '\x46', '\x61', '\x75', '\x6C', '\x74', '\x54', '\x65', '\x73', '\x74', '\x00', '\x00', '\x00', '\x03'},
                         "JMC Fault Test Plugin", "Fx", "1.0.0", &create};
}  // namespace

JMC_DEFINE_PLUGIN_ENTRYPOINTS(kDesc, "JMC Studio ATLAS (MIT)")
