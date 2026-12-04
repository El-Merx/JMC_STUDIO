/**
 * JMC Studio ATLAS — Fase 2 Real VST3 Unified Host Verification Runner (`jmc-vst3-unified-test`).
 *
 * Verifies real VST3 plugins (reference PolySynth/ChannelFX or commercial plugins like EZdrummer 3 / SRX):
 *  1. Loads plugin into ONE single `Vst3UnifiedInstance` on dedicated `Vst3UiThread`.
 *  2. Opens editor (`openEditor` -> Win32 HWND / IPlugView) on the SAME instance.
 *  3. Sends NoteOn C3 (MIDI 60, vel=100) and processes 30 blocks on RT thread -> verifies RMS > -40 dBFS.
 *  4. Closes editor (`closeEditor`) on the SAME instance.
 *  5. Processes 30 more blocks on RT thread -> verifies RMS > -40 dBFS continues uninterrupted.
 *  6. Captures state (`captureStateBase64`) and hydrates state (`applyStateBase64`: setState + rewind + setComponentState).
 *  7. Optionally tests an FX insert plugin (`--fx <path.vst3>`) with real sine input.
 */
#include "vst3_unified_instance.h"
#include "pdc_delay_line.h"
#include "disk_writer.h"
#include <deque>
#include <array>
#include <random>

#include <cmath>
#include <cstdio>
#include <iostream>
#include <string>
#include <vector>

using namespace jmc::engine;

static double computeRmsDb(const std::vector<float>& L, const std::vector<float>& R) {
    if (L.empty()) return -120.0;
    double sumSq = 0.0;
    for (size_t i = 0; i < L.size(); ++i) {
        sumSq += 0.5 * (static_cast<double>(L[i]) * L[i] + static_cast<double>(R[i]) * R[i]);
    }
    double rms = std::sqrt(sumSq / static_cast<double>(L.size()));
    if (rms <= 1e-9) return -120.0;
    return 20.0 * std::log10(rms);
}

static bool verifyDynamicPdcHistory() {
    PdcDelayLine p;
    const std::array<int, 12> delays{0, 1, 2, 15, 16, 17, 64, 128, 4096, 32768, 65534, 65535};
    std::mt19937 rng(1234);
    std::vector<float> historyL, historyR;
    for (int b = 0; b < 3000; ++b) {
        if (b % 97 == 0) { p.reset(); historyL.clear(); historyR.clear(); }
        const int d = delays[(b / 3) % delays.size()];
        const int n = 1 + static_cast<int>(rng() % 8192);
        p.setDelaySamples(d);
        if (p.delaySamples() != d) return false;
        std::vector<float> l(n), r(n), el(n), er(n);
        for (int i = 0; i < n; ++i) {
            l[i] = float(int(rng() % 20001) - 10000) / 10000.0f;
            r[i] = float(int(rng() % 20001) - 10000) / 10000.0f;
            historyL.push_back(l[i]); historyR.push_back(r[i]);
            const auto at = historyL.size() - 1;
            el[i] = at >= size_t(d) ? historyL[at - d] : 0.0f;
            er[i] = at >= size_t(d) ? historyR[at - d] : 0.0f;
        }
        p.processInPlace(l.data(), r.data(), n);
        if (l != el || r != er) return false;
    }
    p.setDelaySamples(-1);
    if (p.delaySamples() != 0) return false;
    p.setDelaySamples(65536);
    return p.delaySamples() == 65535;
}

static bool verifyCaptureRing() {
    SpscAudioRing ring(257); // 512 frames allocated, 511 usable.
    std::deque<std::array<float, 2>> expected;
    std::mt19937 rng(123);
    std::array<float, 1024> l{}, r{};
    std::array<float, 2048> out{};
    uint64_t overruns = 0;
    for (int b = 0; b < 10000; ++b) {
        if (b % 997 == 0) { ring.reset(); expected.clear(); overruns = 0; }
        for (size_t i = 0; i < l.size(); ++i) {
            l[i] = float(int(rng() % 20001) - 10000);
            r[i] = float(int(rng() % 20001) - 10000);
        }
        const size_t n = rng() % 1025, maxRead = rng() % 1025;
        const float* left = (rng() % 4) ? l.data() : nullptr;
        const float* right = (rng() % 4) ? r.data() : nullptr;
        const size_t accepted = std::min(n, size_t(511) - expected.size());
        if (ring.push(left, right, n) != accepted) return false;
        if (accepted < n) ++overruns;
        if (ring.overruns() != overruns) return false;
        for (size_t i = 0; i < accepted; ++i) {
            const float a = left ? left[i] : 0.0f;
            expected.push_back({a, right ? right[i] : a});
        }
        const size_t count = std::min(maxRead, expected.size());
        if (ring.pop(out.data(), maxRead) != count) return false;
        for (size_t i = 0; i < count; ++i) {
            const auto v = expected.front(); expected.pop_front();
            if (out[i * 2] != v[0] || out[i * 2 + 1] != v[1]) return false;
        }
    }

    SpscAudioRing concurrent(4096);
    constexpr size_t total = 200000;
    std::atomic<bool> failed{false};
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(10);
    std::thread producer([&] {
        std::array<float, 128> a{}, b{};
        size_t pos = 0;
        while (pos < total && !failed.load()) {
            if (std::chrono::steady_clock::now() > deadline) { failed.store(true); break; }
            const size_t count = std::min(size_t(128), total - pos);
            for (size_t i = 0; i < count; ++i) { a[i] = float(pos + i); b[i] = -a[i]; }
            const auto pushed = concurrent.push(a.data(), b.data(), count);
            pos += pushed;
            if (!pushed) std::this_thread::yield();
        }
    });
    size_t consumed = 0;
    while (consumed < total && !failed.load()) {
        if (std::chrono::steady_clock::now() > deadline) { failed.store(true); break; }
        const auto n = concurrent.pop(out.data(), 257);
        for (size_t i = 0; i < n; ++i) {
            if (out[2 * i] != float(consumed + i) || out[2 * i + 1] != -float(consumed + i)) {
                failed.store(true); break;
            }
        }
        consumed += n;
        if (!n) std::this_thread::yield();
    }
    producer.join();
    return !failed.load() && consumed == total;
}

int main(int argc, char** argv) {
    if (argc == 2 && std::string(argv[1]) == "--capture-ring-only") {
        const bool ok = verifyCaptureRing();
        std::cout << (ok ? "CAPTURE_RING_PASS\n" : "CAPTURE_RING_FAIL\n");
        return ok ? 0 : 1;
    }
    if (argc == 2 && std::string(argv[1]) == "--pdc-only") {
        const bool ok = verifyDynamicPdcHistory();
        std::cout << (ok ? "PDC_DYNAMIC_HISTORY_PASS\n" : "PDC_DYNAMIC_HISTORY_FAIL\n");
        return ok ? 0 : 1;
    }
    std::string synthPath;
    std::string fxPath;
    int blockSize = 256;
    double sampleRate = 48000.0;

    for (int i = 1; i < argc; ++i) {
        std::string a = argv[i];
        if (a == "--synth" && i + 1 < argc) synthPath = argv[++i];
        else if (a == "--fx" && i + 1 < argc) fxPath = argv[++i];
        else if (a == "--block" && i + 1 < argc) blockSize = std::atoi(argv[++i]);
        else if (a == "--rate" && i + 1 < argc) sampleRate = std::atof(argv[++i]);
    }

    if (synthPath.empty() && fxPath.empty()) {
        std::cerr << "Uso: jmc-vst3-unified-test --synth <plugin.vst3> [--fx <fx.vst3>]\n";
        return 2;
    }

    Vst3UiThread uiThread;
    if (!uiThread.start()) {
        std::cerr << "FAIL: No se pudo iniciar Vst3UiThread.\n";
        return 1;
    }

    bool allOk = true;

    if (!synthPath.empty()) {
        Vst3UnifiedInstance inst(uiThread);
        std::string err;
        if (!inst.load(synthPath, 0, sampleRate, blockSize, false, err)) {
            std::cerr << "FAIL[synth-load]: " << err << "\n";
            uiThread.stop();
            return 1;
        }
        std::cout << "LOADED_SYNTH name=\"" << inst.meta().name
                  << "\" vendor=\"" << inst.meta().vendor
                  << "\" latency=" << inst.latencySamples() << "\n";

        // Attempt opening editor on the SAME unified instance (some minimal test plugins may not implement IPlugView)
        std::string guiErr;
        bool guiOpened = inst.openEditor("ATLAS T-01 Unified Test", guiErr);
        std::cout << "EDITOR_OPEN attempted=true opened=" << (guiOpened ? "true" : "false")
                  << (guiErr.empty() ? "" : (" note=\"" + guiErr + "\"")) << "\n";

        // Send NoteOn C3 (pitch=60, vel=100/127)
        RtMidiEvent noteOn{};
        noteOn.kind = RtMidiEvent::Kind::NoteOn;
        noteOn.sampleOffset = 0;
        noteOn.channel = 0;
        noteOn.data1 = 60;
        noteOn.value = 100.0f / 127.0f;
        inst.enqueueMidiEvent(noteOn);

        std::vector<float> zeroIn(static_cast<size_t>(blockSize), 0.0f);
        std::vector<float> outL(static_cast<size_t>(blockSize), 0.0f);
        std::vector<float> outR(static_cast<size_t>(blockSize), 0.0f);

        std::vector<float> accOpenL, accOpenR;
        accOpenL.reserve(static_cast<size_t>(blockSize) * 30);
        accOpenR.reserve(static_cast<size_t>(blockSize) * 30);

        TransportBlockInfo tr{};
        tr.playing = true;
        tr.sampleRate = sampleRate;
        tr.tempo = 120.0;
        tr.timeSigNum = 4;
        tr.timeSigDen = 4;

        {
            RtAudioThreadGuard rtGuard;
            for (int b = 0; b < 30; ++b) {
                tr.projectTimeSamples = static_cast<int64_t>(b) * blockSize;
                inst.processBlock(zeroIn.data(), zeroIn.data(), outL.data(), outR.data(), blockSize, tr);
                accOpenL.insert(accOpenL.end(), outL.begin(), outL.end());
                accOpenR.insert(accOpenR.end(), outR.begin(), outR.end());
            }
        }

        double rmsOpenDb = computeRmsDb(accOpenL, accOpenR);
        std::cout << "RMS_EDITOR_OPEN_DB=" << rmsOpenDb << "\n";

        // Close editor on the SAME unified instance and keep processing 30 more blocks
        inst.closeEditor();
        std::cout << "EDITOR_CLOSED isEditorOpen=" << (inst.isEditorOpen() ? "true" : "false") << "\n";

        std::vector<float> accClosedL, accClosedR;
        accClosedL.reserve(static_cast<size_t>(blockSize) * 30);
        accClosedR.reserve(static_cast<size_t>(blockSize) * 30);

        {
            RtAudioThreadGuard rtGuard;
            for (int b = 30; b < 60; ++b) {
                tr.projectTimeSamples = static_cast<int64_t>(b) * blockSize;
                inst.processBlock(zeroIn.data(), zeroIn.data(), outL.data(), outR.data(), blockSize, tr);
                accClosedL.insert(accClosedL.end(), outL.begin(), outL.end());
                accClosedR.insert(accClosedR.end(), outR.begin(), outR.end());
            }
        }

        double rmsClosedDb = computeRmsDb(accClosedL, accClosedR);
        std::cout << "RMS_EDITOR_CLOSED_DB=" << rmsClosedDb << "\n";

        // Verify state capture & real hydration (component->setState + rewind + controller->setComponentState)
        std::string b64State;
        std::string stErr;
        bool stateCaptured = inst.captureStateBase64(b64State, stErr);
        bool stateHydrated = stateCaptured && inst.applyStateBase64(b64State, stErr);
        std::cout << "STATE_ROUNDTRIP captured=" << (stateCaptured ? "true" : "false")
                  << " hydrated=" << (stateHydrated ? "true" : "false")
                  << " bytes=" << b64State.size() << "\n";

        uiThread.invokeSync([&]() { inst.pollRtOutputParamsOnUiThread(); });

        if (rmsOpenDb <= -40.0 || rmsClosedDb <= -40.0 || !stateHydrated) {
            allOk = false;
            std::cerr << "FAIL[synth-gate]: rmsOpenDb=" << rmsOpenDb
                      << " rmsClosedDb=" << rmsClosedDb
                      << " stateHydrated=" << stateHydrated << "\n";
        }
        inst.unload();
    }

    if (!fxPath.empty()) {
        Vst3UnifiedInstance fx(uiThread);
        std::string err;
        if (!fx.load(fxPath, 0, sampleRate, blockSize, false, err)) {
            std::cerr << "FAIL[fx-load]: " << err << "\n";
            uiThread.stop();
            return 1;
        }
        std::cout << "LOADED_FX name=\"" << fx.meta().name
                  << "\" latency=" << fx.latencySamples() << "\n";

        std::vector<float> inL(static_cast<size_t>(blockSize));
        std::vector<float> inR(static_cast<size_t>(blockSize));
        std::vector<float> outL(static_cast<size_t>(blockSize));
        std::vector<float> outR(static_cast<size_t>(blockSize));
        for (int i = 0; i < blockSize; ++i) {
            float s = 0.5f * std::sin(2.0f * 3.14159265358979f * 440.0f * static_cast<float>(i) / static_cast<float>(sampleRate));
            inL[static_cast<size_t>(i)] = s;
            inR[static_cast<size_t>(i)] = s;
        }
        TransportBlockInfo tr{};
        tr.playing = true;
        tr.sampleRate = sampleRate;
        double fxRmsDb = -120.0;
        for (int b = 0; b < 8; ++b) {
            tr.projectTimeSamples = static_cast<int64_t>(b) * blockSize;
            fx.processBlock(inL.data(), inR.data(), outL.data(), outR.data(), blockSize, tr);
            fxRmsDb = computeRmsDb(outL, outR);
        }
        std::cout << "FX_OUTPUT_RMS_DB=" << fxRmsDb << "\n";
        if (fxRmsDb <= -40.0) {
            allOk = false;
            std::cerr << "FAIL[fx-gate]: fxRmsDb=" << fxRmsDb << "\n";
        }
        fx.unload();
    }

    uiThread.stop();
    std::cout << (allOk ? "UNIFIED_VST3_TEST_PASS\n" : "UNIFIED_VST3_TEST_FAIL\n");
    return allOk ? 0 : 1;
}
