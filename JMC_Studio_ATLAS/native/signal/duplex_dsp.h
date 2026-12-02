#pragma once
// ATLAS UNIFIED CORE — Zero-allocation real-time software monitoring DSP, mono/stereo pan-law matrix,
// 3-band RBJ EQ, soft-knee compressor, algorithmic stereo reverb, and loopback impulse calibrator.
// Designed for execution directly inside ASIO bufferSwitch / WASAPI Pro Audio callbacks:
//   0 heap allocations, 0 mutexes, 0 disk I/O, 0 network calls inside processBlock().
#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <cstdint>
#include <cstring>

namespace jmcsig {

constexpr size_t kMaxMonitorChannels = 16;
constexpr size_t kMaxPhysicalChannels = 32;
constexpr double kPi = 3.14159265358979323846;

struct BiquadState {
    float b0 = 1.0f, b1 = 0.0f, b2 = 0.0f, a1 = 0.0f, a2 = 0.0f;
    float z1L = 0.0f, z2L = 0.0f;
    float z1R = 0.0f, z2R = 0.0f;

    void setIdentity() {
        b0 = 1.0f; b1 = 0.0f; b2 = 0.0f; a1 = 0.0f; a2 = 0.0f;
    }

    void setLowShelf(double sr, double freq, double gainDb) {
        if (std::fabs(gainDb) < 0.05 || sr <= 0.0) { setIdentity(); return; }
        double A = std::pow(10.0, gainDb / 40.0);
        double w0 = 2.0 * kPi * std::min(freq, sr * 0.45) / sr;
        double cosW = std::cos(w0), sinW = std::sin(w0);
        double alpha = sinW * 0.5 * std::sqrt(2.0);
        double sA = 2.0 * std::sqrt(A) * alpha;
        double a0 = (A + 1.0) + (A - 1.0) * cosW + sA;
        b0 = static_cast<float>((A * ((A + 1.0) - (A - 1.0) * cosW + sA)) / a0);
        b1 = static_cast<float>((2.0 * A * ((A - 1.0) - (A + 1.0) * cosW)) / a0);
        b2 = static_cast<float>((A * ((A + 1.0) - (A - 1.0) * cosW - sA)) / a0);
        a1 = static_cast<float>((-2.0 * ((A - 1.0) + (A + 1.0) * cosW)) / a0);
        a2 = static_cast<float>(((A + 1.0) + (A - 1.0) * cosW - sA) / a0);
    }

    void setPeak(double sr, double freq, double gainDb, double q = 1.0) {
        if (std::fabs(gainDb) < 0.05 || sr <= 0.0) { setIdentity(); return; }
        double A = std::pow(10.0, gainDb / 40.0);
        double w0 = 2.0 * kPi * std::min(freq, sr * 0.45) / sr;
        double cosW = std::cos(w0), sinW = std::sin(w0);
        double alpha = sinW / (2.0 * q);
        double a0 = 1.0 + alpha / A;
        b0 = static_cast<float>((1.0 + alpha * A) / a0);
        b1 = static_cast<float>((-2.0 * cosW) / a0);
        b2 = static_cast<float>((1.0 - alpha * A) / a0);
        a1 = static_cast<float>((-2.0 * cosW) / a0);
        a2 = static_cast<float>((1.0 - alpha / A) / a0);
    }

    void setHighShelf(double sr, double freq, double gainDb) {
        if (std::fabs(gainDb) < 0.05 || sr <= 0.0) { setIdentity(); return; }
        double A = std::pow(10.0, gainDb / 40.0);
        double w0 = 2.0 * kPi * std::min(freq, sr * 0.45) / sr;
        double cosW = std::cos(w0), sinW = std::sin(w0);
        double alpha = sinW * 0.5 * std::sqrt(2.0);
        double sA = 2.0 * std::sqrt(A) * alpha;
        double a0 = (A + 1.0) - (A - 1.0) * cosW + sA;
        b0 = static_cast<float>((A * ((A + 1.0) + (A - 1.0) * cosW + sA)) / a0);
        b1 = static_cast<float>((-2.0 * A * ((A - 1.0) + (A + 1.0) * cosW)) / a0);
        b2 = static_cast<float>((A * ((A + 1.0) + (A - 1.0) * cosW - sA)) / a0);
        a1 = static_cast<float>((2.0 * ((A - 1.0) - (A + 1.0) * cosW)) / a0);
        a2 = static_cast<float>(((A + 1.0) - (A - 1.0) * cosW - sA) / a0);
    }

    inline float tickL(float x) {
        float y = b0 * x + z1L;
        z1L = b1 * x - a1 * y + z2L;
        z2L = b2 * x - a2 * y;
        return y;
    }
    inline float tickR(float x) {
        float y = b0 * x + z1R;
        z1R = b1 * x - a1 * y + z2R;
        z2R = b2 * x - a2 * y;
        return y;
    }
};

// Fixed-size zero-allocation Schroeder stereo reverb (4 parallel combs + 2 series allpasses per side)
class FixedStereoReverb {
public:
    static constexpr size_t kCombLenL[4] = {1116, 1188, 1277, 1356};
    static constexpr size_t kCombLenR[4] = {1139, 1211, 1300, 1379};
    static constexpr size_t kApLenL[2]   = {556, 441};
    static constexpr size_t kApLenR[2]   = {579, 464};

    void reset() {
        for (int i = 0; i < 4; ++i) {
            combBufL_[i].fill(0.0f); combBufR_[i].fill(0.0f);
            combIdxL_[i] = 0; combIdxR_[i] = 0;
            combLpL_[i] = 0.0f; combLpR_[i] = 0.0f;
        }
        for (int i = 0; i < 2; ++i) {
            apBufL_[i].fill(0.0f); apBufR_[i].fill(0.0f);
            apIdxL_[i] = 0; apIdxR_[i] = 0;
        }
    }

    inline void processSample(float inL, float inR, float& outL, float& outR) {
        constexpr float fb = 0.78f;
        constexpr float damp = 0.25f;
        float sumL = 0.0f, sumR = 0.0f;
        for (int i = 0; i < 4; ++i) {
            size_t lenL = kCombLenL[i], idxL = combIdxL_[i];
            float yL = combBufL_[i][idxL];
            combLpL_[i] = yL * (1.0f - damp) + combLpL_[i] * damp;
            combBufL_[i][idxL] = inL + combLpL_[i] * fb;
            combIdxL_[i] = (idxL + 1 < lenL) ? (idxL + 1) : 0;
            sumL += yL;

            size_t lenR = kCombLenR[i], idxR = combIdxR_[i];
            float yR = combBufR_[i][idxR];
            combLpR_[i] = yR * (1.0f - damp) + combLpR_[i] * damp;
            combBufR_[i][idxR] = inR + combLpR_[i] * fb;
            combIdxR_[i] = (idxR + 1 < lenR) ? (idxR + 1) : 0;
            sumR += yR;
        }
        sumL *= 0.25f;
        sumR *= 0.25f;
        for (int i = 0; i < 2; ++i) {
            size_t lenL = kApLenL[i], idxL = apIdxL_[i];
            float bL = apBufL_[i][idxL];
            float yL = -sumL + bL;
            apBufL_[i][idxL] = sumL + bL * 0.5f;
            apIdxL_[i] = (idxL + 1 < lenL) ? (idxL + 1) : 0;
            sumL = yL;

            size_t lenR = kApLenR[i], idxR = apIdxR_[i];
            float bR = apBufR_[i][idxR];
            float yR = -sumR + bR;
            apBufR_[i][idxR] = sumR + bR * 0.5f;
            apIdxR_[i] = (idxR + 1 < lenR) ? (idxR + 1) : 0;
            sumR = yR;
        }
        outL = sumL;
        outR = sumR;
    }

private:
    std::array<std::array<float, 1400>, 4> combBufL_{};
    std::array<std::array<float, 1400>, 4> combBufR_{};
    std::array<size_t, 4> combIdxL_{}, combIdxR_{};
    std::array<float, 4> combLpL_{}, combLpR_{};
    std::array<std::array<float, 600>, 2> apBufL_{};
    std::array<std::array<float, 600>, 2> apBufR_{};
    std::array<size_t, 2> apIdxL_{}, apIdxR_{};
};

// Atomic parameter block for one live monitor channel
struct MonitorChannelAtomic {
    std::atomic<bool> enabled{false};
    std::atomic<bool> stereo{false};     // false = true mono input panned to stereo L/R; true = stereo pair
    std::atomic<bool> monoSum{false};    // true = sum inputChL + inputChR * 0.7071 as mono source
    std::atomic<int32_t> inputChL{0};    // 0-based physical input channel
    std::atomic<int32_t> inputChR{1};    // 0-based physical right channel (when stereo or monoSum)
    std::atomic<float> gain{1.0f};       // linear channel fader (0..4)
    std::atomic<float> inputTrim{1.0f};  // linear input trim (0..4)
    std::atomic<float> pan{0.0f};        // -1.0 (L) .. 0.0 (Center) .. +1.0 (R)
    std::atomic<bool> muted{false};      // STRICT: mute ALWAYS silences channel contribution incl. monitoring
    std::atomic<bool> solo{false};
    std::atomic<float> eqLowDb{0.0f};
    std::atomic<float> eqMidDb{0.0f};
    std::atomic<float> eqHighDb{0.0f};
    std::atomic<bool> compEnabled{false};
    std::atomic<float> reverbSend{0.0f}; // 0..1
    std::atomic<bool> extFxBypass{false}; // true when routed through external VST3 insert chain (prevents dry+wet double monitor)
    std::atomic<bool> invalidChannel{false}; // BUG-018: true if requested physical channel is out of range (outputs silence, NEVER clamps)
    std::atomic<uint32_t> eqVersion{0};
    std::atomic<float> peakOut{0.0f};
};

struct MonitorChannelDspState {
    uint32_t appliedEqVersion = 0xFFFFFFFFu;
    BiquadState eqLow, eqMid, eqHigh;
    float compEnv = 0.0f;
};

// Loopback impulse round-trip calibrator (lock-free, runs directly in real-time callback)
struct LoopbackCalibrator {
    static constexpr int kPulseLen = 32;
    std::atomic<bool> armed{false};
    std::atomic<bool> running{false};
    std::atomic<bool> completed{false};
    std::atomic<int32_t> probeInputCh{0};
    std::atomic<int64_t> measuredSamples{-1};
    std::atomic<float> measuredPeak{0.0f};

    int64_t sampleCounter = 0;
    int64_t pulseStartSample = -1;
    int64_t maxWaitSamples = 48000;
    float bestPeak = 0.0f;
    int64_t bestSample = -1;

    void trigger(int32_t inCh, uint32_t sampleRate) {
        probeInputCh.store(inCh, std::memory_order_relaxed);
        measuredSamples.store(-1, std::memory_order_relaxed);
        measuredPeak.store(0.0f, std::memory_order_relaxed);
        completed.store(false, std::memory_order_relaxed);
        maxWaitSamples = static_cast<int64_t>(sampleRate > 0 ? sampleRate : 48000);
        armed.store(true, std::memory_order_release);
    }

    inline void processSample(int64_t absSample, float inSample, float& outL, float& outR) {
        if (armed.exchange(false, std::memory_order_acq_rel)) {
            pulseStartSample = absSample;
            bestPeak = 0.0f;
            bestSample = -1;
            running.store(true, std::memory_order_release);
        }
        if (!running.load(std::memory_order_relaxed)) return;

        int64_t dt = absSample - pulseStartSample;
        if (dt >= 0 && dt < kPulseLen) {
            float env = 0.5f * (1.0f - std::cos(static_cast<float>(2.0 * kPi * dt / kPulseLen)));
            float pulse = 0.5f * env; // -6 dBFS clean raised-cosine pulse
            outL += pulse;
            outR += pulse;
        }
        // Ignore direct electrical crosstalk in first 8 samples only if dt == 0; allow dt >= 1 for synthetic loopback
        if (dt >= 1 && dt < maxWaitSamples) {
            float a = std::fabs(inSample);
            if (a > bestPeak) {
                bestPeak = a;
                bestSample = dt;
            }
            // Once we see a strong pulse (>0.08) and 64 samples pass after peak, finalize
            if (bestPeak > 0.08f && (dt - bestSample) > 64) {
                // Peak of raised-cosine pulse occurs at kPulseLen/2
                int64_t rt = std::max<int64_t>(0, bestSample - (kPulseLen / 2));
                measuredSamples.store(rt, std::memory_order_release);
                measuredPeak.store(bestPeak, std::memory_order_release);
                running.store(false, std::memory_order_release);
                completed.store(true, std::memory_order_release);
            }
        } else if (dt >= maxWaitSamples) {
            measuredSamples.store(-1, std::memory_order_release);
            measuredPeak.store(bestPeak, std::memory_order_release);
            running.store(false, std::memory_order_release);
            completed.store(true, std::memory_order_release);
        }
    }
};

class RealtimeMonitorMixer {
public:
    RealtimeMonitorMixer() { reset(48000.0); }

    void reset(double sr) {
        sr_ = sr > 0.0 ? sr : 48000.0;
        reverb_.reset();
        for (auto& st : states_) {
            st.appliedEqVersion = 0xFFFFFFFFu;
            st.eqLow.setIdentity();
            st.eqMid.setIdentity();
            st.eqHigh.setIdentity();
            st.compEnv = 0.0f;
        }
        absSample_ = 0;
    }

    MonitorChannelAtomic& channel(size_t idx) { return channels_[idx % kMaxMonitorChannels]; }
    LoopbackCalibrator& loopback() { return loopback_; }

    std::atomic<float> masterGain{1.0f};
    std::atomic<bool> masterMuted{false};
    std::atomic<int32_t> outPairL{0};
    std::atomic<int32_t> outPairR{1};
    std::atomic<float> masterPeakL{0.0f};
    std::atomic<float> masterPeakR{0.0f};
    std::array<std::atomic<float>, kMaxPhysicalChannels> inputPeaks{};

    // Real-time audio callback: ZERO allocations, ZERO locks.
    // inInterleaved: [frames * nIn], extStereo: optional [frames * 2] (VSTi/playback), outInterleaved: [frames * nOut]
    void processBlock(const float* inInterleaved, size_t nIn,
                      const float* extStereo, size_t extFrames,
                      float* outInterleaved, size_t nOut,
                      size_t frames) {
        if (nOut == 0 || frames == 0) return;
        std::memset(outInterleaved, 0, frames * nOut * sizeof(float));

        // 1. Measure physical input peaks
        const size_t trackedIn = std::min(nIn, kMaxPhysicalChannels);
        float inPks[kMaxPhysicalChannels] = {};
        if (inInterleaved && trackedIn > 0) {
            for (size_t i = 0; i < frames; ++i) {
                const float* row = inInterleaved + i * nIn;
                for (size_t c = 0; c < trackedIn; ++c) {
                    float a = std::fabs(row[c]);
                    if (a > inPks[c]) inPks[c] = a;
                }
            }
        }
        for (size_t c = 0; c < trackedIn; ++c) {
            inputPeaks[c].store(inPks[c], std::memory_order_relaxed);
        }

        // 2. Determine Solo state across enabled monitor channels
        bool anySolo = false;
        for (size_t ch = 0; ch < kMaxMonitorChannels; ++ch) {
            if (channels_[ch].enabled.load(std::memory_order_relaxed) &&
                channels_[ch].solo.load(std::memory_order_relaxed)) {
                anySolo = true;
                break;
            }
        }

        // Update EQ coefficients only if version changed (still zero-alloc)
        for (size_t ch = 0; ch < kMaxMonitorChannels; ++ch) {
            if (!channels_[ch].enabled.load(std::memory_order_relaxed)) continue;
            uint32_t ver = channels_[ch].eqVersion.load(std::memory_order_acquire);
            if (ver != states_[ch].appliedEqVersion) {
                states_[ch].eqLow.setLowShelf(sr_, 120.0, channels_[ch].eqLowDb.load(std::memory_order_relaxed));
                states_[ch].eqMid.setPeak(sr_, 1000.0, channels_[ch].eqMidDb.load(std::memory_order_relaxed), 1.0);
                states_[ch].eqHigh.setHighShelf(sr_, 8000.0, channels_[ch].eqHighDb.load(std::memory_order_relaxed));
                states_[ch].appliedEqVersion = ver;
            }
        }

        const float mGain = masterMuted.load(std::memory_order_relaxed) ? 0.0f : masterGain.load(std::memory_order_relaxed);
        const size_t outLIdx = static_cast<size_t>(std::max<int32_t>(0, std::min<int32_t>(static_cast<int32_t>(nOut) - 1, outPairL.load(std::memory_order_relaxed))));
        const size_t outRIdx = static_cast<size_t>(std::max<int32_t>(0, std::min<int32_t>(static_cast<int32_t>(nOut) - 1, outPairR.load(std::memory_order_relaxed))));
        const float compAttack = static_cast<float>(std::exp(-1.0 / (0.006 * sr_)));
        const float compRelease = static_cast<float>(std::exp(-1.0 / (0.120 * sr_)));
        const int32_t lbInCh = loopback_.probeInputCh.load(std::memory_order_relaxed);

        float chPeaks[kMaxMonitorChannels] = {};
        float mPkL = 0.0f, mPkR = 0.0f;

        for (size_t i = 0; i < frames; ++i) {
            float sumL = (extStereo && i < extFrames) ? extStereo[i * 2] : 0.0f;
            float sumR = (extStereo && i < extFrames) ? extStereo[i * 2 + 1] : 0.0f;
            float revInL = 0.0f, revInR = 0.0f;

            if (inInterleaved && nIn > 0) {
                const float* row = inInterleaved + i * nIn;
                for (size_t ch = 0; ch < kMaxMonitorChannels; ++ch) {
                    const auto& c = channels_[ch];
                    if (!c.enabled.load(std::memory_order_relaxed)) continue;
                    if (c.extFxBypass.load(std::memory_order_relaxed)) continue;
                    // STRICT Section 7/10 contract: Mute ALWAYS silences channel including monitoring!
                    const bool muted = c.muted.load(std::memory_order_relaxed);
                    const bool solo = c.solo.load(std::memory_order_relaxed);
                    const bool audible = !muted && (!anySolo || solo);

                    const int32_t rawL = c.inputChL.load(std::memory_order_relaxed);
                    const int32_t rawR = c.inputChR.load(std::memory_order_relaxed);
                    const bool isStereo = c.stereo.load(std::memory_order_relaxed);
                    const bool isMonoSum = c.monoSum.load(std::memory_order_relaxed);
                    const bool validL = rawL >= 0 && static_cast<size_t>(rawL) < nIn;
                    const bool validR = rawR >= 0 && static_cast<size_t>(rawR) < nIn;
                    const bool chValid = (isStereo || isMonoSum) ? (validL && validR) : validL;
                    channels_[ch].invalidChannel.store(!chValid, std::memory_order_relaxed);
                    if (!chValid) continue;
                    const float trim = c.inputTrim.load(std::memory_order_relaxed);

                    float sL = 0.0f, sR = 0.0f;
                    if (isStereo) {
                        sL = row[static_cast<size_t>(rawL)] * trim;
                        sR = row[static_cast<size_t>(rawR)] * trim;
                    } else if (isMonoSum) {
                        float m = (row[static_cast<size_t>(rawL)] + row[static_cast<size_t>(rawR)]) * 0.70710678f * trim;
                        sL = m;
                        sR = m;
                    } else {
                        // BUG-018 STRICT MONO ISOLATION: read ONLY physical channel rawL; never touch rawR
                        float m = row[static_cast<size_t>(rawL)] * trim;
                        sL = m;
                        sR = m;
                    }

                    // 3-band EQ
                    auto& st = states_[ch];
                    sL = st.eqHigh.tickL(st.eqMid.tickL(st.eqLow.tickL(sL)));
                    if (isStereo) {
                        sR = st.eqHigh.tickR(st.eqMid.tickR(st.eqLow.tickR(sR)));
                    } else {
                        sR = sL;
                    }

                    // Soft-knee dynamics compressor
                    if (c.compEnabled.load(std::memory_order_relaxed)) {
                        float det = std::max(std::fabs(sL), std::fabs(sR));
                        float coeff = det > st.compEnv ? compAttack : compRelease;
                        st.compEnv = coeff * st.compEnv + (1.0f - coeff) * det;
                        constexpr float thresh = 0.12589254f; // -18 dBFS
                        if (st.compEnv > thresh) {
                            float overDb = 20.0f * std::log10(st.compEnv / thresh);
                            float grDb = overDb * (1.0f - 1.0f / 3.5f);
                            float grLin = std::pow(10.0f, -grDb / 20.0f) * 1.25f; // gentle makeup
                            sL *= grLin;
                            sR *= grLin;
                        }
                    }

                    const float gain = audible ? c.gain.load(std::memory_order_relaxed) : 0.0f;
                    const float pan = std::max(-1.0f, std::min(1.0f, c.pan.load(std::memory_order_relaxed)));

                    float oL = 0.0f, oR = 0.0f;
                    if (!isStereo) {
                        // Exact equal-power pan law for MONO source into stereo master:
                        // pan = 0.0 -> cos(pi/4) = sin(pi/4) = 0.70710678 on BOTH L & R!
                        // pan = -1.0 -> L = 1.0, R = 0.0; pan = +1.0 -> L = 0.0, R = 1.0
                        float angle = static_cast<float>((pan + 1.0) * (kPi * 0.25));
                        oL = sL * gain * std::cos(angle);
                        oR = sL * gain * std::sin(angle);
                    } else {
                        // True stereo balance law preserving L/R separation
                        float bL = pan > 0.0f ? (1.0f - pan) : 1.0f;
                        float bR = pan < 0.0f ? (1.0f + pan) : 1.0f;
                        oL = sL * gain * bL;
                        oR = sR * gain * bR;
                    }

                    float pk = std::max(std::fabs(oL), std::fabs(oR));
                    if (pk > chPeaks[ch]) chPeaks[ch] = pk;

                    sumL += oL;
                    sumR += oR;

                    const float revAmt = audible ? std::max(0.0f, std::min(1.0f, c.reverbSend.load(std::memory_order_relaxed))) : 0.0f;
                    if (revAmt > 0.001f) {
                        revInL += oL * revAmt;
                        revInR += oR * revAmt;
                    }
                }
            }

            // Shared stereo reverb return (runs continuously to preserve natural tails)
            float rL = 0.0f, rR = 0.0f;
            reverb_.processSample(revInL, revInR, rL, rR);
            sumL += rL * 0.65f;
            sumR += rR * 0.65f;

            // Master gain + soft-knee safety ceiling
            sumL *= mGain;
            sumR *= mGain;
            if (!std::isfinite(sumL)) sumL = 0.0f;
            if (!std::isfinite(sumR)) sumR = 0.0f;

            // Optional physical loopback impulse injection & detection
            float lbIn = (inInterleaved && nIn > 0 && lbInCh >= 0 && static_cast<size_t>(lbInCh) < nIn)
                             ? inInterleaved[i * nIn + static_cast<size_t>(lbInCh)]
                             : 0.0f;
            loopback_.processSample(absSample_, lbIn, sumL, sumR);

            if (std::fabs(sumL) > 0.96f) {
                float sgn = sumL >= 0.0f ? 1.0f : -1.0f;
                sumL = sgn * (0.96f + 0.039f * std::tanh((std::fabs(sumL) - 0.96f) / 0.039f));
            }
            if (std::fabs(sumR) > 0.96f) {
                float sgn = sumR >= 0.0f ? 1.0f : -1.0f;
                sumR = sgn * (0.96f + 0.039f * std::tanh((std::fabs(sumR) - 0.96f) / 0.039f));
            }

            if (std::fabs(sumL) > mPkL) mPkL = std::fabs(sumL);
            if (std::fabs(sumR) > mPkR) mPkR = std::fabs(sumR);

            outInterleaved[i * nOut + outLIdx] = sumL;
            if (outRIdx != outLIdx) {
                outInterleaved[i * nOut + outRIdx] = sumR;
            }
            ++absSample_;
        }

        for (size_t ch = 0; ch < kMaxMonitorChannels; ++ch) {
            channels_[ch].peakOut.store(chPeaks[ch], std::memory_order_relaxed);
        }
        masterPeakL.store(mPkL, std::memory_order_relaxed);
        masterPeakR.store(mPkR, std::memory_order_relaxed);
    }

private:
    double sr_ = 48000.0;
    int64_t absSample_ = 0;
    std::array<MonitorChannelAtomic, kMaxMonitorChannels> channels_{};
    std::array<MonitorChannelDspState, kMaxMonitorChannels> states_{};
    FixedStereoReverb reverb_;
    LoopbackCalibrator loopback_;
};

}  // namespace jmcsig
