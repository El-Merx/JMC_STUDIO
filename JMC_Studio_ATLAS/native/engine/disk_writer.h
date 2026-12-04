#pragma once
/**
 * JMC Studio ATLAS — Lock-Free SPSC Audio Capture Ring + Dedicated Disk Writer Thread.
 *
 * Invariants:
 *  - RT thread ONLY pushes interleaved float32 frames into a preallocated SPSC ring buffer
 *    (ZERO syscalls, ZERO locks, ZERO allocations).
 *  - Dedicated background disk thread drains all armed track rings and writes WAV files.
 *  - On finalize, trims `compensatedLatencySamples` EXACTLY ONCE from the start of the
 *    recorded WAV so overdubs align to `absSamplePos` within < 1 ms.
 */
#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

namespace jmc::engine {

class SpscAudioRing {
public:
    explicit SpscAudioRing(size_t capacityFrames = 131072)
        : cap_(nextPow2(capacityFrames)), mask_(cap_ - 1), data_(cap_ * 2, 0.0f) {}

    // Called ONLY by RT audio thread
    size_t push(const float* L, const float* R, size_t frames) noexcept {
        const size_t h = head_.load(std::memory_order_relaxed);
        const size_t t = tail_.load(std::memory_order_acquire);
        const size_t freeFrames = cap_ - 1 - ((h - t) & mask_);
        const size_t toWrite = std::min(frames, freeFrames);
        if (toWrite < frames) {
            overruns_.fetch_add(1, std::memory_order_relaxed);
        }
        if (toWrite == 0) return 0;
        // At most two contiguous spans, with no per-frame modulo or null check.
        const size_t first = std::min(toWrite, cap_ - h);
        const auto writeSpan = [&](float* dst, size_t offset, size_t count) noexcept {
            if (L && R) {
                for (size_t i = 0; i < count; ++i) {
                    dst[i * 2] = L[offset + i];
                    dst[i * 2 + 1] = R[offset + i];
                }
            } else if (L) {
                for (size_t i = 0; i < count; ++i) dst[i * 2] = dst[i * 2 + 1] = L[offset + i];
            } else if (R) {
                for (size_t i = 0; i < count; ++i) { dst[i * 2] = 0.0f; dst[i * 2 + 1] = R[offset + i]; }
            } else {
                std::fill_n(dst, count * 2, 0.0f);
            }
        };
        writeSpan(data_.data() + h * 2, 0, first);
        if (first < toWrite) writeSpan(data_.data(), first, toWrite - first);
        head_.store((h + toWrite) & mask_, std::memory_order_release);
        return toWrite;
    }

    // Called ONLY by disk writer thread
    size_t pop(float* interleavedOut, size_t maxFrames) noexcept {
        const size_t t = tail_.load(std::memory_order_relaxed);
        const size_t h = head_.load(std::memory_order_acquire);
        const size_t avail = (h - t) & mask_;
        const size_t toRead = std::min(maxFrames, avail);
        if (toRead == 0) return 0;
        const size_t first = std::min(toRead, cap_ - t);
        std::memcpy(interleavedOut, data_.data() + t * 2, first * 2 * sizeof(float));
        if (first < toRead)
            std::memcpy(interleavedOut + first * 2, data_.data(), (toRead - first) * 2 * sizeof(float));
        tail_.store((t + toRead) & mask_, std::memory_order_release);
        return toRead;
    }

    void reset() noexcept {
        head_.store(0, std::memory_order_release);
        tail_.store(0, std::memory_order_release);
        overruns_.store(0, std::memory_order_release);
    }

    uint64_t overruns() const noexcept { return overruns_.load(std::memory_order_relaxed); }

private:
    static size_t nextPow2(size_t v) {
        size_t p = 1;
        while (p < v) p <<= 1;
        return p;
    }

    size_t cap_;
    size_t mask_;
    std::vector<float> data_;
    alignas(64) std::atomic<size_t> head_{0};
    alignas(64) std::atomic<size_t> tail_{0};
    std::atomic<uint64_t> overruns_{0};
};

struct WavHeaderSpec {
    uint32_t sampleRate = 48000;
    uint16_t channels = 2;
    bool float32 = true; // true = IEEE Float32, false = PCM24
};

inline uint64_t maxWavFrames(const WavHeaderSpec& spec) {
    return (UINT32_MAX - 36ULL) / (spec.channels * (spec.float32 ? 4 : 3));
}

inline bool writeWavHeader(FILE* f, uint64_t totalFrames, const WavHeaderSpec& spec) {
    const uint16_t bitsPerSample = spec.float32 ? 32 : 24;
    const uint16_t audioFormat = spec.float32 ? 3 : 1;
    const uint16_t blockAlign = static_cast<uint16_t>(spec.channels * (bitsPerSample / 8));
    const uint32_t byteRate = spec.sampleRate * blockAlign;
    if (totalFrames > maxWavFrames(spec)) return false;
    const uint32_t dataBytes = static_cast<uint32_t>(totalFrames * blockAlign);
    const uint32_t riffSize = 36 + dataBytes;

    uint8_t hdr[44];
    std::memcpy(hdr + 0, "RIFF", 4);
    std::memcpy(hdr + 4, &riffSize, 4);
    std::memcpy(hdr + 8, "WAVE", 4);
    std::memcpy(hdr + 12, "fmt ", 4);
    uint32_t fmtSize = 16;
    std::memcpy(hdr + 16, &fmtSize, 4);
    std::memcpy(hdr + 20, &audioFormat, 2);
    std::memcpy(hdr + 22, &spec.channels, 2);
    std::memcpy(hdr + 24, &spec.sampleRate, 4);
    std::memcpy(hdr + 28, &byteRate, 4);
    std::memcpy(hdr + 32, &blockAlign, 2);
    std::memcpy(hdr + 34, &bitsPerSample, 2);
    std::memcpy(hdr + 36, "data", 4);
    std::memcpy(hdr + 40, &dataBytes, 4);

    return std::fseek(f, 0, SEEK_SET) == 0 && std::fwrite(hdr, 1, sizeof(hdr), f) == sizeof(hdr);
}

struct TrackRecordingTarget {
    int32_t trackId = 0;
    std::string filePath;
    bool stereo = true;
    int32_t trimSamplesRemaining = 0; // 0 when nonDestructive == true
    int32_t compensationOffsetSamples = 0;
    int64_t projectStartSample = 0;
    uint64_t clockEpoch = 1;
    bool nonDestructive = false;
    SpscAudioRing* ring = nullptr;
    FILE* file = nullptr;
    uint64_t framesWritten = 0;
    uint64_t framesTrimmed = 0;
    bool writeFailed = false;
};

struct FinishedRecordingInfo {
    int32_t trackId = 0;
    std::string filePath;
    uint64_t framesWritten = 0;
    uint64_t framesTrimmed = 0;
    bool writeFailed = false;
    uint64_t ringOverruns = 0;
    int64_t firstDeviceSamplePos = -1;
    int64_t lastDeviceSamplePos = -1;
    int64_t projectStartSample = 0;
    uint64_t clockEpoch = 1;
    int32_t compensationOffsetSamples = 0;
    uint32_t sampleRate = 48000;
    uint16_t channels = 2;
    bool nonDestructive = false;
};

class AsyncMultitrackDiskWriter {
public:
    AsyncMultitrackDiskWriter() = default;
    ~AsyncMultitrackDiskWriter() { stopAndFinalize(); }

    bool start(std::vector<TrackRecordingTarget> targets, uint32_t sampleRate) {
        stopAndFinalize();
        sampleRate_ = sampleRate;
        targets_ = std::move(targets);
        for (auto& t : targets_) {
            t.file = std::fopen(t.filePath.c_str(), "wb");
            if (!t.file) {
                closeAllFiles();
                return false;
            }
            WavHeaderSpec spec{sampleRate_, static_cast<uint16_t>(t.stereo ? 2 : 1), true};
            if (!writeWavHeader(t.file, 0, spec) || std::fflush(t.file) != 0) {
                closeAllFiles();
                return false;
            }
            t.framesWritten = 0;
            t.framesTrimmed = 0;
        }
        stopFlag_.store(false, std::memory_order_release);
        running_.store(true, std::memory_order_release);
        worker_ = std::thread([this]() { writerLoop(); });
        return true;
    }

    std::vector<FinishedRecordingInfo> stopAndFinalize() {
        std::vector<FinishedRecordingInfo> result;
        if (!running_.load(std::memory_order_acquire) && !worker_.joinable()) {
            return result;
        }
        stopFlag_.store(true, std::memory_order_release);
        if (worker_.joinable()) {
            worker_.join();
        }
        running_.store(false, std::memory_order_release);

        // Final drain + header rewrite
        drainOnce();
        for (auto& t : targets_) {
            if (t.file) {
                WavHeaderSpec spec{sampleRate_, static_cast<uint16_t>(t.stereo ? 2 : 1), true};
                if (!writeWavHeader(t.file, t.framesWritten, spec)) t.writeFailed = true;
                if (std::fclose(t.file) != 0) t.writeFailed = true;
                t.file = nullptr;
            }
            FinishedRecordingInfo info{};
            info.trackId = t.trackId;
            info.filePath = t.filePath;
            info.framesWritten = t.framesWritten;
            info.framesTrimmed = t.framesTrimmed;
            info.writeFailed = t.writeFailed;
            info.ringOverruns = t.ring ? t.ring->overruns() : 0;
            info.projectStartSample = t.projectStartSample;
            info.clockEpoch = t.clockEpoch;
            info.compensationOffsetSamples = t.compensationOffsetSamples;
            info.sampleRate = sampleRate_;
            info.channels = static_cast<uint16_t>(t.stereo ? 2 : 1);
            info.nonDestructive = t.nonDestructive;
            result.push_back(std::move(info));
        }
        targets_.clear();
        return result;
    }

    bool isRunning() const noexcept { return running_.load(std::memory_order_acquire); }

private:
    void closeAllFiles() {
        for (auto& t : targets_) {
            if (t.file) {
                std::fclose(t.file);
                t.file = nullptr;
            }
        }
        targets_.clear();
    }

    void drainOnce() {
        constexpr size_t kChunkFrames = 2048;
        float interleaved[kChunkFrames * 2];
        float monoBuf[kChunkFrames];

        for (auto& t : targets_) {
            if (!t.ring || !t.file || t.writeFailed) continue;
            while (true) {
                const size_t n = t.ring->pop(interleaved, kChunkFrames);
                if (n == 0) break;

                size_t startIdx = 0;
                if (t.trimSamplesRemaining > 0) {
                    const size_t skip = std::min<size_t>(n, static_cast<size_t>(t.trimSamplesRemaining));
                    t.trimSamplesRemaining -= static_cast<int32_t>(skip);
                    t.framesTrimmed += skip;
                    startIdx = skip;
                }
                const size_t keep = n - startIdx;
                if (keep == 0) continue;

                const WavHeaderSpec spec{sampleRate_, static_cast<uint16_t>(t.stereo ? 2 : 1), true};
                if (keep > maxWavFrames(spec) - t.framesWritten) {
                    t.writeFailed = true;
                    break;
                }
                size_t written;
                if (t.stereo) {
                    written = std::fwrite(interleaved + startIdx * 2, sizeof(float) * 2, keep, t.file);
                } else {
                    for (size_t i = 0; i < keep; ++i) {
                        monoBuf[i] = interleaved[(startIdx + i) * 2];
                    }
                    written = std::fwrite(monoBuf, sizeof(float), keep, t.file);
                }
                t.framesWritten += written;
                if (written != keep) {
                    t.writeFailed = true;
                    break;
                }
            }
        }
    }

    void writerLoop() {
        while (!stopFlag_.load(std::memory_order_acquire)) {
            drainOnce();
            std::this_thread::sleep_for(std::chrono::milliseconds(8));
        }
        drainOnce();
    }

    uint32_t sampleRate_ = 48000;
    std::vector<TrackRecordingTarget> targets_;
    std::atomic<bool> stopFlag_{false};
    std::atomic<bool> running_{false};
    std::thread worker_;
};

} // namespace jmc::engine
