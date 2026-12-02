#pragma once
/**
 * JMC Studio ATLAS — Preallocated Circular Stereo PDC Delay Line.
 * Zero heap allocations in RT audio thread.
 */
#include <algorithm>
#include <cstdint>
#include <cstring>
#include <vector>

namespace jmc::engine {

class PdcDelayLine {
public:
    static constexpr int32_t kMaxDelaySamples = 65536; // ~1.36s @ 48 kHz (power of 2)
    static constexpr int32_t kMask = kMaxDelaySamples - 1;

    PdcDelayLine()
        : bufL_(static_cast<size_t>(kMaxDelaySamples), 0.0f),
          bufR_(static_cast<size_t>(kMaxDelaySamples), 0.0f) {}

    void reset() noexcept {
        std::fill(bufL_.begin(), bufL_.end(), 0.0f);
        std::fill(bufR_.begin(), bufR_.end(), 0.0f);
        writePos_ = 0;
    }

    void setDelaySamples(int32_t samples) noexcept {
        delaySamples_ = std::max<int32_t>(0, std::min<int32_t>(kMaxDelaySamples - 1, samples));
    }

    int32_t delaySamples() const noexcept { return delaySamples_; }

    void processInPlace(float* L, float* R, int32_t numSamples) noexcept {
        if (delaySamples_ <= 0 || !L || !R || numSamples <= 0) return;
        for (int32_t i = 0; i < numSamples; ++i) {
            const int32_t wp = writePos_;
            const int32_t rp = (wp - delaySamples_) & kMask;
            const float inL = L[i];
            const float inR = R[i];
            bufL_[static_cast<size_t>(wp)] = inL;
            bufR_[static_cast<size_t>(wp)] = inR;
            L[i] = bufL_[static_cast<size_t>(rp)];
            R[i] = bufR_[static_cast<size_t>(rp)];
            writePos_ = (wp + 1) & kMask;
        }
    }

private:
    std::vector<float> bufL_;
    std::vector<float> bufR_;
    int32_t writePos_ = 0;
    int32_t delaySamples_ = 0;
};

} // namespace jmc::engine
