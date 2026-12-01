#pragma once
// Portable ASIO negotiation and PCM conversion. No driver calls or allocations.
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>

namespace jmcsig {
inline bool validAsioBlock(int32_t n, int32_t minimum, int32_t maximum, int32_t preferred, int32_t granularity) {
    if (minimum <= 0 || maximum < minimum || n < minimum || n > maximum) return false;
    if (granularity == 0) return n == preferred;
    if (granularity == -1) {
        int64_t candidate = minimum;
        while (candidate < n) candidate *= 2;
        return candidate == n;
    }
    return granularity > 0 && (n - minimum) % granularity == 0;
}
inline int32_t negotiateAsioBlock(uint32_t requested, int32_t minimum, int32_t maximum, int32_t preferred, int32_t granularity) {
    if (!validAsioBlock(preferred, minimum, maximum, preferred, granularity)) return 0;
    if (requested <= static_cast<uint32_t>(INT32_MAX) &&
        validAsioBlock(static_cast<int32_t>(requested), minimum, maximum, preferred, granularity)) return static_cast<int32_t>(requested);
    return preferred;
}
inline float pcm24LE(const uint8_t* p) {
    const uint32_t u = uint32_t(p[0]) | (uint32_t(p[1]) << 8) | (uint32_t(p[2]) << 16);
    const int32_t s = static_cast<int32_t>(u) - ((u & 0x800000u) ? 0x1000000 : 0);
    return static_cast<float>(s) / 8388608.0f;
}
inline float safeOutput(float value) {
    return std::isfinite(value) ? std::max(-1.0f, std::min(1.0f, value)) : 0.0f;
}
// ASIO little-endian sample types. Reject unknown encodings rather than produce misleading silence.
inline size_t asioSampleBytes(int32_t type) {
    switch (type) {
        case 16: return 2;
        case 17: return 3;
        case 18: case 19: case 24: case 25: case 26: case 27: return 4;
        case 20: return 8;
        default: return 0;
    }
}
inline float readAsioSample(const void* data, int32_t type, size_t i) {
    const auto* p = static_cast<const uint8_t*>(data) + i * asioSampleBytes(type);
    switch (type) {
        case 16: { int16_t v; std::memcpy(&v, p, 2); return v / 32768.0f; }
        case 17: return pcm24LE(p);
        case 18: case 24: case 25: case 26: case 27: {
            // ASIOSTInt32LSB16/18/20/24 store the valid bits in the low bits of the 32-bit word.
            uint32_t raw; std::memcpy(&raw, p, 4);
            const int bits = type == 18 ? 32 : type == 24 ? 16 : type == 25 ? 18 : type == 26 ? 20 : 24;
            const uint64_t sign = uint64_t(1) << (bits - 1);
            const uint64_t mask = (sign << 1) - 1;
            const int64_t value = static_cast<int64_t>(raw & mask) - ((raw & sign) ? static_cast<int64_t>(sign << 1) : 0);
            return static_cast<float>(static_cast<double>(value) / static_cast<double>(sign));
        }
        case 19: { float v; std::memcpy(&v, p, 4); return std::isfinite(v) ? v : 0.0f; }
        case 20: { double v; std::memcpy(&v, p, 8); return std::isfinite(v) && std::fabs(v) <= 3.402823466e38 ? static_cast<float>(v) : 0.0f; }
        default: return 0.0f;
    }
}
inline void writeAsioSample(void* data, int32_t type, size_t i, float sample) {
    auto* p = static_cast<uint8_t*>(data) + i * asioSampleBytes(type);
    const double v = safeOutput(sample);
    if (type == 19) { const float f = static_cast<float>(v); std::memcpy(p, &f, 4); return; }
    if (type == 20) { std::memcpy(p, &v, 8); return; }
    const int bits = type == 16 || type == 24 ? 16 : type == 17 || type == 27 ? 24 :
        type == 25 ? 18 : type == 26 ? 20 : type == 18 ? 32 : 0;
    if (!bits) return;
    const int64_t scale = int64_t(1) << (bits - 1);
    const int64_t q = std::max(-scale, std::min(scale - 1, static_cast<int64_t>(std::llround(v * scale))));
    const uint32_t u = static_cast<uint32_t>(q);
    const size_t bytes = asioSampleBytes(type);
    for (size_t b = 0; b < bytes; ++b) p[b] = static_cast<uint8_t>(u >> (8 * b));
}
} // namespace jmcsig
