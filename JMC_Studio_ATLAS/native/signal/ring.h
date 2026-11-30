#pragma once
// Lock-free single-producer / single-consumer float ring buffer (frames x channels, interleaved).
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <vector>

namespace jmcsig {

class SpscRing {
public:
    SpscRing(size_t frames, size_t channels) : ch_(channels), cap_(roundPow2(frames)), mask_(cap_ - 1), buf_(cap_ * channels) {}
    size_t channels() const { return ch_; }
    size_t capacityFrames() const { return cap_; }
    size_t readableFrames() const { return head_.load(std::memory_order_acquire) - tail_.load(std::memory_order_relaxed); }
    size_t writableFrames() const { return cap_ - (head_.load(std::memory_order_relaxed) - tail_.load(std::memory_order_acquire)); }

    // Producer (real-time thread): never blocks, never allocates. Returns frames actually written.
    size_t write(const float* interleaved, size_t frames) {
        size_t w = writableFrames();
        size_t n = frames < w ? frames : w;
        size_t h = head_.load(std::memory_order_relaxed);
        for (size_t i = 0; i < n; ++i)
            std::memcpy(&buf_[((h + i) & mask_) * ch_], interleaved + i * ch_, ch_ * sizeof(float));
        head_.store(h + n, std::memory_order_release);
        return n;
    }
    // Consumer (disk thread).
    size_t read(float* interleaved, size_t frames) {
        size_t r = readableFrames();
        size_t n = frames < r ? frames : r;
        size_t t = tail_.load(std::memory_order_relaxed);
        for (size_t i = 0; i < n; ++i)
            std::memcpy(interleaved + i * ch_, &buf_[((t + i) & mask_) * ch_], ch_ * sizeof(float));
        tail_.store(t + n, std::memory_order_release);
        return n;
    }

private:
    static size_t roundPow2(size_t v) {
        size_t p = 1;
        while (p < v) p <<= 1;
        return p;
    }
    size_t ch_, cap_, mask_;
    std::vector<float> buf_;
    alignas(64) std::atomic<size_t> head_{0};
    alignas(64) std::atomic<size_t> tail_{0};
};

}  // namespace jmcsig
