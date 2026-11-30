// JMC Reference PolySynth (VSTi) - 8-voice polyphonic synth with sample-accurate note events.
#include "jmc_plugin_base.h"
#include <algorithm>

using namespace jmcref;

namespace {
enum : ParamID {
    kVolume = 0,
    kWave = 1,
    kAttack = 2,
    kRelease = 3,
    kModulation = 4,
    kExpression = 5,
    kSustain = 6,
    kPitchBendParam = 7
};
constexpr int kVoices = 8;

struct Voice {
    bool active = false;
    bool keyHeld = false;
    bool releasing = false;
    int16 pitch = 0;
    int32 noteId = -1;
    double phase = 0.0;
    double inc = 0.0;
    float env = 0.0f;
    float vel = 0.0f;
};

class PolySynth : public PluginBase {
public:
    PolySynth()
        : PluginBase({{kVolume, "Volume", "dB", -48.0, 6.0, -12.0, 0, false},
                      {kWave, "Wave", "", 0.0, 1.0, 1.0, 1, false},
                      {kAttack, "Attack", "ms", 1.0, 2000.0, 5.0, 0, true},
                      {kRelease, "Release", "ms", 5.0, 5000.0, 120.0, 0, true},
                      {kModulation, "Modulation", "%", 0.0, 100.0, 0.0, 0, false},
                      {kExpression, "Expression", "%", 0.0, 100.0, 100.0, 0, false},
                      {kSustain, "Sustain", "", 0.0, 1.0, 0.0, 1, false},
                      {kPitchBendParam, "PitchBend", "st", -2.0, 2.0, 0.0, 0, false}},
                     true, 0, true) {}

    tresult PLUGIN_API getMidiControllerAssignment(int32 busIndex, int16, CtrlNumber cc, ParamID& id) override {
        if (busIndex != 0) return kResultFalse;
        if (cc == 1) { id = kModulation; return kResultOk; }
        if (cc == 7) { id = kVolume; return kResultOk; }
        if (cc == 11) { id = kExpression; return kResultOk; }
        if (cc == kCtrlSustainOnOff) { id = kSustain; return kResultOk; }
        if (cc == kPitchBend) { id = kPitchBendParam; return kResultOk; }
        return kResultFalse;
    }

protected:
    bool hasMidiMapping() const override { return true; }

    void onActivate() override {
        for (auto& v : voices_) v = Voice();
        lfoPhase_ = 0.0;
    }

    void noteOn(int16 pitch, float vel, int32 id) {
        Voice* slot = nullptr;
        for (auto& v : voices_) if (!v.active) { slot = &v; break; }
        if (!slot) slot = &voices_[0];
        slot->active = true;
        slot->keyHeld = true;
        slot->releasing = false;
        slot->pitch = pitch;
        slot->noteId = id;
        slot->phase = 0.0;
        slot->inc = 440.0 * std::pow(2.0, (pitch - 69) / 12.0) / sampleRate_;
        slot->env = 0.0f;
        slot->vel = vel;
    }
    void noteOff(int16 pitch, int32 id, bool sustainPedal) {
        for (auto& v : voices_) {
            if (v.active && (v.pitch == pitch || (id >= 0 && v.noteId == id))) {
                v.keyHeld = false;
                if (!sustainPedal) v.releasing = true;
            }
        }
    }

    tresult processAudio(ProcessData& d) override {
        if (d.numOutputs < 1 || !d.outputs) return kResultOk;
        const int32 n = d.numSamples;
        float* L = d.outputs[0].channelBuffers32[0];
        float* R = d.outputs[0].numChannels > 1 ? d.outputs[0].channelBuffers32[1] : L;
        std::fill(L, L + n, 0.0f);
        if (R != L) std::fill(R, R + n, 0.0f);

        const float vol = static_cast<float>(std::pow(10.0, plain(kVolume) / 20.0));
        const float expr = static_cast<float>(std::max(0.0, std::min(1.0, plain(kExpression) / 100.0)));
        const float modDepth = static_cast<float>(plain(kModulation) / 100.0) * 0.35f; // up to 0.35 semitones vibrato
        const double bendSt = plain(kPitchBendParam);
        const bool sustainPedal = plain(kSustain) >= 0.5;
        const bool saw = plain(kWave) > 0.5;
        const float atkInc = static_cast<float>(1.0 / (plain(kAttack) * 0.001 * sampleRate_));
        const float relDec = static_cast<float>(1.0 / (plain(kRelease) * 0.001 * sampleRate_));

        // If sustain pedal was released, start releasing any voices whose keys are no longer held
        if (!sustainPedal) {
            for (auto& v : voices_) {
                if (v.active && !v.keyHeld && !v.releasing) v.releasing = true;
            }
        }

        struct Ev { int32 off; bool on; int16 pitch; float vel; int32 id; };
        std::vector<Ev> evs;
        if (d.inputEvents) {
            int32 cnt = d.inputEvents->getEventCount();
            for (int32 i = 0; i < cnt; ++i) {
                Event e;
                if (d.inputEvents->getEvent(i, e) != kResultOk) continue;
                if (e.type == Event::kNoteOnEvent && e.noteOn.velocity > 0.0f)
                    evs.push_back({e.sampleOffset, true, e.noteOn.pitch, e.noteOn.velocity, e.noteOn.noteId});
                else if (e.type == Event::kNoteOnEvent)
                    evs.push_back({e.sampleOffset, false, e.noteOn.pitch, 0.0f, e.noteOn.noteId});
                else if (e.type == Event::kNoteOffEvent)
                    evs.push_back({e.sampleOffset, false, e.noteOff.pitch, 0.0f, e.noteOff.noteId});
            }
            std::stable_sort(evs.begin(), evs.end(), [](const Ev& a, const Ev& b) { return a.off < b.off; });
        }
        const double lfoInc = 5.5 / sampleRate_;
        size_t ei = 0;
        for (int32 i = 0; i < n; ++i) {
            while (ei < evs.size() && evs[ei].off <= i) {
                if (evs[ei].on) noteOn(evs[ei].pitch, evs[ei].vel, evs[ei].id);
                else noteOff(evs[ei].pitch, evs[ei].id, sustainPedal);
                ++ei;
            }
            const double vibSt = modDepth > 0.0f ? std::sin(2.0 * M_PI * lfoPhase_) * modDepth : 0.0;
            lfoPhase_ += lfoInc;
            if (lfoPhase_ >= 1.0) lfoPhase_ -= 1.0;
            const double pitchRatio = (bendSt != 0.0 || vibSt != 0.0) ? std::pow(2.0, (bendSt + vibSt) / 12.0) : 1.0;

            float acc = 0.0f;
            for (auto& v : voices_) {
                if (!v.active) continue;
                if (v.releasing) {
                    v.env -= relDec;
                    if (v.env <= 0.0f) { v.active = false; continue; }
                } else if (v.env < 1.0f) {
                    v.env = std::min(1.0f, v.env + atkInc);
                }
                const double ph = v.phase;
                const float s = saw ? static_cast<float>(2.0 * ph - 1.0) : static_cast<float>(std::sin(2.0 * M_PI * ph));
                acc += s * v.env * v.vel;
                v.phase += v.inc * pitchRatio;
                while (v.phase >= 1.0) v.phase -= 1.0;
            }
            acc *= vol * expr * 0.5f;
            L[i] = acc;
            if (R != L) R[i] = acc;
        }
        return kResultOk;
    }

private:
    Voice voices_[kVoices];
    double lfoPhase_ = 0.0;
};

IComponent* create() { return new PolySynth(); }
const ClassDesc kDesc = {{'\x4A', '\x4D', '\x43', '\x52', '\x65', '\x66', '\x50', '\x6F', '\x6C', '\x79', '\x53', '\x79', '\x00', '\x00', '\x00', '\x02'},
                         "JMC Reference PolySynth", "Instrument|Synth", "1.0.0", &create};
}  // namespace

JMC_DEFINE_PLUGIN_ENTRYPOINTS(kDesc, "JMC Studio ATLAS (MIT)")
