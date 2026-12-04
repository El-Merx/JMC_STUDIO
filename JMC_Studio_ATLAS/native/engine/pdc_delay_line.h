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
        int32_t readPos = (writePos_ - delaySamples_) & kMask;
        const int32_t cursorGap = std::min(delaySamples_, kMaxDelaySamples - delaySamples_);
        // Copying four short spans per segment costs more than scalar access
        // when the read and write cursors are nearly adjacent.
        if (cursorGap < 16) {
            for (int32_t i = 0; i < numSamples; ++i) {
                bufL_[writePos_] = L[i];
                bufR_[writePos_] = R[i];
                L[i] = bufL_[readPos];
                R[i] = bufR_[readPos];
                writePos_ = (writePos_ + 1) & kMask;
                readPos = (readPos + 1) & kMask;
            }
            return;
        }
        int32_t offset = 0;
        while (offset < numSamples) {
            // Each span ends before either cursor wraps or the ranges overlap.
            const int32_t span = std::min({numSamples - offset, cursorGap,
                                           kMaxDelaySamples - writePos_, kMaxDelaySamples - readPos});
            const auto bytes = static_cast<size_t>(span) * sizeof(float);
            std::memcpy(bufL_.data() + writePos_, L + offset, bytes);
            std::memcpy(bufR_.data() + writePos_, R + offset, bytes);
            std::memcpy(L + offset, bufL_.data() + readPos, bytes);
            std::memcpy(R + offset, bufR_.data() + readPos, bytes);
            writePos_ = (writePos_ + span) & kMask;
            readPos = (readPos + span) & kMask;
            offset += span;
        }
    }

private:
    std::vector<float> bufL_;
    std::vector<float> bufR_;
    int32_t writePos_ = 0;
    int32_t delaySamples_ = 0;
};

} // namespace jmc::engine
