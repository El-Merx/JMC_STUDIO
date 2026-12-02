#pragma once
/**
 * JMC Studio ATLAS 4.0 — Native WAV Clip Loader (PCM16 / PCM24 / PCM32 / IEEE Float32).
 * Loads real WAV files (recordings, stems, backing tracks, video audio) off the RT thread
 * and resamples to the engine sample rate when required.
 */
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

namespace jmc::engine {

struct LoadedWavClip {
    uint32_t sourceSampleRate = 48000;
    uint16_t sourceChannels = 2;
    std::vector<float> left;
    std::vector<float> right;
};

inline bool loadWavFileToStereoFloat(const std::string& filePath,
                                     double targetSampleRate,
                                     LoadedWavClip& out,
                                     std::string& errOut) {
    FILE* f = std::fopen(filePath.c_str(), "rb");
    if (!f) {
        errOut = "No se pudo abrir archivo WAV: " + filePath;
        return false;
    }

    uint8_t riff[12];
    if (std::fread(riff, 1, 12, f) != 12 || std::memcmp(riff, "RIFF", 4) != 0 || std::memcmp(riff + 8, "WAVE", 4) != 0) {
        std::fclose(f);
        errOut = "Cabecera RIFF/WAVE invalida: " + filePath;
        return false;
    }

    uint16_t audioFormat = 0;
    uint16_t channels = 0;
    uint32_t sampleRate = 0;
    uint16_t bitsPerSample = 0;
    bool foundFmt = false;
    bool foundData = false;
    std::vector<uint8_t> rawData;

    while (!std::feof(f)) {
        uint8_t hdr[8];
        if (std::fread(hdr, 1, 8, f) != 8) break;
        uint32_t chunkSize = 0;
        std::memcpy(&chunkSize, hdr + 4, 4);

        if (std::memcmp(hdr, "fmt ", 4) == 0 && chunkSize >= 16) {
            std::vector<uint8_t> fmt(chunkSize);
            if (std::fread(fmt.data(), 1, chunkSize, f) != chunkSize) break;
            std::memcpy(&audioFormat, fmt.data() + 0, 2);
            std::memcpy(&channels, fmt.data() + 2, 2);
            std::memcpy(&sampleRate, fmt.data() + 4, 4);
            std::memcpy(&bitsPerSample, fmt.data() + 14, 2);
            if (audioFormat == 0xFFFE && chunkSize >= 40) {
                // WAVE_FORMAT_EXTENSIBLE: check first 2 bytes of SubFormat GUID (1=PCM, 3=IEEE_FLOAT)
                uint16_t subTag = 0;
                std::memcpy(&subTag, fmt.data() + 24, 2);
                audioFormat = subTag;
            }
            foundFmt = true;
            if (chunkSize & 1) std::fseek(f, 1, SEEK_CUR);
        } else if (std::memcmp(hdr, "data", 4) == 0) {
            rawData.resize(chunkSize);
            const size_t got = std::fread(rawData.data(), 1, chunkSize, f);
            rawData.resize(got);
            foundData = true;
            break;
        } else {
            std::fseek(f, static_cast<long>(chunkSize + (chunkSize & 1)), SEEK_CUR);
        }
    }
    std::fclose(f);

    if (!foundFmt || !foundData || channels == 0 || sampleRate == 0 || bitsPerSample == 0) {
        errOut = "Formato WAV incompleto o no soportado: " + filePath;
        return false;
    }

    const size_t bytesPerSample = bitsPerSample / 8;
    const size_t blockAlign = bytesPerSample * channels;
    if (blockAlign == 0) {
        errOut = "BlockAlign invalido en WAV.";
        return false;
    }

    const size_t srcFrames = rawData.size() / blockAlign;
    std::vector<float> srcL(srcFrames, 0.0f);
    std::vector<float> srcR(srcFrames, 0.0f);

    auto decodeSample = [&](const uint8_t* p) -> float {
        if (audioFormat == 3 && bitsPerSample == 32) {
            float v = 0.0f;
            std::memcpy(&v, p, 4);
            return std::isfinite(v) ? v : 0.0f;
        }
        if (audioFormat == 1 && bitsPerSample == 16) {
            int16_t v = 0;
            std::memcpy(&v, p, 2);
            return static_cast<float>(v) / 32768.0f;
        }
        if (audioFormat == 1 && bitsPerSample == 24) {
            int32_t v = (static_cast<int32_t>(p[0]) << 8) |
                        (static_cast<int32_t>(p[1]) << 16) |
                        (static_cast<int32_t>(p[2]) << 24);
            return static_cast<float>(v) / 2147483648.0f;
        }
        if (audioFormat == 1 && bitsPerSample == 32) {
            int32_t v = 0;
            std::memcpy(&v, p, 4);
            return static_cast<float>(v) / 2147483648.0f;
        }
        return 0.0f;
    };

    for (size_t i = 0; i < srcFrames; ++i) {
        const uint8_t* frame = rawData.data() + i * blockAlign;
        const float l = decodeSample(frame);
        const float r = (channels >= 2) ? decodeSample(frame + bytesPerSample) : l;
        srcL[i] = l;
        srcR[i] = r;
    }

    out.sourceSampleRate = sampleRate;
    out.sourceChannels = channels;

    const double dstSr = targetSampleRate > 0.0 ? targetSampleRate : static_cast<double>(sampleRate);
    if (std::fabs(dstSr - static_cast<double>(sampleRate)) < 1.0 || srcFrames < 2) {
        out.left = std::move(srcL);
        out.right = std::move(srcR);
    } else {
        const double ratio = static_cast<double>(sampleRate) / dstSr;
        const size_t dstFrames = static_cast<size_t>(std::llround(static_cast<double>(srcFrames) / ratio));
        out.left.resize(dstFrames);
        out.right.resize(dstFrames);
        for (size_t i = 0; i < dstFrames; ++i) {
            const double pos = static_cast<double>(i) * ratio;
            const size_t idx0 = std::min(srcFrames - 1, static_cast<size_t>(pos));
            const size_t idx1 = std::min(srcFrames - 1, idx0 + 1);
            const float frac = static_cast<float>(pos - static_cast<double>(idx0));
            out.left[i] = srcL[idx0] + (srcL[idx1] - srcL[idx0]) * frac;
            out.right[i] = srcR[idx0] + (srcR[idx1] - srcR[idx0]) * frac;
        }
    }
    return true;
}

} // namespace jmc::engine
