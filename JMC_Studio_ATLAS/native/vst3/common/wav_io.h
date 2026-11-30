#pragma once
// JMC Studio ATLAS — Multi-format RIFF/WAVE Reader & Writer (Float32 / PCM24 / PCM16 / Extensible)

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <string>
#include <vector>

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#endif

namespace jmc {

struct WavBuffer {
    uint32_t sampleRate = 48000;
    uint16_t channels = 2;
    size_t frames = 0;
    // Planar channel buffers: planar[ch][frame]
    std::vector<std::vector<float>> planar;

    void allocate(uint16_t ch, size_t numFrames, uint32_t sr) {
        sampleRate = sr;
        channels = ch;
        frames = numFrames;
        planar.assign(ch, std::vector<float>(numFrames, 0.0f));
    }
};

namespace detail {
inline FILE* openFileUtf8(const std::string& path, const char* mode) {
#ifdef _WIN32
    int wlen = MultiByteToWideChar(CP_UTF8, 0, path.c_str(), -1, nullptr, 0);
    int mlen = MultiByteToWideChar(CP_UTF8, 0, mode, -1, nullptr, 0);
    if (wlen > 0 && mlen > 0) {
        std::wstring wpath(static_cast<size_t>(wlen), L'\0');
        std::wstring wmode(static_cast<size_t>(mlen), L'\0');
        MultiByteToWideChar(CP_UTF8, 0, path.c_str(), -1, &wpath[0], wlen);
        MultiByteToWideChar(CP_UTF8, 0, mode, -1, &wmode[0], mlen);
        return _wfopen(wpath.c_str(), wmode.c_str());
    }
#endif
    return std::fopen(path.c_str(), mode);
}

inline uint16_t readLE16(const uint8_t* p) {
    return static_cast<uint16_t>(p[0] | (static_cast<uint16_t>(p[1]) << 8));
}
inline uint32_t readLE32(const uint8_t* p) {
    return static_cast<uint32_t>(p[0]) |
           (static_cast<uint32_t>(p[1]) << 8) |
           (static_cast<uint32_t>(p[2]) << 16) |
           (static_cast<uint32_t>(p[3]) << 24);
}
inline void writeLE16(uint8_t* p, uint16_t v) {
    p[0] = static_cast<uint8_t>(v & 0xFF);
    p[1] = static_cast<uint8_t>((v >> 8) & 0xFF);
}
inline void writeLE32(uint8_t* p, uint32_t v) {
    p[0] = static_cast<uint8_t>(v & 0xFF);
    p[1] = static_cast<uint8_t>((v >> 8) & 0xFF);
    p[2] = static_cast<uint8_t>((v >> 16) & 0xFF);
    p[3] = static_cast<uint8_t>((v >> 24) & 0xFF);
}
} // namespace detail

inline bool readWavFile(const std::string& path, WavBuffer& out, std::string& err) {
    FILE* f = detail::openFileUtf8(path, "rb");
    if (!f) {
        err = "Cannot open input WAV: " + path;
        return false;
    }
    std::fseek(f, 0, SEEK_END);
    long fileSize = std::ftell(f);
    std::fseek(f, 0, SEEK_SET);
    if (fileSize < 44) {
        std::fclose(f);
        err = "WAV file too small: " + path;
        return false;
    }
    std::vector<uint8_t> raw(static_cast<size_t>(fileSize));
    if (std::fread(raw.data(), 1, raw.size(), f) != raw.size()) {
        std::fclose(f);
        err = "Failed reading WAV bytes: " + path;
        return false;
    }
    std::fclose(f);

    if (std::memcmp(raw.data(), "RIFF", 4) != 0 || std::memcmp(raw.data() + 8, "WAVE", 4) != 0) {
        err = "Invalid RIFF/WAVE signature: " + path;
        return false;
    }

    uint16_t audioFormat = 0;
    uint16_t channels = 0;
    uint32_t sampleRate = 0;
    uint16_t bitsPerSample = 0;
    uint16_t blockAlign = 0;
    const uint8_t* dataPtr = nullptr;
    size_t dataSize = 0;

    size_t pos = 12;
    while (pos + 8 <= raw.size()) {
        const uint8_t* chunkHdr = raw.data() + pos;
        uint32_t chunkSize = detail::readLE32(chunkHdr + 4);
        size_t payloadPos = pos + 8;
        if (payloadPos > raw.size()) break;
        size_t safeSize = std::min<size_t>(chunkSize, raw.size() - payloadPos);

        if (std::memcmp(chunkHdr, "fmt ", 4) == 0 && safeSize >= 16) {
            const uint8_t* fmt = raw.data() + payloadPos;
            audioFormat = detail::readLE16(fmt + 0);
            channels = detail::readLE16(fmt + 2);
            sampleRate = detail::readLE32(fmt + 4);
            blockAlign = detail::readLE16(fmt + 12);
            bitsPerSample = detail::readLE16(fmt + 14);
            if (audioFormat == 0xFFFE && safeSize >= 40) {
                // WAVE_FORMAT_EXTENSIBLE SubFormat first 2 bytes
                audioFormat = detail::readLE16(fmt + 24);
            }
        } else if (std::memcmp(chunkHdr, "data", 4) == 0) {
            dataPtr = raw.data() + payloadPos;
            dataSize = safeSize;
        }
        size_t advance = static_cast<size_t>(chunkSize) + (chunkSize & 1u);
        if (payloadPos + advance < payloadPos) break;
        pos = payloadPos + advance;
    }

    if (!dataPtr || channels == 0 || channels > 64 || sampleRate < 8000 || sampleRate > 384000) {
        err = "Missing or unsupported fmt/data chunk in WAV: " + path;
        return false;
    }
    uint16_t bytesPerSample = bitsPerSample / 8;
    if (bytesPerSample == 0) {
        err = "Invalid bitsPerSample in WAV";
        return false;
    }
    size_t frameBytes = blockAlign >= channels * bytesPerSample ? blockAlign : static_cast<size_t>(channels) * bytesPerSample;
    size_t numFrames = dataSize / frameBytes;
    out.allocate(channels, numFrames, sampleRate);

    for (size_t i = 0; i < numFrames; ++i) {
        const uint8_t* frame = dataPtr + i * frameBytes;
        for (uint16_t c = 0; c < channels; ++c) {
            const uint8_t* sp = frame + c * bytesPerSample;
            float sample = 0.0f;
            if (audioFormat == 3 && bitsPerSample == 32) {
                std::memcpy(&sample, sp, 4);
            } else if (audioFormat == 3 && bitsPerSample == 64) {
                double d = 0.0;
                std::memcpy(&d, sp, 8);
                sample = static_cast<float>(d);
            } else if (audioFormat == 1 && bitsPerSample == 16) {
                int16_t v = static_cast<int16_t>(detail::readLE16(sp));
                sample = static_cast<float>(v) / 32768.0f;
            } else if (audioFormat == 1 && bitsPerSample == 24) {
                int32_t v = static_cast<int32_t>(sp[0]) |
                            (static_cast<int32_t>(sp[1]) << 8) |
                            (static_cast<int32_t>(static_cast<int8_t>(sp[2])) << 16);
                sample = static_cast<float>(v) / 8388608.0f;
            } else if (audioFormat == 1 && bitsPerSample == 32) {
                int32_t v = static_cast<int32_t>(detail::readLE32(sp));
                sample = static_cast<float>(static_cast<double>(v) / 2147483648.0);
            } else if (audioFormat == 1 && bitsPerSample == 8) {
                sample = (static_cast<float>(sp[0]) - 128.0f) / 128.0f;
            } else {
                err = "Unsupported WAV sample format";
                return false;
            }
            if (!std::isfinite(sample)) sample = 0.0f;
            out.planar[c][i] = sample;
        }
    }
    return true;
}

inline bool writeWavFile(const std::string& path,
                         const WavBuffer& buf,
                         const std::string& format, // "float32", "pcm24", "pcm16"
                         std::string& err) {
    FILE* f = detail::openFileUtf8(path, "wb");
    if (!f) {
        err = "Cannot open output WAV for writing: " + path;
        return false;
    }

    uint16_t audioFmt = 3;
    uint16_t bits = 32;
    if (format == "pcm24") {
        audioFmt = 1;
        bits = 24;
    } else if (format == "pcm16") {
        audioFmt = 1;
        bits = 16;
    }

    uint16_t channels = buf.channels;
    uint16_t bytesPerSample = bits / 8;
    uint16_t blockAlign = channels * bytesPerSample;
    uint32_t byteRate = buf.sampleRate * blockAlign;
    uint32_t dataBytes = static_cast<uint32_t>(buf.frames * blockAlign);
    uint32_t riffSize = 36 + dataBytes;

    uint8_t header[44];
    std::memcpy(header + 0, "RIFF", 4);
    detail::writeLE32(header + 4, riffSize);
    std::memcpy(header + 8, "WAVE", 4);
    std::memcpy(header + 12, "fmt ", 4);
    detail::writeLE32(header + 16, 16);
    detail::writeLE16(header + 20, audioFmt);
    detail::writeLE16(header + 22, channels);
    detail::writeLE32(header + 24, buf.sampleRate);
    detail::writeLE32(header + 28, byteRate);
    detail::writeLE16(header + 32, blockAlign);
    detail::writeLE16(header + 34, bits);
    std::memcpy(header + 36, "data", 4);
    detail::writeLE32(header + 40, dataBytes);

    if (std::fwrite(header, 1, 44, f) != 44) {
        std::fclose(f);
        err = "Failed writing WAV header";
        return false;
    }

    std::vector<uint8_t> chunk;
    constexpr size_t kChunkFrames = 4096;
    chunk.resize(kChunkFrames * blockAlign);

    size_t writtenFrames = 0;
    while (writtenFrames < buf.frames) {
        size_t batch = std::min<size_t>(kChunkFrames, buf.frames - writtenFrames);
        uint8_t* dst = chunk.data();
        for (size_t i = 0; i < batch; ++i) {
            size_t fIdx = writtenFrames + i;
            for (uint16_t c = 0; c < channels; ++c) {
                float s = (c < buf.planar.size() && fIdx < buf.planar[c].size()) ? buf.planar[c][fIdx] : 0.0f;
                if (!std::isfinite(s)) s = 0.0f;
                if (audioFmt == 3) {
                    std::memcpy(dst, &s, 4);
                    dst += 4;
                } else if (bits == 24) {
                    float clamped = std::max(-1.0f, std::min(1.0f, s));
                    int32_t iv = static_cast<int32_t>(std::llround(static_cast<double>(clamped) * 8388607.0));
                    dst[0] = static_cast<uint8_t>(iv & 0xFF);
                    dst[1] = static_cast<uint8_t>((iv >> 8) & 0xFF);
                    dst[2] = static_cast<uint8_t>((iv >> 16) & 0xFF);
                    dst += 3;
                } else {
                    float clamped = std::max(-1.0f, std::min(1.0f, s));
                    int16_t iv = static_cast<int16_t>(std::llround(static_cast<double>(clamped) * 32767.0));
                    detail::writeLE16(dst, static_cast<uint16_t>(iv));
                    dst += 2;
                }
            }
        }
        size_t bytesToWrite = batch * blockAlign;
        if (std::fwrite(chunk.data(), 1, bytesToWrite, f) != bytesToWrite) {
            std::fclose(f);
            err = "Failed writing WAV sample data";
            return false;
        }
        writtenFrames += batch;
    }

    std::fclose(f);
    return true;
}

} // namespace jmc
