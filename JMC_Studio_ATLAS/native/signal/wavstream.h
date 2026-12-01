#pragma once
// Streaming mono WAV writer (float32 or PCM24) with header patch on close.
// One file per armed channel keeps every file below 4 GiB even for 60-minute takes.
#include <cmath>
#include <algorithm>
#include <limits>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>
#include "../vst3/common/wav_io.h"

namespace jmcsig {

class WavStreamWriter {
public:
    bool open(const std::string& path, uint32_t sampleRate, bool pcm24) {
        f_ = jmc::detail::openFileUtf8(path, "wb");
        if (!f_) return false;
        sr_ = sampleRate;
        pcm24_ = pcm24;
        uint8_t hdr[44] = {};
        if (std::fwrite(hdr, 1, sizeof(hdr), f_) != sizeof(hdr)) { std::fclose(f_); f_ = nullptr; return false; }
        frames_ = 0;
        failed_ = false;
        return true;
    }
    bool write(const float* x, size_t n) {
        const uint64_t maxFrames = (uint64_t(UINT32_MAX) - 37) / (pcm24_ ? 3u : 4u);
        if (!f_ || failed_ || n > maxFrames - frames_) { failed_ = true; return false; }
        for (size_t i=0;i<n;i++) if (!std::isfinite(x[i])) { failed_=true; return false; }
        if (!pcm24_) {
            if (std::fwrite(x, sizeof(float), n, f_) != n) { failed_ = true; return false; }
        } else {
            tmp_.resize(n * 3);
            for (size_t i = 0; i < n; ++i) {
                float v = x[i] > 1.0f ? 1.0f : (x[i] < -1.0f ? -1.0f : x[i]);
                int32_t s = static_cast<int32_t>(std::max(-8388608L, std::min(8388607L, std::lrintf(v * 8388608.0f))));
                tmp_[i * 3] = static_cast<uint8_t>(s & 0xFF);
                tmp_[i * 3 + 1] = static_cast<uint8_t>((s >> 8) & 0xFF);
                tmp_[i * 3 + 2] = static_cast<uint8_t>((s >> 16) & 0xFF);
            }
            if (std::fwrite(tmp_.data(), 1, tmp_.size(), f_) != tmp_.size()) { failed_ = true; return false; }
        }
        frames_ += n;
        return true;
    }
    bool close() {
        if (!f_) return !failed_;
        uint32_t bps = pcm24_ ? 3 : 4;
        uint32_t dataBytes = static_cast<uint32_t>(frames_ * bps);
        uint8_t h[44];
        auto p32 = [&](int o, uint32_t v) { for (int i = 0; i < 4; ++i) h[o + i] = static_cast<uint8_t>((v >> (8 * i)) & 0xFF); };
        auto p16 = [&](int o, uint16_t v) { h[o] = static_cast<uint8_t>(v & 0xFF); h[o + 1] = static_cast<uint8_t>(v >> 8); };
        std::memcpy(h, "RIFF", 4); p32(4, 36 + dataBytes + (dataBytes & 1u)); std::memcpy(h + 8, "WAVEfmt ", 8); p32(16, 16);
        p16(20, pcm24_ ? 1 : 3); p16(22, 1); p32(24, sr_); p32(28, sr_ * bps); p16(32, static_cast<uint16_t>(bps)); p16(34, static_cast<uint16_t>(bps * 8));
        std::memcpy(h + 36, "data", 4); p32(40, dataBytes);
        bool ok = !failed_;
        if ((dataBytes & 1u) && std::fputc(0, f_) == EOF) ok = false;
        if (std::fflush(f_) != 0) ok = false;
        if (std::fseek(f_, 0, SEEK_SET) != 0) ok = false;
        else if (std::fwrite(h, 1, 44, f_) != 44) ok = false;
        if (std::fclose(f_) != 0) ok = false;
        f_ = nullptr;
        return ok;
    }
    uint64_t frames() const { return frames_; }

private:
    FILE* f_ = nullptr;
    uint32_t sr_ = 48000;
    bool pcm24_ = false;
    bool failed_ = false;
    uint64_t frames_ = 0;
    std::vector<uint8_t> tmp_;
};

}  // namespace jmcsig
