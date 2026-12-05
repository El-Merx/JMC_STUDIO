#pragma once

#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <string>
#include <utility>
#include <vector>

namespace jmc::engine {

// Native counterpart to SignalDspRack. All buffers are sized on the control thread.
class NativeDspSlot {
    enum class Kind { parametric_eq, graphic_eq, hpf, lpf, compressor, limiter, noise_gate, expander, de_esser, reverb, delay, chorus, flanger, phaser, saturation, distortion, transient_shaper, stereo_width, phase_control, gain, invalid };
    static constexpr double kPi = 3.14159265358979323846;
    static constexpr double kSqrt2 = 1.414213562373095;
    static double max(double a, double b) noexcept { return std::max(a, b); }
    static double min(double a, double b) noexcept { return std::min(a, b); }
    static double dbToLin(double db) noexcept { return std::pow(10.0, db / 20.0); }

    struct Biquad {
      double b0 = 1, b1 = 0, b2 = 0, a1 = 0, a2 = 0;
      double x1 = 0, x2 = 0, y1 = 0, y2 = 0;

      void setPeaking(double fs, double f0, double q, double db) {
        const double A = std::pow(10, db / 40);
        const double w0 = (2 * kPi * min(fs * 0.48, max(10, f0))) / fs;
        const double alpha = std::sin(w0) / (2 * max(0.1, q));
        const double cosw = std::cos(w0);
        const double a0 = 1 + alpha / A;
        b0 = (1 + alpha * A) / a0;
        b1 = (-2 * cosw) / a0;
        b2 = (1 - alpha * A) / a0;
        a1 = (-2 * cosw) / a0;
        a2 = (1 - alpha / A) / a0;
      }
      void setLowShelf(double fs, double f0, double db) {
        const double A = std::pow(10, db / 40);
        const double w0 = (2 * kPi * min(fs * 0.45, max(10, f0))) / fs;
        const double cosw = std::cos(w0);
        const double sq = 2 * std::sqrt(A) * (std::sin(w0) / kSqrt2);
        const double a0 = (A + 1) + (A - 1) * cosw + sq;
        b0 = (A * ((A + 1) - (A - 1) * cosw + sq)) / a0;
        b1 = (2 * A * ((A - 1) - (A + 1) * cosw)) / a0;
        b2 = (A * ((A + 1) - (A - 1) * cosw - sq)) / a0;
        a1 = (-2 * ((A - 1) + (A + 1) * cosw)) / a0;
        a2 = ((A + 1) + (A - 1) * cosw - sq) / a0;
      }
      void setHighShelf(double fs, double f0, double db) {
        const double A = std::pow(10, db / 40);
        const double w0 = (2 * kPi * min(fs * 0.45, max(10, f0))) / fs;
        const double cosw = std::cos(w0);
        const double sq = 2 * std::sqrt(A) * (std::sin(w0) / kSqrt2);
        const double a0 = (A + 1) - (A - 1) * cosw + sq;
        b0 = (A * ((A + 1) + (A - 1) * cosw + sq)) / a0;
        b1 = (-2 * A * ((A - 1) + (A + 1) * cosw)) / a0;
        b2 = (A * ((A + 1) + (A - 1) * cosw - sq)) / a0;
        a1 = (2 * ((A - 1) - (A + 1) * cosw)) / a0;
        a2 = ((A + 1) - (A - 1) * cosw - sq) / a0;
      }
      void setHighPass(double fs, double f0, double q) {
        const double w0 = (2 * kPi * min(fs * 0.48, max(10, f0))) / fs;
        const double cosw = std::cos(w0);
        const double alpha = std::sin(w0) / (2 * max(0.2, q));
        const double a0 = 1 + alpha;
        b0 = ((1 + cosw) / 2) / a0;
        b1 = (-(1 + cosw)) / a0;
        b2 = ((1 + cosw) / 2) / a0;
        a1 = (-2 * cosw) / a0;
        a2 = (1 - alpha) / a0;
      }
      void setLowPass(double fs, double f0, double q) {
        const double w0 = (2 * kPi * min(fs * 0.48, max(10, f0))) / fs;
        const double cosw = std::cos(w0);
        const double alpha = std::sin(w0) / (2 * max(0.2, q));
        const double a0 = 1 + alpha;
        b0 = ((1 - cosw) / 2) / a0;
        b1 = (1 - cosw) / a0;
        b2 = ((1 - cosw) / 2) / a0;
        a1 = (-2 * cosw) / a0;
        a2 = (1 - alpha) / a0;
      }
      void setBandPass(double fs, double f0, double q) {
        const double w0 = (2 * kPi * min(fs * 0.48, max(20, f0))) / fs;
        const double cosw = std::cos(w0);
        const double alpha = std::sin(w0) / (2 * max(0.2, q));
        const double a0 = 1 + alpha;
        b0 = alpha / a0;
        b1 = 0;
        b2 = -alpha / a0;
        a1 = (-2 * cosw) / a0;
        a2 = (1 - alpha) / a0;
      }
      double tick(double x) {
        double y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
        if (!std::isfinite(y) || std::fabs(y) < 1e-24) y = 0.0;
        x2 = x1; x1 = x;
        y2 = y1; y1 = y;
        return y1;
      }
    };
    struct DelayStage { std::vector<float> buf; size_t idx = 0; double lp = 0; };
    static constexpr std::array<std::pair<const char*, int>, 7> GRAPHIC_BANDS{{
        {"b63", 63}, {"b160", 160}, {"b400", 400}, {"b1k", 1000}, {"b2k5", 2500}, {"b6k3", 6300}, {"b12k", 12000}
    }};
    Kind type_;
    double fs;
    std::array<Biquad, 7> biquadsL{}, biquadsR{};
    double env = 0, envFast = 0, envSlow = 0, gainSmooth = 1, lfoPhase = 0;
    double lastFbL = 0, lastFbR = 0;
    std::array<float, 4> apStateL{}, apStateR{};
    std::array<DelayStage, 4> combsL{}, combsR{};
    std::array<DelayStage, 2> apsL{}, apsR{};
    std::vector<float> delayL, delayR, lookL, lookR, dryL, dryR, dryLookL, dryLookR;
    int delayIdx = 0, lookIdx = 0;
    static constexpr std::array<const char*, 48> kParamKeys{{
        "lowFreq", "lowGain", "midFreq", "midGain", "midQ", "highFreq", "highGain",
        "b63", "b160", "b400", "b1k", "b2k5", "b6k3", "b12k",
        "freq", "q", "threshold", "ratio", "attackMs", "releaseMs", "makeupDb",
        "ceilingDb", "driveDb", "rangeDb", "amount", "roomSize", "damping", "preDelayMs",
        "timeMs", "feedback", "pingPong", "toneHz", "rateHz", "depthMs", "minHz", "maxHz",
        "drive", "bias", "outputDb", "attack", "sustain", "width", "monoBassHz",
        "invertL", "invertR", "swapLR", "gainDb", "balance"
    }};
    static int paramIndex(const char* name) noexcept {
        for (size_t i = 0; i < kParamKeys.size(); ++i) {
            const char* a = kParamKeys[i];
            const char* b = name;
            while (*a && *a == *b) { ++a; ++b; }
            if (*a == '\0' && *b == '\0') return static_cast<int>(i);
        }
        return -1;
    }
    // Race-free fixed atomic parameter table: zero std::vector access or allocation on RT thread.
    std::array<std::atomic<double>, 48> paramValues_{};
    std::array<std::atomic<uint8_t>, 48> paramPresent_{};
    std::atomic<bool> bypassed_{false};
    std::atomic<double> wet_{1.0};
    double param(const char* name, double fallback) const noexcept {
        const int idx = paramIndex(name);
        if (idx >= 0 && paramPresent_[static_cast<size_t>(idx)].load(std::memory_order_acquire) != 0) {
            return paramValues_[static_cast<size_t>(idx)].load(std::memory_order_relaxed);
        }
        return fallback;
    }

    static Kind parseKind(const std::string& type) noexcept {
        if (type == "parametric_eq") return Kind::parametric_eq;
        if (type == "graphic_eq") return Kind::graphic_eq;
        if (type == "hpf") return Kind::hpf;
        if (type == "lpf") return Kind::lpf;
        if (type == "compressor") return Kind::compressor;
        if (type == "limiter") return Kind::limiter;
        if (type == "noise_gate") return Kind::noise_gate;
        if (type == "expander") return Kind::expander;
        if (type == "de_esser") return Kind::de_esser;
        if (type == "reverb") return Kind::reverb;
        if (type == "delay") return Kind::delay;
        if (type == "chorus") return Kind::chorus;
        if (type == "flanger") return Kind::flanger;
        if (type == "phaser") return Kind::phaser;
        if (type == "saturation") return Kind::saturation;
        if (type == "distortion") return Kind::distortion;
        if (type == "transient_shaper") return Kind::transient_shaper;
        if (type == "stereo_width") return Kind::stereo_width;
        if (type == "phase_control") return Kind::phase_control;
        if (type == "gain") return Kind::gain;
        return Kind::invalid;
    }

public:
    static bool supports(const std::string& type) noexcept { return parseKind(type) != Kind::invalid; }

    NativeDspSlot(const std::string& type, double sampleRate, int blockSize,
                  const std::vector<std::pair<std::string, double>>& params)
        : type_(parseKind(type)), fs(sampleRate), dryL(blockSize), dryR(blockSize) {
        for (size_t i = 0; i < paramValues_.size(); ++i) {
            paramValues_[i].store(0.0, std::memory_order_relaxed);
            paramPresent_[i].store(0, std::memory_order_relaxed);
        }
        setParamsCopy(params);
        if (type_ == Kind::delay || type_ == Kind::chorus || type_ == Kind::flanger) {
            delayL.resize(static_cast<size_t>(std::ceil(fs * 2)) + 16);
            delayR.resize(delayL.size());
        }
        if (type_ == Kind::limiter) {
            lookL.resize(latencySamples());
            lookR.resize(latencySamples());
            dryLookL.resize(lookL.size());
            dryLookR.resize(lookR.size());
        }
        if (type_ == Kind::reverb) {
            // Pre-delay buffer up to 150 ms
            delayL.resize(static_cast<size_t>(std::ceil(fs * 0.16)) + 16, 0.0f);
            delayR.resize(delayL.size(), 0.0f);
            constexpr int combTunings[] = {1116, 1188, 1277, 1356};
            constexpr int allPassTunings[] = {556, 441};
            auto prepare = [sampleRate](auto& stages, const auto& tunings, int offset, int minimum) {
                for (size_t i = 0; i < stages.size(); ++i)
                    stages[i].buf.resize(static_cast<size_t>(std::max<long>(minimum, std::lround((tunings[i] + offset) * sampleRate / 44100))));
            };
            prepare(combsL, combTunings, 0, 32);
            prepare(combsR, combTunings, 23, 32);
            prepare(apsL, allPassTunings, 0, 16);
            prepare(apsR, allPassTunings, 23, 16);
        }
    }

    // 100% race-free atomic parameter update: safe under arbitrary concurrent RT reads.
    void setParams(std::vector<std::pair<std::string, double>>& params) noexcept {
        setParamsCopy(params);
    }
    void setParamsCopy(const std::vector<std::pair<std::string, double>>& params) noexcept {
        std::array<uint8_t, 48> seen{};
        for (const auto& p : params) {
            const int idx = paramIndex(p.first.c_str());
            if (idx >= 0) {
                paramValues_[static_cast<size_t>(idx)].store(p.second, std::memory_order_relaxed);
                paramPresent_[static_cast<size_t>(idx)].store(1, std::memory_order_release);
                seen[static_cast<size_t>(idx)] = 1;
            }
        }
        for (size_t i = 0; i < paramPresent_.size(); ++i) {
            if (!seen[i]) paramPresent_[i].store(0, std::memory_order_release);
        }
    }
    void setBypassed(bool b) noexcept { bypassed_.store(b, std::memory_order_release); }
    bool isBypassed() const noexcept { return bypassed_.load(std::memory_order_acquire); }
    void setWet(double w) noexcept { wet_.store(std::max(0.0, std::min(1.0, w)), std::memory_order_release); }
    double wet() const noexcept { return wet_.load(std::memory_order_acquire); }
    int latencySamples() const noexcept { return type_ == Kind::limiter ? 64 : 0; }

    void process(float* left, float* right, int n, double wetOverride) noexcept {
        if (bypassed_.load(std::memory_order_acquire)) return;
        const double wet = wetOverride >= 0.0 ? wetOverride : wet_.load(std::memory_order_acquire);
        if (wet <= 0.0 || static_cast<size_t>(n) > dryL.size()) return;
        if (!dryLookL.empty()) {
            auto index = lookIdx;
            for (int i = 0; i < n; ++i) {
                dryL[i] = dryLookL[index];
                dryR[i] = dryLookR[index];
                dryLookL[index] = left[i];
                dryLookR[index] = right[i];
                index = (index + 1) % latencySamples();
            }
        } else if (wet < 0.9999) {
            std::copy_n(left, n, dryL.data());
            std::copy_n(right, n, dryR.data());
        }
        processSlot(left, right, n);
        if (wet < 0.9999) {
            for (int i = 0; i < n; ++i) {
                left[i] = static_cast<float>(dryL[i] * (1.0 - wet) + left[i] * wet);
                right[i] = static_cast<float>(dryR[i] * (1.0 - wet) + right[i] * wet);
            }
        }
    }

private:
    void processSlot(float* L, float* R, int n) noexcept {
    switch (type_) {
      case Kind::parametric_eq: {
        const double lf = param("lowFreq", 100), lg = param("lowGain", 0);
        const double mf = param("midFreq", 1200), mg = param("midGain", 0), mq = param("midQ", 1.2);
        const double hf = param("highFreq", 8000), hg = param("highGain", 0);
        biquadsL[0].setLowShelf(fs, lf, lg); biquadsR[0].setLowShelf(fs, lf, lg);
        biquadsL[1].setPeaking(fs, mf, mq, mg); biquadsR[1].setPeaking(fs, mf, mq, mg);
        biquadsL[2].setHighShelf(fs, hf, hg); biquadsR[2].setHighShelf(fs, hf, hg);
        for (int i = 0; i < n; i++) {
          L[i] = biquadsL[2].tick(biquadsL[1].tick(biquadsL[0].tick(L[i])));
          R[i] = biquadsR[2].tick(biquadsR[1].tick(biquadsR[0].tick(R[i])));
        }
        break;
      }
      case Kind::graphic_eq: {
        for (int b = 0; b < 7; b++) {
          const auto [key, freq] = GRAPHIC_BANDS[b];
          const double g = param(key, 0);
          biquadsL[b].setPeaking(fs, freq, 1.4, g);
          biquadsR[b].setPeaking(fs, freq, 1.4, g);
        }
        for (int i = 0; i < n; i++) {
          double xl = L[i], xr = R[i];
          for (int b = 0; b < 7; b++) {
            xl = biquadsL[b].tick(xl);
            xr = biquadsR[b].tick(xr);
          }
          L[i] = xl; R[i] = xr;
        }
        break;
      }
      case Kind::hpf: {
        const double f = param("freq", 80), q = param("q", 0.707);
        biquadsL[0].setHighPass(fs, f, q); biquadsR[0].setHighPass(fs, f, q);
        for (int i = 0; i < n; i++) { L[i] = biquadsL[0].tick(L[i]); R[i] = biquadsR[0].tick(R[i]); }
        break;
      }
      case Kind::lpf: {
        const double f = param("freq", 16000), q = param("q", 0.707);
        biquadsL[0].setLowPass(fs, f, q); biquadsR[0].setLowPass(fs, f, q);
        for (int i = 0; i < n; i++) { L[i] = biquadsL[0].tick(L[i]); R[i] = biquadsR[0].tick(R[i]); }
        break;
      }
      case Kind::compressor: {
        const double thr = param("threshold", -18);
        const double ratio = max(1, param("ratio", 4));
        const double atk = std::exp(-1 / (max(0.0005, param("attackMs", 10) / 1000) * fs));
        const double rel = std::exp(-1 / (max(0.005, param("releaseMs", 150) / 1000) * fs));
        const double makeup = dbToLin(param("makeupDb", 0));
        for (int i = 0; i < n; i++) {
          const double det = max(std::abs(L[i]), std::abs(R[i]));
          env = det > env ? atk * env + (1 - atk) * det : rel * env + (1 - rel) * det;
          const double db = 20 * std::log10(max(1e-6, env));
          const double over = db - thr;
          const double grDb = over > 0 ? -(over * (1 - 1 / ratio)) : 0;
          const double g = dbToLin(grDb) * makeup;
          L[i] *= g; R[i] *= g;
        }
        break;
      }
      case Kind::limiter: {
        const double ceil = dbToLin(param("ceilingDb", -1.0));
        const double drive = dbToLin(param("driveDb", 0));
        const double rel = std::exp(-1 / (max(0.005, param("releaseMs", 60) / 1000) * fs));
        const int lat = static_cast<int>(lookL.size());
        for (int i = 0; i < n; i++) {
          const double inL = L[i] * drive;
          const double inR = R[i] * drive;
          const double pk = max(std::abs(inL), std::abs(inR));
          const double targetG = pk > ceil ? ceil / pk : 1;
          gainSmooth = targetG < gainSmooth ? targetG : rel * gainSmooth + (1 - rel) * targetG;
          const double outL = lookL[lookIdx] * gainSmooth;
          const double outR = lookR[lookIdx] * gainSmooth;
          lookL[lookIdx] = inL;
          lookR[lookIdx] = inR;
          lookIdx = (lookIdx + 1) % lat;
          L[i] = max(-ceil, min(ceil, outL));
          R[i] = max(-ceil, min(ceil, outR));
        }
        break;
      }
      case Kind::noise_gate: {
        const double thr = param("threshold", -42);
        const double floor = dbToLin(param("rangeDb", -60));
        const double atk = std::exp(-1 / (max(0.0005, param("attackMs", 2) / 1000) * fs));
        const double rel = std::exp(-1 / (max(0.005, param("releaseMs", 80) / 1000) * fs));
        for (int i = 0; i < n; i++) {
          const double det = max(std::abs(L[i]), std::abs(R[i]));
          env = det > env ? 0.5 * env + 0.5 * det : rel * env + (1 - rel) * det;
          const double db = 20 * std::log10(max(1e-6, env));
          const double target = db >= thr ? 1 : floor;
          gainSmooth = target > gainSmooth ? atk * gainSmooth + (1 - atk) * target : rel * gainSmooth + (1 - rel) * target;
          L[i] *= gainSmooth; R[i] *= gainSmooth;
        }
        break;
      }
      case Kind::expander: {
        const double thr = param("threshold", -32);
        const double ratio = max(1, param("ratio", 2.5));
        const double rel = std::exp(-1 / (max(0.005, param("releaseMs", 100) / 1000) * fs));
        for (int i = 0; i < n; i++) {
          const double det = max(std::abs(L[i]), std::abs(R[i]));
          env = det > env ? 0.6 * env + 0.4 * det : rel * env + (1 - rel) * det;
          const double db = 20 * std::log10(max(1e-6, env));
          const double below = thr - db;
          const double grDb = below > 0 ? -min(60, below * (ratio - 1)) : 0;
          const double g = dbToLin(grDb);
          L[i] *= g; R[i] *= g;
        }
        break;
      }
      case Kind::de_esser: {
        const double freq = param("freq", 6500);
        const double thr = param("threshold", -20);
        const double maxCut = param("amount", 8);
        biquadsL[0].setBandPass(fs, freq, 2.0);
        biquadsR[0].setBandPass(fs, freq, 2.0);
        const double rel = std::exp(-1 / (0.04 * fs));
        for (int i = 0; i < n; i++) {
          const double sibL = biquadsL[0].tick(L[i]);
          const double sibR = biquadsR[0].tick(R[i]);
          const double det = max(std::abs(sibL), std::abs(sibR));
          env = det > env ? 0.3 * env + 0.7 * det : rel * env + (1 - rel) * det;
          const double db = 20 * std::log10(max(1e-6, env));
          const double over = max(0, db - thr);
          const double cutDb = min(maxCut, over * 0.75);
          const double atten = 1 - dbToLin(-cutDb);
          L[i] -= sibL * atten;
          R[i] -= sibR * atten;
        }
        break;
      }
      case Kind::reverb: {
        const double fb = min(0.96, 0.5 + param("roomSize", 0.6) * 0.45);
        const double damp = param("damping", 0.45);
        const int pdLen = static_cast<int>(delayL.size());
        const int pdSamples = pdLen > 2
            ? static_cast<int>(max(0.0, min(static_cast<double>(pdLen - 2), std::round(param("preDelayMs", 12) * fs / 1000.0))))
            : 0;
        for (int i = 0; i < n; i++) {
          double monoIn = (L[i] + R[i]) * 0.15;
          if (pdLen > 2 && pdSamples > 0) {
            const int rd = (delayIdx - pdSamples + pdLen) % pdLen;
            const double delayed = delayL[rd];
            delayL[delayIdx] = static_cast<float>(monoIn);
            delayIdx = (delayIdx + 1) % pdLen;
            monoIn = delayed;
          }
          const double inp = monoIn;
          double outL = 0, outR = 0;
          for (int c = 0; c < 4; c++) {
            auto& cl = combsL[c];
            const double yl = cl.buf[cl.idx];
            cl.lp = yl * (1 - damp) + cl.lp * damp;
            if (std::fabs(cl.lp) < 1e-24) cl.lp = 0.0;
            double nextL = inp + cl.lp * fb;
            if (std::fabs(nextL) < 1e-24) nextL = 0.0;
            cl.buf[cl.idx] = static_cast<float>(nextL);
            cl.idx = (cl.idx + 1) % cl.buf.size();
            outL += yl;
            auto& cr = combsR[c];
            const double yr = cr.buf[cr.idx];
            cr.lp = yr * (1 - damp) + cr.lp * damp;
            if (std::fabs(cr.lp) < 1e-24) cr.lp = 0.0;
            double nextR = inp + cr.lp * fb;
            if (std::fabs(nextR) < 1e-24) nextR = 0.0;
            cr.buf[cr.idx] = static_cast<float>(nextR);
            cr.idx = (cr.idx + 1) % cr.buf.size();
            outR += yr;
          }
          for (int a = 0; a < 2; a++) {
            auto& al = apsL[a];
            const double bl = al.buf[al.idx];
            double nextL = outL + bl * 0.5;
            if (std::fabs(nextL) < 1e-24) nextL = 0.0;
            al.buf[al.idx] = static_cast<float>(nextL);
            outL = bl - outL * 0.5;
            al.idx = (al.idx + 1) % al.buf.size();
            auto& ar = apsR[a];
            const double br = ar.buf[ar.idx];
            double nextR = outR + br * 0.5;
            if (std::fabs(nextR) < 1e-24) nextR = 0.0;
            ar.buf[ar.idx] = static_cast<float>(nextR);
            outR = br - outR * 0.5;
            ar.idx = (ar.idx + 1) % ar.buf.size();
          }
          L[i] = static_cast<float>(outL); R[i] = static_cast<float>(outR);
        }
        break;
      }
      case Kind::delay: {
        const int len = static_cast<int>(delayL.size());
        const int dSamples = static_cast<int>(max(1, min(len - 2, std::round(param("timeMs", 320) * fs / 1000))));
        const double fb = max(0, min(0.92, param("feedback", 0.35)));
        const bool pp = param("pingPong", 1) >= 0.5;
        biquadsL[0].setLowPass(fs, param("toneHz", 6000), 0.707);
        biquadsR[0].setLowPass(fs, param("toneHz", 6000), 0.707);
        for (int i = 0; i < n; i++) {
          const int rd = (delayIdx - dSamples + len) % len;
          const double tapL = biquadsL[0].tick(delayL[rd]);
          const double tapR = biquadsR[0].tick(delayR[rd]);
          delayL[delayIdx] = L[i] + (pp ? tapR : tapL) * fb;
          delayR[delayIdx] = R[i] + (pp ? tapL : tapR) * fb;
          delayIdx = (delayIdx + 1) % len;
          L[i] = tapL; R[i] = tapR;
        }
        break;
      }
      case Kind::chorus:
      case Kind::flanger: {
        const int len = static_cast<int>(delayL.size());
        const double rate = param("rateHz", type_ == Kind::chorus ? 0.8 : 0.35);
        const double depth = (param("depthMs", type_ == Kind::chorus ? 4 : 2.2) / 1000) * fs;
        const double base = type_ == Kind::chorus ? 0.015 * fs : 0.001 * fs;
        const double fb = type_ == Kind::flanger ? param("feedback", 0.45) : 0;
        const double inc = (2 * kPi * rate) / fs;
        for (int i = 0; i < n; i++) {
          const double modL = base + depth * (0.5 + 0.5 * std::sin(lfoPhase));
          const double modR = base + depth * (0.5 + 0.5 * std::cos(lfoPhase));
          lfoPhase += inc;
          if (lfoPhase > kPi * 2) lfoPhase -= kPi * 2;
          const auto readInterp = [&](const std::vector<float>& buf, double d) {
            const double p = std::fmod(delayIdx - max(0, min(len - 2, d)) + len, len);
            const int i0 = static_cast<int>(p);
            const double frac = p - i0;
            return buf[i0] * (1 - frac) + buf[(i0 + 1) % len] * frac;
          };
          const double yL = readInterp(delayL, modL);
          const double yR = readInterp(delayR, modR);
          delayL[delayIdx] = L[i] + yL * fb;
          delayR[delayIdx] = R[i] + yR * fb;
          delayIdx = (delayIdx + 1) % len;
          L[i] = 0.5 * (L[i] + yL);
          R[i] = 0.5 * (R[i] + yR);
        }
        break;
      }
      case Kind::phaser: {
        const double rate = param("rateHz", 0.5);
        const double minHz = param("minHz", 300);
        const double maxHz = param("maxHz", 2800);
        const double fb = param("feedback", 0.4);
        const double inc = (2 * kPi * rate) / fs;
        for (int i = 0; i < n; i++) {
          const double f = minHz + (maxHz - minHz) * (0.5 + 0.5 * std::sin(lfoPhase));
          lfoPhase += inc;
          if (lfoPhase > kPi * 2) lfoPhase -= kPi * 2;
          const double t = std::tan((kPi * min(fs * 0.4, f)) / fs);
          const double a = (1 - t) / (1 + t);
          double xl = L[i] + lastFbL * fb;
          double xr = R[i] + lastFbR * fb;
          for (int s = 0; s < 4; s++) {
            const double yl = a * xl + apStateL[s];
            apStateL[s] = xl - a * yl;
            xl = yl;
            const double yr = a * xr + apStateR[s];
            apStateR[s] = xr - a * yr;
            xr = yr;
          }
          lastFbL = xl; lastFbR = xr;
          L[i] = 0.5 * (L[i] + xl);
          R[i] = 0.5 * (R[i] + xr);
        }
        break;
      }
      case Kind::saturation: {
        const double drive = dbToLin(param("drive", 6));
        const double bias = param("bias", 0.1);
        const double out = dbToLin(param("outputDb", 0));
        const double dc = std::tanh(bias);
        for (int i = 0; i < n; i++) {
          L[i] = (std::tanh(L[i] * drive + bias) - dc) * out;
          R[i] = (std::tanh(R[i] * drive + bias) - dc) * out;
        }
        break;
      }
      case Kind::distortion: {
        const double drive = dbToLin(param("drive", 14));
        const double out = dbToLin(param("outputDb", -3));
        biquadsL[0].setLowPass(fs, param("toneHz", 4500), 0.707);
        biquadsR[0].setLowPass(fs, param("toneHz", 4500), 0.707);
        for (int i = 0; i < n; i++) {
          const double cl = max(-1, min(1, L[i] * drive));
          const double cr = max(-1, min(1, R[i] * drive));
          L[i] = biquadsL[0].tick((1.5 * cl - 0.5 * cl * cl * cl) * out);
          R[i] = biquadsR[0].tick((1.5 * cr - 0.5 * cr * cr * cr) * out);
        }
        break;
      }
      case Kind::transient_shaper: {
        const double atkAmt = param("attack", 25) / 100;
        const double susAmt = param("sustain", 0) / 100;
        const double fastA = std::exp(-1 / (0.002 * fs));
        const double slowA = std::exp(-1 / (0.05 * fs));
        for (int i = 0; i < n; i++) {
          const double det = max(std::abs(L[i]), std::abs(R[i]));
          envFast = fastA * envFast + (1 - fastA) * det;
          envSlow = slowA * envSlow + (1 - slowA) * det;
          const double diff = envFast - envSlow;
          const double g = max(0.1, min(4, 1 + (diff > 0 ? diff * atkAmt * 6 : diff * susAmt * 6)));
          L[i] *= g; R[i] *= g;
        }
        break;
      }
      case Kind::stereo_width: {
        const double w = param("width", 100) / 100;
        const double monoHz = param("monoBassHz", 0);
        if (monoHz > 0) {
          biquadsL[0].setLowPass(fs, monoHz, 0.707);
          biquadsR[0].setHighPass(fs, monoHz, 0.707);
        }
        for (int i = 0; i < n; i++) {
          const double mid = 0.5 * (L[i] + R[i]);
          double side = 0.5 * (L[i] - R[i]) * w;
          if (monoHz > 0) side = biquadsR[0].tick(side);
          L[i] = mid + side;
          R[i] = mid - side;
        }
        break;
      }
      case Kind::phase_control: {
        const double invL = param("invertL", 0) >= 0.5 ? -1 : 1;
        const double invR = param("invertR", 0) >= 0.5 ? -1 : 1;
        const bool swap = param("swapLR", 0) >= 0.5;
        for (int i = 0; i < n; i++) {
          const double l = L[i] * invL;
          const double r = R[i] * invR;
          L[i] = swap ? r : l;
          R[i] = swap ? l : r;
        }
        break;
      }
      case Kind::gain: {
        const double g = dbToLin(param("gainDb", 0));
        const double bal = param("balance", 0);
        const double gL = g * min(1, 1 - bal);
        const double gR = g * min(1, 1 + bal);
        for (int i = 0; i < n; i++) { L[i] *= gL; R[i] *= gR; }
        break;
      }
      case Kind::invalid:
        break;
    }
    }
};

} // namespace jmc::engine
