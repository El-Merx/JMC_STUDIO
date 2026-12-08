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
#include <filesystem>
#include <fstream>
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
    // File I/O stays on the control thread. Never allocate a whole raw WAV
    // alongside its decoded PCM. Validate all chunk bounds before allocation.
    std::ifstream f(std::filesystem::u8path(filePath), std::ios::binary);
    if (!f) {
        errOut = "No se pudo abrir archivo WAV: " + filePath;
        return false;
    }
    f.seekg(0, std::ios::end);
    const auto fileBytes = static_cast<std::streamoff>(f.tellg());
    f.seekg(0);
    uint8_t riff[12];
    if (fileBytes < 12 || !f.read(reinterpret_cast<char*>(riff), sizeof(riff)) ||
        std::memcmp(riff, "RIFF", 4) != 0 || std::memcmp(riff + 8, "WAVE", 4) != 0) {
        errOut = "Cabecera RIFF/WAVE invalida: " + filePath;
        return false;
    }
    uint16_t audioFormat = 0, channels = 0, bitsPerSample = 0, declaredAlign = 0;
    uint32_t sampleRate = 0, dataBytes = 0;
    bool foundFmt = false, foundData = false;
    std::streamoff dataOffset = 0;
    while (f && static_cast<std::streamoff>(f.tellg()) <= fileBytes - 8) {
        uint8_t hdr[8];
        if (!f.read(reinterpret_cast<char*>(hdr), sizeof(hdr))) break;
        uint32_t chunkSize = 0;
        std::memcpy(&chunkSize, hdr + 4, 4);
        const auto payload = static_cast<std::streamoff>(f.tellg());
        const auto end = payload + static_cast<std::streamoff>(chunkSize);
        if (payload < 0 || end > fileBytes) {
            errOut = "Chunk WAV truncado: " + filePath;
            return false;
        }
        if (std::memcmp(hdr, "fmt ", 4) == 0 && chunkSize >= 16) {
            uint8_t fmt[40]{};
            const auto readBytes = std::min<uint32_t>(chunkSize, sizeof(fmt));
            if (!f.read(reinterpret_cast<char*>(fmt), readBytes)) break;
            std::memcpy(&audioFormat, fmt, 2);
            std::memcpy(&channels, fmt + 2, 2);
            std::memcpy(&sampleRate, fmt + 4, 4);
            std::memcpy(&declaredAlign, fmt + 12, 2);
            std::memcpy(&bitsPerSample, fmt + 14, 2);
            if (audioFormat == 0xFFFE && chunkSize >= 40) std::memcpy(&audioFormat, fmt + 24, 2);
            foundFmt = true;
        } else if (std::memcmp(hdr, "data", 4) == 0 && !foundData) {
            dataOffset = payload;
            dataBytes = chunkSize;
            foundData = true;
        }
        if (foundFmt && foundData) break;
        f.seekg(end + (chunkSize & 1u));
    }
    const bool supported = (audioFormat == 3 && bitsPerSample == 32) ||
        (audioFormat == 1 && (bitsPerSample == 16 || bitsPerSample == 24 || bitsPerSample == 32));
    if (!foundFmt || !foundData || !supported || channels == 0 || channels > 64 ||
        sampleRate < 8000 || sampleRate > 384000) {
        errOut = "Formato WAV incompleto o no soportado: " + filePath;
        return false;
    }
    const size_t bytesPerSample = bitsPerSample / 8;
    const size_t blockAlign = bytesPerSample * channels;
    if (declaredAlign != blockAlign || dataBytes % blockAlign != 0 || dataBytes == 0) {
        errOut = "BlockAlign o longitud de PCM invalida en WAV.";
        return false;
    }
    const size_t srcFrames = dataBytes / blockAlign;
    std::vector<float> srcL(srcFrames), srcR(srcFrames);
    f.clear();
    f.seekg(dataOffset);
    constexpr size_t kBatchFrames = 4096;
    std::vector<uint8_t> rawData(kBatchFrames * blockAlign);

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

    for (size_t pos = 0; pos < srcFrames;) {
        const size_t n = std::min(kBatchFrames, srcFrames - pos);
        if (!f.read(reinterpret_cast<char*>(rawData.data()), static_cast<std::streamsize>(n * blockAlign))) {
            errOut = "Lectura PCM incompleta: " + filePath;
            return false;
        }
        for (size_t i = 0; i < n; ++i) {
            const auto* frame = rawData.data() + i * blockAlign;
            const float l = decodeSample(frame);
            srcL[pos + i] = l;
            srcR[pos + i] = channels >= 2 ? decodeSample(frame + bytesPerSample) : l;
        }
        pos += n;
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
