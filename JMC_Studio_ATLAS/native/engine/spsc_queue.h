#pragma once
/**
 * JMC Studio ATLAS — Lock-Free Single-Producer Single-Consumer Ring Buffer.
 * Strictly zero heap allocation and zero mutex locks on push/pop for RT Audio <-> UI communication.
 */
#include <array>
#include <atomic>
#include <cstddef>

namespace jmc::engine {

template <typename T, size_t CapacityPow2>
class SpscQueue {
    static_assert((CapacityPow2 >= 2) && ((CapacityPow2 & (CapacityPow2 - 1)) == 0),
                  "SpscQueue capacity must be a power of 2 >= 2");

public:
    SpscQueue() noexcept = default;
    SpscQueue(const SpscQueue&) = delete;
    SpscQueue& operator=(const SpscQueue&) = delete;

    bool push(const T& item) noexcept {
        const size_t head = head_.load(std::memory_order_relaxed);
        const size_t next = (head + 1) & kMask;
        if (next == tail_.load(std::memory_order_acquire)) {
            return false; // full
        }
        buffer_[head] = item;
        head_.store(next, std::memory_order_release);
        return true;
    }

    bool pop(T& out) noexcept {
        const size_t tail = tail_.load(std::memory_order_relaxed);
        if (tail == head_.load(std::memory_order_acquire)) {
            return false; // empty
        }
        out = buffer_[tail];
        tail_.store((tail + 1) & kMask, std::memory_order_release);
        return true;
    }

    void clear() noexcept {
        tail_.store(head_.load(std::memory_order_acquire), std::memory_order_release);
    }

    bool empty() const noexcept {
        return tail_.load(std::memory_order_acquire) == head_.load(std::memory_order_acquire);
    }

    size_t approxSize() const noexcept {
        const size_t h = head_.load(std::memory_order_acquire);
        const size_t t = tail_.load(std::memory_order_acquire);
        return (h - t) & kMask;
    }

private:
    static constexpr size_t kMask = CapacityPow2 - 1;
    alignas(64) std::atomic<size_t> head_{0};
    alignas(64) std::atomic<size_t> tail_{0};
    std::array<T, CapacityPow2> buffer_{};
};

} // namespace jmc::engine
