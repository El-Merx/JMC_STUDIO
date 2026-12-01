#pragma once
// Fixed-capacity single-producer/single-consumer block queues for native duplex.
// A block has an absolute callback sequence. Late output is discarded, never replayed.
#include "asio_contract.h"
#include <atomic>
#include <cstdint>
#include <cstring>
#include <vector>

namespace jmcsig {
class AudioBlockQueue {
public:
    AudioBlockQueue(size_t capacity, size_t samples)
        : capacity_(capacity), samples_(samples), data_(capacity * samples), sequence_(capacity) {}
    bool push(uint64_t seq, const float* src) noexcept {
        const auto h = head_.load(std::memory_order_relaxed);
        if (h - tail_.load(std::memory_order_acquire) >= capacity_) return false;
        const auto slot = h % capacity_;
        sequence_[slot] = seq;
        std::memcpy(data_.data() + slot * samples_, src, samples_ * sizeof(float));
        head_.store(h + 1, std::memory_order_release);
        return true;
    }
    bool peek(uint64_t& seq) const noexcept {
        const auto t = tail_.load(std::memory_order_relaxed);
        if (t == head_.load(std::memory_order_acquire)) return false;
        seq = sequence_[t % capacity_];
        return true;
    }
    bool pop(uint64_t& seq, float* dst) noexcept {
        const auto t = tail_.load(std::memory_order_relaxed);
        if (t == head_.load(std::memory_order_acquire)) return false;
        const auto slot = t % capacity_;
        seq = sequence_[slot];
        if (dst) std::memcpy(dst, data_.data() + slot * samples_, samples_ * sizeof(float));
        tail_.store(t + 1, std::memory_order_release);
        return true;
    }
private:
    size_t capacity_, samples_;
    std::vector<float> data_;
    std::vector<uint64_t> sequence_;
    alignas(64) std::atomic<uint64_t> head_{0}, tail_{0};
};
class DuplexExchange {
public:
    DuplexExchange(size_t frames, size_t inputs, size_t outputs, size_t blocks = 8)
        : frames_(frames), inputs_(inputs), outputs_(outputs),
          captures_(blocks, frames * inputs), renders_(blocks, frames * outputs) {}
    // The hardware callback owns this method. It never calls IPC, files, locks or allocation.
    void process(const float* in, float* out, size_t frames, size_t inputs, size_t outputs, uint64_t position) noexcept {
        std::fill_n(out, frames * outputs, 0.0f);
        if (frames != frames_ || inputs != inputs_ || outputs != outputs_ || position % frames_ != 0) {
            ++formatFaults; return;
        }
        const auto seq = position / frames_;
        if (!captures_.push(seq, in)) ++captureDrops;
        uint64_t next = 0;
        while (renders_.peek(next) && next < seq) {
            renders_.pop(next, nullptr); ++lateOutput;
        }
        if (renders_.peek(next) && next == seq) {
            renders_.pop(next, out);
            bool anyL = false, anyR = false;
            for (size_t i = 0; i < frames * outputs; ++i) {
                out[i] = safeOutput(out[i]);
                if (std::fabs(out[i]) > 1e-6f) {
                    if (i % outputs == 0) anyL = true;
                    if (i % outputs == 1) anyR = true;
                }
            }
            ++renderedBlocks;
            if (anyL) ++audibleLeftBlocks;
            if (anyR) ++audibleRightBlocks;
        } else {
            ++silentBlocks;
        }
        ++callbackBlocks;
        latestSequence.store(seq, std::memory_order_release);
    }
    bool readCapture(uint64_t& seq, float* dst) noexcept { return captures_.pop(seq, dst); }
    // IPC reader is the only producer. Reject out-of-order, duplicate and excessively future packets.
    bool submitOutput(uint64_t seq, const float* src) noexcept {
        const auto latest = latestSequence.load(std::memory_order_acquire);
        if ((hasSubmitted_ && seq <= lastSubmitted_) || seq <= latest || seq - latest > 8) {
            ++rejectedOutput; return false;
        }
        if (!renders_.push(seq, src)) { ++outputDrops; return false; }
        lastSubmitted_ = seq; hasSubmitted_ = true; return true;
    }
    std::atomic<uint64_t> callbackBlocks{0}, renderedBlocks{0}, silentBlocks{0}, captureDrops{0}, outputDrops{0};
    std::atomic<uint64_t> lateOutput{0}, rejectedOutput{0}, formatFaults{0}, latestSequence{0};
    std::atomic<uint64_t> audibleLeftBlocks{0}, audibleRightBlocks{0};
private:
    size_t frames_, inputs_, outputs_;
    AudioBlockQueue captures_, renders_;
    uint64_t lastSubmitted_ = 0;
    bool hasSubmitted_ = false;
};
// JMD2 wire header, 24 bytes, little endian (Windows x64 and synthetic QA).
constexpr uint32_t duplexMagic = 0x32444d4au;
constexpr size_t duplexHeaderBytes = 24;
inline void put32(uint8_t* p, uint32_t x) {
    for (size_t i = 0; i < 4; ++i) p[i] = static_cast<uint8_t>(x >> (8 * i));
}
inline uint32_t get32(const uint8_t* p) {
    uint32_t x = 0; for (size_t i = 0; i < 4; ++i) x |= uint32_t(p[i]) << (8 * i); return x;
}
inline void put64(uint8_t* p, uint64_t x) { put32(p, static_cast<uint32_t>(x)); put32(p + 4, static_cast<uint32_t>(x >> 32)); }
inline uint64_t get64(const uint8_t* p) { return uint64_t(get32(p)) | (uint64_t(get32(p + 4)) << 32); }
inline void encodeDuplexHeader(uint8_t* p, uint32_t frames, uint32_t channels, uint64_t seq) {
    put32(p, duplexMagic); put32(p + 4, frames); put32(p + 8, channels); put32(p + 12, 0); put64(p + 16, seq);
}
inline bool validDuplexHeader(const uint8_t* p, uint32_t frames, uint32_t channels) {
    return get32(p) == duplexMagic && get32(p + 4) == frames && get32(p + 8) == channels && get32(p + 12) == 0;
}
} // namespace jmcsig
