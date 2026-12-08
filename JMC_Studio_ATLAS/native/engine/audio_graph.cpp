#include "audio_graph.h"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <cstdlib>
#if defined(__linux__)
#include <time.h>
#endif
#include <filesystem>
#include <unordered_set>

namespace jmc::engine {

static constexpr double kPi = 3.14159265358979323846;

AudioGraphEngine::AudioGraphEngine(Vst3UiThread& uiThread) : uiThread_(uiThread) {
#if defined(__linux__)
    const char* profile = std::getenv("JMC_PROFILE_CALLBACK_CPU");
    profileCallbackCpu_ = profile && std::strcmp(profile, "1") == 0;
#endif
    configureAudioFormat(48000.0, 512);
}

AudioGraphEngine::~AudioGraphEngine() {
    std::string captureError; finishMasterCapture(true,captureError);
    stopRecording();
    structuralEditInProgress_.store(true, std::memory_order_seq_cst);
    while (rtCallbackActive_.load(std::memory_order_seq_cst)) {
        std::this_thread::yield();
    }
    std::lock_guard<std::mutex> lk(graphMtx_);
    tracks_.clear();
    buses_.clear();
    busEvalOrder_.clear();
}

bool AudioGraphEngine::setParallelTracks(bool enabled) {
    // Control plane only. Keep the helper alive across toggles; no joining
    // or starting threads in the realtime callback.
    if (enabled && !parallelWorker_.start()) return false;
    parallelTracksEnabled_.store(enabled, std::memory_order_release);
    return true;
}

void AudioGraphEngine::configureAudioFormat(double sampleRate, int32_t maxBlockSize) {
    structuralEditInProgress_.store(true, std::memory_order_seq_cst);
    while (rtCallbackActive_.load(std::memory_order_seq_cst)) {
        std::this_thread::yield();
    }
    std::lock_guard<std::mutex> lk(graphMtx_);
    const double sr = sampleRate > 0.0 ? sampleRate : 48000.0;
    const int32_t bs = std::max<int32_t>(32, std::min<int32_t>(8192, maxBlockSize));
    sampleRate_.store(sr, std::memory_order_release);
    maxBlockSize_.store(bs, std::memory_order_release);
    masterBufL_.assign(static_cast<size_t>(bs), 0.0f);
    masterBufR_.assign(static_cast<size_t>(bs), 0.0f);
    vstiRecordL_.resize(static_cast<size_t>(bs));
    vstiRecordR_.resize(static_cast<size_t>(bs));
    for (auto& t : tracks_) {
        t->frozenRequested.store(false, std::memory_order_release);
        t->frozenActive.store(false, std::memory_order_release);
        t->frozenClips.clear();
        trackDspPdcDirty_.store(true, std::memory_order_release);
        t->scratchLiveL.assign(static_cast<size_t>(bs), 0.0f);
        t->scratchLiveR.assign(static_cast<size_t>(bs), 0.0f);
        t->scratchChL.assign(static_cast<size_t>(bs), 0.0f);
        t->scratchChR.assign(static_cast<size_t>(bs), 0.0f);
    }
    for (auto& b : buses_) {
        b->bufL.assign(static_cast<size_t>(bs), 0.0f);
        b->bufR.assign(static_cast<size_t>(bs), 0.0f);
    }
    clockEpoch_.fetch_add(1, std::memory_order_release);
    structuralEditInProgress_.store(false, std::memory_order_release);
}

void AudioGraphEngine::setHardwareLatencies(int32_t inputSamples, int32_t outputSamples) {
    inputLatencySamples_.store(std::max<int32_t>(0, inputSamples), std::memory_order_release);
    outputLatencySamples_.store(std::max<int32_t>(0, outputSamples), std::memory_order_release);
}

void AudioGraphEngine::bumpClockEpoch() {
    clockEpoch_.fetch_add(1, std::memory_order_release);
}

EngineTrack* AudioGraphEngine::findTrackLocked(int32_t trackId) {
    for (auto& t : tracks_) {
        if (t && t->trackId == trackId) return t.get();
    }
    return nullptr;
}

EngineBus* AudioGraphEngine::findBusLocked(const std::string& busId) {
    if (busId.empty()) return nullptr;
    for (auto& b : buses_) {
        if (b && b->busId == busId) return b.get();
    }
    return nullptr;
}

Vst3UnifiedInstance* AudioGraphEngine::findPluginLocked(int32_t trackId, bool isInstrument, int slotIndex) {
    auto* t = findTrackLocked(trackId);
    if (!t) return nullptr;
    if (isInstrument) return t->instrument.get();
    if (slotIndex >= 0 && slotIndex < static_cast<int>(t->inserts.size())) {
        return t->inserts[static_cast<size_t>(slotIndex)].get();
    }
    return nullptr;
}

bool AudioGraphEngine::wouldCreateBusCycleLocked(const std::string& busId, const std::string& targetBusId) const {
    if (targetBusId.empty()) return false;
    if (targetBusId == busId) return true;
    std::unordered_set<std::string> visited;
    visited.insert(busId);
    std::string cur = targetBusId;
    while (!cur.empty()) {
        if (visited.count(cur)) return true;
        visited.insert(cur);
        std::string next;
        for (const auto& b : buses_) {
            if (b && b->busId == cur) {
                next = b->outputBusId;
                break;
            }
        }
        cur = next;
    }
    return false;
}

void AudioGraphEngine::rebuildBusOrderLocked() {
    busEvalOrder_.clear();
    // Simple topological sort: a bus must be evaluated BEFORE its outputBusId parent.
    // Build in-degree = number of child buses feeding into each bus.
    std::map<std::string, int> inDeg;
    for (const auto& b : buses_) inDeg[b->busId] = 0;
    for (const auto& b : buses_) {
        if (!b->outputBusId.empty() && inDeg.count(b->outputBusId)) {
            inDeg[b->outputBusId]++;
        }
    }
    std::vector<EngineBus*> ready;
    for (const auto& b : buses_) {
        if (inDeg[b->busId] == 0) ready.push_back(b.get());
    }
    while (!ready.empty()) {
        EngineBus* cur = ready.back();
        ready.pop_back();
        busEvalOrder_.push_back(cur);
        if (!cur->outputBusId.empty() && inDeg.count(cur->outputBusId)) {
            if (--inDeg[cur->outputBusId] == 0) {
                if (auto* parent = findBusLocked(cur->outputBusId)) {
                    ready.push_back(parent);
                }
            }
        }
    }
}

static int32_t rackLatency(const std::vector<BusVstInsert>& inserts) {
    int32_t latency = 0;
    for (const auto& insert : inserts) {
        if (insert.spec.bypassed || insert.spec.wet <= 0) continue;
        if (insert.dsp) latency += insert.dsp->latencySamples();
        else {
            const auto pluginLatency = std::max(0, insert.plugin->latencySamples());
            if (insert.dryMix) insert.dryMix->delay.setDelaySamples(pluginLatency);
            latency += pluginLatency;
        }
    }
    return latency;
}

static void processBusRack(const std::vector<BusVstInsert>& inserts,
                           float* left, float* right, int32_t frames,
                           const TransportBlockInfo& transport) noexcept {
    for (const auto& insert : inserts) {
        if (insert.spec.bypassed || insert.spec.wet <= 0) continue;
        if (insert.dsp) insert.dsp->process(left, right, frames, insert.spec.wet);
        else if (insert.dryMix && frames <= insert.blockSize) {
            auto& dry = *insert.dryMix;
            std::copy_n(left, frames, dry.left.data());
            std::copy_n(right, frames, dry.right.data());
            dry.delay.processInPlace(dry.left.data(), dry.right.data(), frames);
            insert.plugin->processBlock(left, right, left, right, frames, transport);
            const auto wet = insert.spec.wet;
            for (int32_t i = 0; i < frames; ++i) {
                left[i] = static_cast<float>(left[i] * wet + dry.left[i] * (1.0 - wet));
                right[i] = static_cast<float>(right[i] * wet + dry.right[i] * (1.0 - wet));
            }
        } else insert.plugin->processBlock(left, right, left, right, frames, transport);
    }
}

void AudioGraphEngine::recomputePdcLocked() noexcept {
    // Capture first: if another notification arrives mid-pass, the next block retries.
    const auto revision = Vst3UnifiedInstance::latencyRevision();
    // 1. Bus latencies
    for (auto& b : buses_) {
        int32_t lat = 0;
        for (auto& ins : b->inserts) {
            if (ins && ins->isLoaded()) {
                lat += std::max<int32_t>(0, ins->latencySamples());
            }
        }
        lat += rackLatency(b->rackInserts);
        b->chainLatencySamples.store(lat, std::memory_order_release);
    }

    auto busPathLatency = [&](const std::string& startBusId) -> int32_t {
        int32_t total = 0;
        // Follow existing strings without allocating in the realtime callback.
        const std::string* cur = &startBusId;
        int guard = 0;
        while (!cur->empty() && guard++ < 16) {
            auto* b = findBusLocked(*cur);
            if (!b) break;
            total += b->chainLatencySamples.load(std::memory_order_acquire);
            cur = &b->outputBusId;
        }
        return total;
    };

    // 2. Track + bus path total latencies
    int32_t maxLat = 0;
    for (auto& t : tracks_) {
        int32_t lat = 0;
        if (!t->frozenActive.load(std::memory_order_acquire)) {
        if (t->instrument && t->instrument->isLoaded()) {
            lat += std::max<int32_t>(0, t->instrument->latencySamples());
        }
        // Track DSP control values are atomic; do not read mutable spec metadata on RT.
        for (const auto& slot : t->dspRack) {
            if (slot.dsp && !slot.dsp->isBypassed() && slot.dsp->wet() > 0)
                lat += slot.dsp->latencySamples();
        }
        for (size_t idx = 0; idx < t->inserts.size(); ++idx) {
            const auto& ins = t->inserts[idx];
            const bool bypassed = idx < t->insertBypassed.size() && t->insertBypassed[idx] != 0;
            if (!bypassed && ins && ins->isLoaded()) {
                lat += std::max<int32_t>(0, ins->latencySamples());
            }
        }
        }
        lat += busPathLatency(t->outputBusId);
        t->chainLatencySamples.store(lat, std::memory_order_release);
        if (lat > maxLat) maxLat = lat;
    }
    for (auto& t : tracks_) {
        const int32_t lat = t->chainLatencySamples.load(std::memory_order_acquire);
        t->pdcDelay.setDelaySamples(std::max<int32_t>(0, maxLat - lat));
    }
    maxGraphLatencySamples_.store(maxLat + rackLatency(masterRack_), std::memory_order_release);
    lastPdcLatencyRevision_ = revision;
}

bool AudioGraphEngine::configureTrack(const TrackConfigPatch& patch) {
    // Fast path: if track already exists and routing didn't change, update atomics without stalling RT
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        if (auto* existing = findTrackLocked(patch.trackId)) {
            const bool routingChanged = patch.hasOutputBus && (existing->outputBusId != patch.outputBusId);
            if (!routingChanged) {
                if (patch.hasKind) existing->kind = patch.kind;
                if (patch.hasInputEnabled) existing->input.enabled = patch.input.enabled;
                if (patch.hasInputChannels) {
                    existing->input.stereo = patch.input.stereo;
                    existing->input.chL = patch.input.chL;
                    existing->input.chR = patch.input.chR;
                }
                if (patch.hasMidiInput) {
                    existing->midiInputDeviceId = patch.midiInputDeviceId;
                    existing->midiInputChannel.store(patch.midiInputChannel, std::memory_order_release);
                    existing->vstOutputBusIndex.store(std::max<int32_t>(0, patch.vstOutputBusIndex), std::memory_order_release);
                }
                const bool prevMon = existing->monitorEnabled.load(std::memory_order_relaxed);
                if (patch.hasRecArmed) existing->recArmed.store(patch.recArmed, std::memory_order_release);
                if (patch.hasMonitorEnabled) {
                    existing->monitorEnabled.store(patch.monitorEnabled, std::memory_order_release);
                    if (existing->kind == TrackKind::Instrument && prevMon && !patch.monitorEnabled) {
                        RtMidiEvent sustainOff{RtMidiEvent::Kind::ControlChange, 0, 0, 64, 0.0f};
                        RtMidiEvent allNotesOff{RtMidiEvent::Kind::ControlChange, 0, 0, 123, 0.0f};
                        existing->liveMidiQueue.push(sustainOff);
                        existing->liveMidiQueue.push(allNotesOff);
                    }
                }
                if (patch.hasMuted) existing->muted.store(patch.muted, std::memory_order_release);
                if (patch.hasSolo) existing->solo.store(patch.solo, std::memory_order_release);
                if (patch.hasGain) existing->gain.store(std::max(0.0f, std::min(4.0f, patch.gain)), std::memory_order_release);
                if (patch.hasPan) existing->pan.store(std::max(-1.0f, std::min(1.0f, patch.pan)), std::memory_order_release);
                return true;
            }
        }
    }

    // Structural insertion or routing change
    structuralEditInProgress_.store(true, std::memory_order_seq_cst);
    while (rtCallbackActive_.load(std::memory_order_seq_cst)) {
        std::this_thread::yield();
    }
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        if (auto* existing = findTrackLocked(patch.trackId)) {
            if (patch.hasKind) existing->kind = patch.kind;
            if (patch.hasInputEnabled) existing->input.enabled = patch.input.enabled;
            if (patch.hasInputChannels) {
                existing->input.stereo = patch.input.stereo;
                existing->input.chL = patch.input.chL;
                existing->input.chR = patch.input.chR;
            }
            if (patch.hasOutputBus) existing->outputBusId = patch.outputBusId;
            if (patch.hasMidiInput) {
                existing->midiInputDeviceId = patch.midiInputDeviceId;
                existing->midiInputChannel.store(patch.midiInputChannel, std::memory_order_release);
                existing->vstOutputBusIndex.store(std::max<int32_t>(0, patch.vstOutputBusIndex), std::memory_order_release);
            }
            if (patch.hasRecArmed) existing->recArmed.store(patch.recArmed, std::memory_order_release);
            if (patch.hasMonitorEnabled) existing->monitorEnabled.store(patch.monitorEnabled, std::memory_order_release);
            if (patch.hasMuted) existing->muted.store(patch.muted, std::memory_order_release);
            if (patch.hasSolo) existing->solo.store(patch.solo, std::memory_order_release);
            if (patch.hasGain) existing->gain.store(std::max(0.0f, std::min(4.0f, patch.gain)), std::memory_order_release);
            if (patch.hasPan) existing->pan.store(std::max(-1.0f, std::min(1.0f, patch.pan)), std::memory_order_release);
            recomputePdcLocked();
        } else {
            auto t = std::make_unique<EngineTrack>();
            t->trackId = patch.trackId;
            t->kind = patch.kind;
            t->input = patch.input;
            t->outputBusId = patch.outputBusId;
            t->midiInputDeviceId = patch.midiInputDeviceId;
            t->midiInputChannel.store(patch.midiInputChannel, std::memory_order_release);
            t->vstOutputBusIndex.store(std::max<int32_t>(0, patch.vstOutputBusIndex), std::memory_order_release);
            t->recArmed.store(patch.recArmed, std::memory_order_release);
            t->monitorEnabled.store(patch.monitorEnabled, std::memory_order_release);
            t->muted.store(patch.muted, std::memory_order_release);
            t->solo.store(patch.solo, std::memory_order_release);
            t->gain.store(std::max(0.0f, std::min(4.0f, patch.gain)), std::memory_order_release);
            t->pan.store(std::max(-1.0f, std::min(1.0f, patch.pan)), std::memory_order_release);
            const size_t bs = static_cast<size_t>(maxBlockSize_.load(std::memory_order_acquire));
            t->scratchLiveL.assign(bs, 0.0f);
            t->scratchLiveR.assign(bs, 0.0f);
            t->scratchChL.assign(bs, 0.0f);
            t->scratchChR.assign(bs, 0.0f);
            tracks_.push_back(std::move(t));
            recomputePdcLocked();
        }
    }
    structuralEditInProgress_.store(false, std::memory_order_release);
    return true;
}

bool AudioGraphEngine::removeTrack(int32_t trackId) {
    structuralEditInProgress_.store(true, std::memory_order_seq_cst);
    while (rtCallbackActive_.load(std::memory_order_seq_cst)) {
        std::this_thread::yield();
    }
    bool removed = false;
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        auto it = std::remove_if(tracks_.begin(), tracks_.end(), [trackId](const std::unique_ptr<EngineTrack>& t) {
            return t && t->trackId == trackId;
        });
        if (it != tracks_.end()) {
            tracks_.erase(it, tracks_.end());
            removed = true;
            recomputePdcLocked();
        }
    }
    structuralEditInProgress_.store(false, std::memory_order_release);
    return removed;
}

bool AudioGraphEngine::configureBus(const BusConfigPatch& patch, std::string& errOut) {
    if (patch.busId.empty()) {
        errOut = "busId requerido.";
        return false;
    }
    const auto applyMix = [&](EngineBus& bus) {
        bus.name = patch.name.empty() ? bus.name : patch.name;
        bus.muted.store(patch.muted, std::memory_order_release);
        bus.solo.store(patch.solo, std::memory_order_release);
        bus.gain.store(std::clamp(patch.gain, 0.0f, 4.0f), std::memory_order_release);
        bus.pan.store(std::clamp(patch.pan, -1.0f, 1.0f), std::memory_order_release);
    };
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        if (auto* bus = findBusLocked(patch.busId); bus && bus->outputBusId == patch.outputBusId) {
            applyMix(*bus);
            return true;
        }
    }

    structuralEditInProgress_.store(true, std::memory_order_seq_cst);
    while (rtCallbackActive_.load(std::memory_order_seq_cst)) {
        std::this_thread::yield();
    }
    bool ok = false;
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        if (wouldCreateBusCycleLocked(patch.busId, patch.outputBusId)) {
            errOut = "Ciclo detectado en ruteo de bus (" + patch.busId + " -> " + patch.outputBusId + ").";
        } else {
            if (auto* b = findBusLocked(patch.busId)) {
                b->outputBusId = patch.outputBusId;
                applyMix(*b);
            } else {
                auto nb = std::make_unique<EngineBus>();
                nb->busId = patch.busId;
                nb->name = patch.name.empty() ? patch.busId : patch.name;
                nb->outputBusId = patch.outputBusId;
                applyMix(*nb);
                const size_t bs = static_cast<size_t>(maxBlockSize_.load(std::memory_order_acquire));
                nb->bufL.assign(bs, 0.0f);
                nb->bufR.assign(bs, 0.0f);
                buses_.push_back(std::move(nb));
            }
            rebuildBusOrderLocked();
            recomputePdcLocked();
            ok = true;
        }
    }
    structuralEditInProgress_.store(false, std::memory_order_release);
    return ok;
}

bool AudioGraphEngine::removeBus(const std::string& busId) {
    structuralEditInProgress_.store(true, std::memory_order_seq_cst);
    while (rtCallbackActive_.load(std::memory_order_seq_cst)) {
        std::this_thread::yield();
    }
    bool removed = false;
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        auto it = std::remove_if(buses_.begin(), buses_.end(), [&](const std::unique_ptr<EngineBus>& b) {
            return b && b->busId == busId;
        });
        if (it != buses_.end()) {
            buses_.erase(it, buses_.end());
            // Reroute orphan tracks/buses back to Master
            for (auto& t : tracks_) {
                if (t->outputBusId == busId) t->outputBusId.clear();
            }
            for (auto& b : buses_) {
                if (b->outputBusId == busId) b->outputBusId.clear();
            }
            rebuildBusOrderLocked();
            recomputePdcLocked();
            removed = true;
        }
    }
    structuralEditInProgress_.store(false, std::memory_order_release);
    return removed;
}

bool AudioGraphEngine::loadInstrument(int32_t trackId, const std::string& pluginPath, int classIndex, std::string& errOut) {
    auto inst = std::make_unique<Vst3UnifiedInstance>(uiThread_);
    const double sr = sampleRate_.load(std::memory_order_acquire);
    const int32_t bs = maxBlockSize_.load(std::memory_order_acquire);
    if (!inst->load(pluginPath, classIndex, sr, bs, false, errOut)) {
        return false;
    }

    std::unique_ptr<Vst3UnifiedInstance> oldInst;
    structuralEditInProgress_.store(true, std::memory_order_seq_cst);
    while (rtCallbackActive_.load(std::memory_order_seq_cst)) {
        std::this_thread::yield();
    }
    bool ok = false;
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        if (auto* t = findTrackLocked(trackId)) {
            t->kind = TrackKind::Instrument;
            oldInst = std::move(t->instrument);
            t->instrument = std::move(inst);
            recomputePdcLocked();
            ok = true;
        } else {
            errOut = "Track no encontrado.";
        }
    }
    structuralEditInProgress_.store(false, std::memory_order_release);
    oldInst.reset();
    return ok;
}

bool AudioGraphEngine::unloadInstrument(int32_t trackId) {
    std::unique_ptr<Vst3UnifiedInstance> oldInst;
    structuralEditInProgress_.store(true, std::memory_order_seq_cst);
    while (rtCallbackActive_.load(std::memory_order_seq_cst)) {
        std::this_thread::yield();
    }
    bool ok = false;
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        if (auto* t = findTrackLocked(trackId)) {
            oldInst = std::move(t->instrument);
            recomputePdcLocked();
            ok = true;
        }
    }
    structuralEditInProgress_.store(false, std::memory_order_release);
    oldInst.reset();
    return ok;
}

bool AudioGraphEngine::loadInsert(int32_t trackId, int slotIndex, const std::string& pluginPath, int classIndex, std::string& errOut) {
    if (slotIndex < 0 || slotIndex >= 8) {
        errOut = "Slot de insert fuera de rango (0..7).";
        return false;
    }
    auto inst = std::make_unique<Vst3UnifiedInstance>(uiThread_);
    const double sr = sampleRate_.load(std::memory_order_acquire);
    const int32_t bs = maxBlockSize_.load(std::memory_order_acquire);
    if (!inst->load(pluginPath, classIndex, sr, bs, false, errOut)) {
        return false;
    }

    std::unique_ptr<Vst3UnifiedInstance> oldInst;
    structuralEditInProgress_.store(true, std::memory_order_seq_cst);
    while (rtCallbackActive_.load(std::memory_order_seq_cst)) {
        std::this_thread::yield();
    }
    bool ok = false;
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        if (auto* t = findTrackLocked(trackId)) {
            if (static_cast<size_t>(slotIndex) >= t->inserts.size()) {
                t->inserts.resize(static_cast<size_t>(slotIndex) + 1);
                t->insertBypassed.resize(static_cast<size_t>(slotIndex) + 1, 0);
            }
            t->frozenRequested.store(false, std::memory_order_release);
            oldInst = std::move(t->inserts[static_cast<size_t>(slotIndex)]);
            t->inserts[static_cast<size_t>(slotIndex)] = std::move(inst);
            t->insertBypassed[static_cast<size_t>(slotIndex)] = 0;
            recomputePdcLocked();
            ok = true;
        } else {
            errOut = "Track no encontrado.";
        }
    }
    structuralEditInProgress_.store(false, std::memory_order_release);
    oldInst.reset();
    return ok;
}

bool AudioGraphEngine::unloadInsert(int32_t trackId, int slotIndex) {
    std::unique_ptr<Vst3UnifiedInstance> oldInst;
    structuralEditInProgress_.store(true, std::memory_order_seq_cst);
    while (rtCallbackActive_.load(std::memory_order_seq_cst)) {
        std::this_thread::yield();
    }
    bool ok = false;
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        if (auto* t = findTrackLocked(trackId)) {
            if (slotIndex >= 0 && slotIndex < static_cast<int>(t->inserts.size())) {
                t->frozenRequested.store(false, std::memory_order_release);
                oldInst = std::move(t->inserts[static_cast<size_t>(slotIndex)]);
                if (static_cast<size_t>(slotIndex) < t->insertBypassed.size()) {
                    t->insertBypassed[static_cast<size_t>(slotIndex)] = 0;
                }
                recomputePdcLocked();
                ok = true;
            }
        }
    }
    structuralEditInProgress_.store(false, std::memory_order_release);
    oldInst.reset();
    return ok;
}

bool AudioGraphEngine::setInsertBypass(int32_t trackId, int slotIndex, bool bypassed) {
    const uint8_t desired = bypassed ? 1 : 0;
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        auto* t = findTrackLocked(trackId);
        if (!t || slotIndex < 0 || slotIndex >= static_cast<int>(t->insertBypassed.size())) return false;
        if (t->insertBypassed[static_cast<size_t>(slotIndex)] == desired) return true;
    }
    // The RT reader and PDC computation must observe the same bypass state.
    structuralEditInProgress_.store(true, std::memory_order_seq_cst);
    while (rtCallbackActive_.load(std::memory_order_seq_cst)) std::this_thread::yield();
    bool ok = false;
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        if (auto* t = findTrackLocked(trackId)) {
            if (slotIndex >= 0 && slotIndex < static_cast<int>(t->insertBypassed.size())) {
                t->frozenRequested.store(false, std::memory_order_release);
                t->insertBypassed[static_cast<size_t>(slotIndex)] = desired;
                recomputePdcLocked();
                ok = true;
            }
        }
    }
    structuralEditInProgress_.store(false, std::memory_order_release);
    return ok;
}

bool AudioGraphEngine::loadBusInsert(const std::string& busId, int slotIndex, const std::string& pluginPath, int classIndex, std::string& errOut) {
    if (slotIndex < 0 || slotIndex >= 8) {
        errOut = "Slot de insert en bus fuera de rango (0..7).";
        return false;
    }
    auto inst = std::make_unique<Vst3UnifiedInstance>(uiThread_);
    const double sr = sampleRate_.load(std::memory_order_acquire);
    const int32_t bs = maxBlockSize_.load(std::memory_order_acquire);
    if (!inst->load(pluginPath, classIndex, sr, bs, false, errOut)) {
        return false;
    }

    structuralEditInProgress_.store(true, std::memory_order_seq_cst);
    while (rtCallbackActive_.load(std::memory_order_seq_cst)) {
        std::this_thread::yield();
    }
    bool ok = false;
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        if (auto* b = findBusLocked(busId)) {
            if (static_cast<size_t>(slotIndex) >= b->inserts.size()) {
                b->inserts.resize(static_cast<size_t>(slotIndex) + 1);
            }
            b->inserts[static_cast<size_t>(slotIndex)] = std::move(inst);
            recomputePdcLocked();
            ok = true;
        } else {
            errOut = "Bus no encontrado: " + busId;
        }
    }
    structuralEditInProgress_.store(false, std::memory_order_release);
    return ok;
}

bool AudioGraphEngine::unloadBusInsert(const std::string& busId, int slotIndex) {
    structuralEditInProgress_.store(true, std::memory_order_seq_cst);
    while (rtCallbackActive_.load(std::memory_order_seq_cst)) {
        std::this_thread::yield();
    }
    bool ok = false;
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        if (auto* b = findBusLocked(busId)) {
            if (slotIndex >= 0 && slotIndex < static_cast<int>(b->inserts.size())) {
                b->inserts[static_cast<size_t>(slotIndex)].reset();
                recomputePdcLocked();
                ok = true;
            }
        }
    }
    structuralEditInProgress_.store(false, std::memory_order_release);
    return ok;
}

bool AudioGraphEngine::configureBusVstRack(const std::string& busId,
                                          const std::vector<BusVstInsertSpec>& specs,
                                          std::string& errOut) {
    if (std::count_if(specs.begin(), specs.end(), [](const auto& spec) { return spec.dspType.empty(); }) > 8) {
        errOut = "El Rack nativo admite hasta ocho efectos VST3 por destino.";
        return false;
    }

    std::vector<BusVstInsert>* current = &masterRack_;
    if (busId != "master") {
        std::lock_guard<std::mutex> lock(graphMtx_);
        auto* bus = findBusLocked(busId);
        if (!bus) {
            errOut = "Bus no encontrado: " + busId;
            return false;
        }
        current = &bus->rackInserts;
    }

    // Control commands are serialized by engine_main. Prepare replacements away
    // from the callback and keep the old chain available if any plug-in fails.
    const auto rate = sampleRate_.load();
    const auto size = maxBlockSize_.load();
    const bool sameTopology = current->size() == specs.size() &&
        std::equal(current->begin(), current->end(), specs.begin(), [&](const auto& insert, const auto& spec) {
            const auto& old = insert.spec;
            return old.id == spec.id && old.path == spec.path && old.classIndex == spec.classIndex &&
                   old.state == spec.state && old.bypassed == spec.bypassed &&
                   old.dspType == spec.dspType && old.dspParams == spec.dspParams && old.wet == spec.wet &&
                   insert.sampleRate == rate && insert.blockSize == size;
        });
    if (sameTopology) {
        for (size_t i = 0; i < specs.size(); ++i) {
            auto& slot = (*current)[i];
            if (!slot.plugin || slot.spec.params == specs[i].params) continue;
            if (!specs[i].bypassed) for (const auto& param : specs[i].params) {
                if (!slot.plugin->enqueueParamPlain(param.first, param.second)) {
                    errOut = "Cola de parámetros VST3 llena.";
                    return false;
                }
            }
            slot.spec.params = specs[i].params;
        }
        return true;
    }

    std::unordered_set<std::string> ids;
    std::vector<BusVstInsert> next;
    std::vector<size_t> reuse;
    next.reserve(specs.size());
    reuse.reserve(specs.size());
    for (const auto& spec : specs) {
        if (spec.id.empty() || !ids.insert(spec.id).second) {
            errOut = "Identificador de inserto vacío o duplicado.";
            return false;
        }
        const auto match = std::find_if(current->begin(), current->end(), [&](const auto& insert) {
            const auto& old = insert.spec;
            return old.id == spec.id && old.path == spec.path &&
                   old.classIndex == spec.classIndex && old.state == spec.state &&
                   old.dspType == spec.dspType && insert.sampleRate == rate && insert.blockSize == size;
        });
        reuse.push_back(static_cast<size_t>(match - current->begin()));
        std::unique_ptr<Vst3UnifiedInstance> plugin;
        std::unique_ptr<NativeDspSlot> dsp;
        if (!spec.dspType.empty() && !NativeDspSlot::supports(spec.dspType)) {
            errOut = "Procesador JMC DSP desconocido.";
            return false;
        }
        if (match == current->end() && !spec.dspType.empty()) {
            dsp = std::make_unique<NativeDspSlot>(spec.dspType, rate, size, spec.dspParams);
        } else if (match == current->end()) {
            plugin = std::make_unique<Vst3UnifiedInstance>(uiThread_);
            if (!plugin->load(spec.path, spec.classIndex, sampleRate_.load(), maxBlockSize_.load(), false, errOut)) {
                return false;
            }
            if (plugin->meta().isInstrument) {
                errOut = "Un bus sólo admite efectos VST3.";
                return false;
            }
            if (!spec.state.empty() && !plugin->applyStateBase64(spec.state, errOut)) return false;
        }
        if (plugin) {
            for (const auto& param : spec.params) {
                if (!plugin->enqueueParamPlain(param.first, param.second)) {
                    errOut = "Cola de parámetros VST3 llena.";
                    return false;
                }
            }
        }
        std::unique_ptr<RackDryMix> dryMix;
        if (spec.dspType.empty() && spec.wet > 0 && spec.wet < 0.999) {
            if (match == current->end() || !match->dryMix) {
                dryMix = std::make_unique<RackDryMix>(size);
                dryMix->delay.setDelaySamples(plugin ? plugin->latencySamples() : match->plugin->latencySamples());
            }
        }
        next.push_back({spec, std::move(plugin), std::move(dsp), std::move(dryMix), rate, size});
    }

    for (size_t i = 0; i < reuse.size(); ++i) {
        if (reuse[i] >= current->size() || specs[i].bypassed) continue;
        const auto& previous = (*current)[reuse[i]];
        if (!previous.plugin || (!previous.spec.bypassed && previous.spec.params == specs[i].params)) continue;
        for (const auto& param : specs[i].params) {
            if (!previous.plugin->enqueueParamPlain(param.first, param.second)) {
                errOut = "Cola de parámetros VST3 llena.";
                return false;
            }
        }
    }

    std::vector<std::vector<std::pair<std::string, double>>> parameters;
    parameters.reserve(specs.size());
    for (const auto& spec : specs) parameters.push_back(spec.dspParams);

    structuralEditInProgress_.store(true, std::memory_order_seq_cst);
    while (rtCallbackActive_.load(std::memory_order_seq_cst)) std::this_thread::yield();
    {
        std::lock_guard<std::mutex> lock(graphMtx_);
        for (size_t i = 0; i < reuse.size(); ++i) {
            if (reuse[i] >= current->size()) continue;
            auto& old = (*current)[reuse[i]];
            next[i].plugin = std::move(old.plugin);
            next[i].dsp = std::move(old.dsp);
            if (next[i].plugin && next[i].spec.wet > 0 && next[i].spec.wet < 0.999 && old.dryMix)
                next[i].dryMix = std::move(old.dryMix);
            if (next[i].dsp && old.spec.dspParams != next[i].spec.dspParams)
                next[i].dsp->setParams(parameters[i]);
        }
        current->swap(next);
        recomputePdcLocked();
    }
    structuralEditInProgress_.store(false, std::memory_order_release);
    // Destruction of the retired instances may call the plug-in UI thread.
    return true;
}

bool AudioGraphEngine::configureTrackDspRack(int32_t trackId,
                                             const std::vector<BusVstInsertSpec>& specs,
                                             std::string& errOut) {
    const double rate = sampleRate_.load(std::memory_order_acquire);
    const int32_t size = maxBlockSize_.load(std::memory_order_acquire);

    std::unordered_set<std::string> ids;
    for (const auto& spec : specs) {
        if (spec.id.empty() || !ids.insert(spec.id).second) {
            errOut = "Identificador DSP vacío o duplicado.";
            return false;
        }
        if (spec.dspType.empty() || !NativeDspSlot::supports(spec.dspType)) {
            errOut = "Procesador JMC DSP desconocido: " + spec.dspType;
            return false;
        }
    }

    // Fast path: if slot IDs, types, sampleRate, and blockSize match, update atomics in-place without stopping RT!
    {
        std::lock_guard<std::mutex> lock(graphMtx_);
        auto* track = findTrackLocked(trackId);
        if (!track) {
            errOut = "Track no encontrado: " + std::to_string(trackId);
            return false;
        }
        auto& current = track->dspRack;
        if (current.size() == specs.size()) {
            bool sameLayout = true;
            for (size_t i = 0; i < specs.size(); ++i) {
                if (!current[i].dsp ||
                    current[i].spec.id != specs[i].id ||
                    current[i].spec.dspType != specs[i].dspType ||
                    current[i].spec.beforeVstSlot != specs[i].beforeVstSlot ||
                    current[i].sampleRate != rate ||
                    current[i].blockSize != size) {
                    sameLayout = false;
                    break;
                }
            }
            if (sameLayout) {
                for (size_t i = 0; i < specs.size(); ++i) {
                    const bool latencyChanged =
                        current[i].spec.bypassed != specs[i].bypassed ||
                        ((current[i].spec.wet > 0) != (specs[i].wet > 0));
                    if (current[i].spec.bypassed != specs[i].bypassed || current[i].spec.wet != specs[i].wet ||
                        current[i].spec.dspParams != specs[i].dspParams)
                        track->frozenRequested.store(false, std::memory_order_release);
                    current[i].spec.bypassed = specs[i].bypassed;
                    current[i].spec.wet = specs[i].wet;
                    current[i].spec.dspParams = specs[i].dspParams;
                    current[i].dsp->setParamsCopy(specs[i].dspParams);
                    current[i].dsp->setBypassed(specs[i].bypassed);
                    current[i].dsp->setWet(specs[i].wet);
                    if (latencyChanged) trackDspPdcDirty_.store(true, std::memory_order_release);
                }
                return true;
            }
        }
    }

    // Structural path: build new slots outside the RT barrier, reuse matching instances
    std::vector<BusVstInsert> next;
    std::vector<size_t> reuse;
    next.reserve(specs.size());
    reuse.reserve(specs.size());

    {
        std::lock_guard<std::mutex> lock(graphMtx_);
        auto* track = findTrackLocked(trackId);
        if (!track) {
            errOut = "Track no encontrado: " + std::to_string(trackId);
            return false;
        }
        auto& current = track->dspRack;
        for (const auto& spec : specs) {
            auto match = std::find_if(current.begin(), current.end(), [&](const BusVstInsert& insert) {
                return insert.dsp && insert.spec.id == spec.id && insert.spec.dspType == spec.dspType &&
                       insert.sampleRate == rate && insert.blockSize == size;
            });
            reuse.push_back(static_cast<size_t>(match - current.begin()));
            std::unique_ptr<NativeDspSlot> dsp;
            if (match == current.end()) {
                dsp = std::make_unique<NativeDspSlot>(spec.dspType, rate, size, spec.dspParams);
                dsp->setBypassed(spec.bypassed);
                dsp->setWet(spec.wet);
            }
            next.push_back({spec, nullptr, std::move(dsp), nullptr, rate, size});
        }
    }

    structuralEditInProgress_.store(true, std::memory_order_seq_cst);
    while (rtCallbackActive_.load(std::memory_order_seq_cst)) std::this_thread::yield();
    {
        std::lock_guard<std::mutex> lock(graphMtx_);
        auto* track = findTrackLocked(trackId);
        if (!track) {
            structuralEditInProgress_.store(false, std::memory_order_release);
            errOut = "Track no encontrado: " + std::to_string(trackId);
            return false;
        }
        track->frozenRequested.store(false, std::memory_order_release);
        auto& current = track->dspRack;
        for (size_t i = 0; i < reuse.size(); ++i) {
            if (reuse[i] >= current.size()) continue;
            auto& old = current[reuse[i]];
            next[i].dsp = std::move(old.dsp);
            if (next[i].dsp) {
                next[i].dsp->setParamsCopy(next[i].spec.dspParams);
                next[i].dsp->setBypassed(next[i].spec.bypassed);
                next[i].dsp->setWet(next[i].spec.wet);
            }
        }
        current.swap(next);
        recomputePdcLocked();
    }
    structuralEditInProgress_.store(false, std::memory_order_release);
    return true;
}

BusVstInsert* AudioGraphEngine::findBusRackInsert(const std::string& busId, const std::string& instanceId) {
    std::lock_guard<std::mutex> lock(graphMtx_);
    auto* bus = findBusLocked(busId);
    if (!bus && busId != "master") return nullptr;
    auto& rack = busId == "master" ? masterRack_ : bus->rackInserts;
    for (auto& insert : rack) {
        if (insert.plugin && insert.spec.id == instanceId) return &insert;
    }
    return nullptr;
}

bool AudioGraphEngine::openPluginEditor(int32_t trackId, bool isInstrument, int slotIndex, const std::string& title, std::string& errOut) {
    Vst3UnifiedInstance* plug = nullptr;
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        plug = findPluginLocked(trackId, isInstrument, slotIndex);
    }
    if (!plug) {
        errOut = "Plugin no encontrado en pista/slot.";
        return false;
    }
    clearTrackFrozenClip(trackId);
    return plug->openEditor(title, errOut);
}

bool AudioGraphEngine::closePluginEditor(int32_t trackId, bool isInstrument, int slotIndex) {
    Vst3UnifiedInstance* plug = nullptr;
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        plug = findPluginLocked(trackId, isInstrument, slotIndex);
    }
    if (!plug) return false;
    plug->closeEditor();
    return true;
}

bool AudioGraphEngine::setPluginParam(int32_t trackId, bool isInstrument, int slotIndex, uint32_t paramId, double normVal) {
    std::lock_guard<std::mutex> lk(graphMtx_);
    auto* plug = findPluginLocked(trackId, isInstrument, slotIndex);
    if (!plug) return false;
    if (auto* t = findTrackLocked(trackId)) t->frozenRequested.store(false, std::memory_order_release);
    return plug->enqueueParamNormalized(paramId, normVal, 0);
}

bool AudioGraphEngine::applyPluginStateBase64(int32_t trackId, bool isInstrument, int slotIndex, const std::string& b64, std::string& errOut) {
    Vst3UnifiedInstance* plug = nullptr;
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        plug = findPluginLocked(trackId, isInstrument, slotIndex);
    }
    if (!plug) {
        errOut = "Plugin no encontrado.";
        return false;
    }
    clearTrackFrozenClip(trackId);
    return plug->applyStateBase64(b64, errOut);
}

bool AudioGraphEngine::capturePluginStateBase64(int32_t trackId, bool isInstrument, int slotIndex, std::string& b64Out, std::string& errOut) {
    Vst3UnifiedInstance* plug = nullptr;
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        plug = findPluginLocked(trackId, isInstrument, slotIndex);
    }
    if (!plug) {
        errOut = "Plugin no encontrado.";
        return false;
    }
    return plug->captureStateBase64(b64Out, errOut);
}

bool AudioGraphEngine::enqueueLiveMidi(int32_t trackId, const RtMidiEvent& ev) {
    std::lock_guard<std::mutex> lk(graphMtx_);
    auto* t = findTrackLocked(trackId);
    if (!t) return false;
    if (recording_.load(std::memory_order_relaxed) && t->recArmed.load(std::memory_order_relaxed)) {
        recordedMidiQueue_.push({trackId, projectSamplePos_.load(std::memory_order_relaxed), ev});
    }
    return t->liveMidiQueue.push(ev);
}

void AudioGraphEngine::routePhysicalMidi(const std::string& deviceId, const RtMidiEvent& ev) {
    std::lock_guard<std::mutex> lk(graphMtx_);
    const bool isRec = recording_.load(std::memory_order_relaxed);
    const int64_t projPos = projectSamplePos_.load(std::memory_order_relaxed);
    for (auto& t : tracks_) {
        if (!t || t->kind != TrackKind::Instrument) continue;
        // Strict routing: ONLY route to tracks that are armed or monitored, AND match device/channel!
        const bool armed = t->recArmed.load(std::memory_order_relaxed);
        const bool mon = t->monitorEnabled.load(std::memory_order_relaxed);
        if (!armed && !mon && ev.kind != RtMidiEvent::Kind::NoteOff) continue;
        if (!t->midiInputDeviceId.empty() && t->midiInputDeviceId != "all" && t->midiInputDeviceId != deviceId) continue;
        const int32_t reqCh = t->midiInputChannel.load(std::memory_order_relaxed);
        if (reqCh >= 0 && reqCh != ev.channel) continue;
        t->liveMidiQueue.push(ev);
        if (isRec && armed) {
            recordedMidiQueue_.push({t->trackId, projPos, ev});
        }
    }
}

bool AudioGraphEngine::setTrackAudioClip(int32_t trackId, int64_t startSample, std::vector<float> L, std::vector<float> R) {
    structuralEditInProgress_.store(true, std::memory_order_seq_cst);
    while (rtCallbackActive_.load(std::memory_order_seq_cst)) {
        std::this_thread::yield();
    }
    bool ok = false;
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        if (auto* t = findTrackLocked(trackId)) {
            t->frozenRequested.store(false, std::memory_order_release);
            t->frozenClips.clear();
            t->audioClips.clear();
            if (!L.empty()) {
                if (R.empty()) R = L;
                AudioClipData c;
                c.clipId = "inline";
                c.startSample = startSample;
                c.trimStartSample = 0;
                c.lengthSamples = static_cast<int64_t>(L.size());
                c.gain = 1.0f;
                c.left = std::move(L);
                c.right = std::move(R);
                t->audioClips.push_back(std::move(c));
            }
            ok = true;
        }
    }
    structuralEditInProgress_.store(false, std::memory_order_release);
    return ok;
}

bool AudioGraphEngine::addTrackAudioClipFromWav(int32_t trackId,
                                                const std::string& clipId,
                                                const std::string& wavPath,
                                                int64_t startSample,
                                                int64_t trimStartSample,
                                                int64_t lengthSamples,
                                                float gain,
                                                bool clearExisting,
                                                std::string& errOut) {
    const double sr = sampleRate_.load(std::memory_order_acquire);
    const auto sourcePath = std::filesystem::u8path(wavPath);
    std::error_code sourceError;
    const auto sourceSize = std::filesystem::file_size(sourcePath, sourceError);
    const bool sizeValid = !sourceError;
    const auto sourceTime = std::filesystem::last_write_time(sourcePath, sourceError);
    const bool sourceValid = sizeValid && !sourceError;
    const auto clipName = clipId.empty() ? wavPath : clipId;
    const auto start = std::max<int64_t>(0, startSample);
    const auto trim = std::max<int64_t>(0, trimStartSample);
    const auto level = std::max(0.0f, std::min(4.0f, gain));
    // The staged path is unique for each uploaded buffer. Repeated transport
    // preparation must not decode it again or interrupt the audio callback.
    if (clearExisting && sourceValid) {
        std::lock_guard<std::mutex> lk(graphMtx_);
        if (auto* t = findTrackLocked(trackId); t && t->audioClips.size() == 1) {
            const auto& c = t->audioClips.front();
            const auto len = lengthSamples > 0 ? lengthSamples : static_cast<int64_t>(c.left.size());
            if (c.clipId == clipName && c.sourceWavPath == wavPath &&
                c.sourceFileBytes == sourceSize && c.sourceWriteTime == sourceTime &&
                c.decodedSampleRate == sr && c.startSample == start &&
                c.trimStartSample == trim && c.lengthSamples == len && c.gain == level) {
                clipReloadsAvoided_.fetch_add(1, std::memory_order_relaxed);
                return true;
            }
        }
    }
    LoadedWavClip loaded;
    if (!loadWavFileToStereoFloat(wavPath, sr, loaded, errOut)) {
        return false;
    }

    structuralEditInProgress_.store(true, std::memory_order_seq_cst);
    while (rtCallbackActive_.load(std::memory_order_seq_cst)) {
        std::this_thread::yield();
    }
    bool ok = false;
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        if (auto* t = findTrackLocked(trackId)) {
            t->frozenRequested.store(false, std::memory_order_release);
            t->frozenClips.clear();
            if (clearExisting) t->audioClips.clear();
            AudioClipData c;
            c.clipId = clipName;
            if (sourceValid) {
                c.sourceWavPath = wavPath;
                c.sourceFileBytes = sourceSize;
                c.sourceWriteTime = sourceTime;
                c.decodedSampleRate = sr;
            }
            c.startSample = start;
            c.trimStartSample = std::max<int64_t>(0, trimStartSample);
            c.lengthSamples = lengthSamples > 0 ? lengthSamples : static_cast<int64_t>(loaded.left.size());
            c.gain = std::max(0.0f, std::min(4.0f, gain));
            c.left = std::move(loaded.left);
            c.right = std::move(loaded.right);
            t->audioClips.push_back(std::move(c));
            ok = true;
        } else {
            errOut = "Track no encontrado.";
        }
    }
    structuralEditInProgress_.store(false, std::memory_order_release);
    return ok;
}

bool AudioGraphEngine::setTrackFrozenClip(int32_t trackId, const std::string& wavPath,
                                           int64_t startSample, int64_t trimStartSample, std::string& errOut) {
    const double sr = sampleRate_.load(std::memory_order_acquire);
    LoadedWavClip loaded;
    if (!loadWavFileToStereoFloat(wavPath, sr, loaded, errOut)) return false;
    if (loaded.left.empty() || loaded.left.size() != loaded.right.size()) {
        errOut = "PCM congelado invalido.";
        return false;
    }
    AudioClipData clip;
    clip.clipId = "frozen";
    clip.startSample = std::max<int64_t>(0, startSample);
    clip.trimStartSample = std::max<int64_t>(0, trimStartSample);
    clip.lengthSamples = static_cast<int64_t>(loaded.left.size());
    clip.left = std::move(loaded.left);
    clip.right = std::move(loaded.right);
    std::vector<AudioClipData> next;
    next.push_back(std::move(clip));
    structuralEditInProgress_.store(true, std::memory_order_seq_cst);
    while (rtCallbackActive_.load(std::memory_order_seq_cst)) std::this_thread::yield();
    bool ok = false;
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        auto* t = findTrackLocked(trackId);
        if (t && t->kind == TrackKind::Audio && !t->audioClips.empty() &&
            !t->recArmed.load(std::memory_order_relaxed) && !t->monitorEnabled.load(std::memory_order_relaxed) &&
            sr == sampleRate_.load(std::memory_order_acquire)) {
            bool editorOpen = false;
            for (const auto& ins : t->inserts) if (ins && ins->isEditorOpen()) editorOpen = true;
            if (!editorOpen) {
                t->frozenClips.swap(next);
                t->frozenRequested.store(true, std::memory_order_release);
                ok = true;
            }
        }
    }
    structuralEditInProgress_.store(false, std::memory_order_release);
    if (!ok) errOut = "Freeze requiere toma DRY, MON OFF, pista desarmada y ventanas VST cerradas.";
    return ok;
}

bool AudioGraphEngine::clearTrackFrozenClip(int32_t trackId) {
    std::lock_guard<std::mutex> lk(graphMtx_);
    if (auto* t = findTrackLocked(trackId)) {
        t->frozenRequested.store(false, std::memory_order_release);
        return true;
    }
    return false;
}

bool AudioGraphEngine::clearTrackAudioClips(int32_t trackId) {
    structuralEditInProgress_.store(true, std::memory_order_seq_cst);
    while (rtCallbackActive_.load(std::memory_order_seq_cst)) {
        std::this_thread::yield();
    }
    bool ok = false;
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        if (auto* t = findTrackLocked(trackId)) {
            t->frozenRequested.store(false, std::memory_order_release);
            t->frozenClips.clear();
            t->audioClips.clear();
            ok = true;
        }
    }
    structuralEditInProgress_.store(false, std::memory_order_release);
    return ok;
}

bool AudioGraphEngine::setTrackMidiNotes(int32_t trackId, std::vector<MidiClipNote> notes) {
    return setTrackMidiClip(trackId, std::move(notes), {});
}

bool AudioGraphEngine::setTrackMidiClip(int32_t trackId,
                                        std::vector<MidiClipNote> notes,
                                        std::vector<MidiClipControl> controls) {
    // Build the immutable timeline off the audio thread. Keep source order for equal timestamps.
    auto timeline = controls;
    timeline.reserve(controls.size() + notes.size() * 2);
    for (const auto& note : notes) {
        timeline.push_back({note.startSample, RtMidiEvent::Kind::NoteOn, note.channel, note.pitch, note.velocity});
        timeline.push_back({note.endSample, RtMidiEvent::Kind::NoteOff, note.channel, note.pitch, 0.0f});
    }
    std::stable_sort(timeline.begin(), timeline.end(), [](const MidiClipControl& a, const MidiClipControl& b) {
        return a.samplePos < b.samplePos;
    });

    structuralEditInProgress_.store(true, std::memory_order_seq_cst);
    while (rtCallbackActive_.load(std::memory_order_seq_cst)) {
        std::this_thread::yield();
    }
    bool ok = false;
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        if (auto* t = findTrackLocked(trackId)) {
            t->midiTimeline.swap(timeline);
            t->midiControls = std::move(controls);
            ok = true;
        }
    }
    structuralEditInProgress_.store(false, std::memory_order_release);
    return ok;
}

static void releaseAllMidiNotesOnTrack(EngineTrack* t) {
    if (!t) return;
    for (int16_t ch = 0; ch < 16; ++ch) {
        RtMidiEvent sustainOff{RtMidiEvent::Kind::ControlChange, 0, ch, 64, 0.0f};
        RtMidiEvent allNotesOff{RtMidiEvent::Kind::ControlChange, 0, ch, 123, 0.0f};
        if (t->instrument && t->instrument->isLoaded()) {
            t->instrument->enqueueMidiEvent(sustainOff);
            t->instrument->enqueueMidiEvent(allNotesOff);
        }
        for (auto& ins : t->inserts) {
            if (ins && ins->isLoaded() && ins->meta().hasEventInput) {
                ins->enqueueMidiEvent(sustainOff);
                ins->enqueueMidiEvent(allNotesOff);
            }
        }
    }
}

static void chaseMidiControlsOnTrack(EngineTrack* t, int64_t targetSamplePos) {
    if (!t || t->midiControls.empty()) return;
    // Keep only the latest control value at or before targetSamplePos per (kind, channel, data1)
    std::map<int64_t, MidiClipControl> latest;
    for (const auto& c : t->midiControls) {
        if (c.samplePos <= targetSamplePos) {
            const int64_t key = (static_cast<int64_t>(c.kind) << 24) |
                                (static_cast<int64_t>(c.channel & 0x0F) << 16) |
                                static_cast<int64_t>(c.data1 & 0xFFFF);
            auto it = latest.find(key);
            if (it == latest.end() || c.samplePos >= it->second.samplePos) {
                latest[key] = c;
            }
        }
    }
    for (const auto& kv : latest) {
        RtMidiEvent ev{};
        ev.kind = kv.second.kind;
        ev.sampleOffset = 0;
        ev.channel = kv.second.channel;
        ev.data1 = kv.second.data1;
        ev.value = kv.second.value;
        if (t->instrument && t->instrument->isLoaded()) {
            t->instrument->enqueueMidiEvent(ev);
        }
        for (auto& ins : t->inserts) {
            if (ins && ins->isLoaded() && ins->meta().hasEventInput) {
                ins->enqueueMidiEvent(ev);
            }
        }
    }
}

void AudioGraphEngine::setTransportPlaying(bool playing) {
    const bool wasPlaying = playing_.load(std::memory_order_acquire);
    if (playing && !wasPlaying) {
        transportAnchorSample_.store(deviceSamplePos_.load(std::memory_order_acquire), std::memory_order_release);
        const int64_t curPos = projectSamplePos_.load(std::memory_order_acquire);
        std::lock_guard<std::mutex> lk(graphMtx_);
        for (auto& t : tracks_) {
            chaseMidiControlsOnTrack(t.get(), curPos);
        }
    } else if (!playing && wasPlaying) {
        std::lock_guard<std::mutex> lk(graphMtx_);
        for (auto& t : tracks_) {
            releaseAllMidiNotesOnTrack(t.get());
        }
    }
    playing_.store(playing, std::memory_order_release);
}

void AudioGraphEngine::setTransportTempo(double tempo, int32_t sigNum, int32_t sigDen) {
    tempo_.store(std::max(20.0, std::min(300.0, tempo)), std::memory_order_release);
    timeSigNum_.store(std::max<int32_t>(1, sigNum), std::memory_order_release);
    timeSigDen_.store(std::max<int32_t>(1, sigDen), std::memory_order_release);
}

void AudioGraphEngine::seekSamples(int64_t samplePos) {
    // ONLY moves projectSamplePos; NEVER touches monotonic deviceSamplePos!
    const int64_t clamped = std::max<int64_t>(0, samplePos);
    projectSamplePos_.store(clamped, std::memory_order_release);
    transportAnchorSample_.store(deviceSamplePos_.load(std::memory_order_acquire), std::memory_order_release);
    std::lock_guard<std::mutex> lk(graphMtx_);
    for (auto& t : tracks_) {
        releaseAllMidiNotesOnTrack(t.get());
        chaseMidiControlsOnTrack(t.get(), clamped);
    }
}

void AudioGraphEngine::setLoopRange(bool enabled, int64_t startSample, int64_t endSample) {
    loopStartSample_.store(std::max<int64_t>(0, startSample), std::memory_order_release);
    loopEndSample_.store(std::max<int64_t>(startSample + 1, endSample), std::memory_order_release);
    loopEnabled_.store(enabled && endSample > startSample, std::memory_order_release);
}

void AudioGraphEngine::setMetronome(bool enabled, float gain) {
    metroEnabled_.store(enabled, std::memory_order_release);
    metroGain_.store(std::max(0.0f, std::min(2.0f, gain)), std::memory_order_release);
}

void AudioGraphEngine::setMetronomeGrid(std::vector<MetroBeatEvent> beats) {
    std::sort(beats.begin(), beats.end(), [](const MetroBeatEvent& a, const MetroBeatEvent& b) {
        return a.samplePos < b.samplePos;
    });
    structuralEditInProgress_.store(true, std::memory_order_seq_cst);
    while (rtCallbackActive_.load(std::memory_order_seq_cst)) {
        std::this_thread::yield();
    }
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        metroGrid_ = std::move(beats);
    }
    structuralEditInProgress_.store(false, std::memory_order_release);
}

void AudioGraphEngine::setDiagnosticTestTone(bool enabled) {
    diagnosticTestToneEnabled_.store(enabled, std::memory_order_release);
}

void AudioGraphEngine::setMaster(float gain, bool muted) {
    masterGain_.store(std::max(0.0f, std::min(4.0f, gain)), std::memory_order_release);
    masterMuted_.store(muted, std::memory_order_release);
}

void AudioGraphEngine::setCompensatedLatencySamples(int32_t samples) {
    compensatedLatencySamples_.store(std::max<int32_t>(0, samples), std::memory_order_release);
}

bool AudioGraphEngine::startRecordingAt(int64_t targetSamplePos,
                                        const std::string& outDir,
                                        std::string& errOut,
                                        int64_t targetDeviceSamplePos,
                                        bool preserveRaw,
                                        int32_t vstiTrackId,
                                        int32_t excludePlaybackTrackId) {
    if (vstiTrackId >= -1 &&
        (recording_.load(std::memory_order_acquire) || recordingScheduled_.load(std::memory_order_acquire))) {
        errOut = "Ya existe una grabacion activa.";
        return false;
    }
    std::error_code ec;
    std::filesystem::create_directories(outDir, ec);

    std::vector<TrackRecordingTarget> targets;
    bool hasArmedMidi = false;
    const int32_t compSamples = compensatedLatencySamples_.load(std::memory_order_acquire);
    const int64_t startPos = std::max<int64_t>(0, targetSamplePos);
    const uint64_t epoch = clockEpoch_.load(std::memory_order_acquire);
    if (vstiTrackId >= -1) {
        std::lock_guard<std::mutex> lk(graphMtx_);
        const bool hasSource = std::any_of(tracks_.begin(), tracks_.end(), [vstiTrackId](const auto& t) {
            return t->kind == TrackKind::Instrument && t->instrument && t->instrument->isLoaded() &&
                   (vstiTrackId == -1 || t->trackId == vstiTrackId);
        });
        if (!hasSource) {
            errOut = "La fuente VSTi seleccionada no esta cargada en el motor unificado.";
            return false;
        }
        vstiRecordRing_.reset();
        TrackRecordingTarget target;
        target.trackId = vstiTrackId;
        target.filePath = (std::filesystem::path(outDir) / "vsti-dry.wav").string();
        target.stereo = true;
        target.projectStartSample = startPos;
        target.clockEpoch = epoch;
        target.nonDestructive = true;
        target.ring = &vstiRecordRing_;
        targets.push_back(std::move(target));
    } else {
        std::lock_guard<std::mutex> lk(graphMtx_);
        for (auto& t : tracks_) {
            if (!t->recArmed.load(std::memory_order_acquire)) continue;
            if (t->kind == TrackKind::Instrument) {
                hasArmedMidi = true;
                continue;
            }
            t->dryRing.reset();
            TrackRecordingTarget tgt;
            tgt.trackId = t->trackId;
            tgt.filePath = (std::filesystem::path(outDir) / ("track-" + std::to_string(t->trackId) + "-dry.wav")).string();
            tgt.stereo = t->input.stereo;
            // ATLAS 4.1 Phase 3: preserveRaw keeps 100% of raw samples (non-destructive) and records signed offset in manifest.
            tgt.trimSamplesRemaining = preserveRaw ? 0 : compSamples;
            tgt.compensationOffsetSamples = -compSamples;
            tgt.projectStartSample = startPos;
            tgt.clockEpoch = epoch;
            tgt.nonDestructive = preserveRaw;
            tgt.ring = &t->dryRing;
            targets.push_back(std::move(tgt));
        }
    }
    if (targets.empty() && !hasArmedMidi) {
        errOut = "No hay pistas armadas (recArmed) para grabar.";
        return false;
    }

    recordedMidiQueue_.clear();
    recFirstDeviceSamplePos_.store(-1, std::memory_order_release);
    recLastDeviceSamplePos_.store(-1, std::memory_order_release);

    if (!targets.empty()) {
        const uint32_t sr = static_cast<uint32_t>(sampleRate_.load(std::memory_order_acquire));
        if (!diskWriter_.start(std::move(targets), sr)) {
            errOut = "No se pudieron abrir los archivos WAV de grabacion en " + outDir;
            return false;
        }
    }

    recordingVstiTrackId_.store(vstiTrackId, std::memory_order_release);
    recordingExcludedPlaybackTrackId_.store(excludePlaybackTrackId, std::memory_order_relaxed);
    recStartSamplePos_.store(startPos, std::memory_order_release);
    const int64_t currentDevPos = deviceSamplePos_.load(std::memory_order_acquire);
    if (targetDeviceSamplePos > currentDevPos) {
        // Schedule exact future activation on RT thread without mutating playing_/recording_ early
        scheduledRecDeviceSamplePos_.store(targetDeviceSamplePos, std::memory_order_release);
        recordingScheduled_.store(true, std::memory_order_release);
    } else {
        scheduledRecDeviceSamplePos_.store(-1, std::memory_order_release);
        recordingScheduled_.store(false, std::memory_order_release);
        // Move ONLY projectSamplePos, preserving strictly monotonic deviceSamplePos!
        projectSamplePos_.store(startPos, std::memory_order_release);
        transportAnchorSample_.store(currentDevPos, std::memory_order_release);
        recording_.store(true, std::memory_order_release);
        playing_.store(true, std::memory_order_release);
    }
    return true;
}

std::vector<FinishedRecordingInfo> AudioGraphEngine::stopRecording(std::vector<RecordedMidiEvent>* outMidiEvents) {
    recordingScheduled_.store(false, std::memory_order_release);
    scheduledRecDeviceSamplePos_.store(-1, std::memory_order_release);
    recording_.store(false, std::memory_order_release);
    if (outMidiEvents) {
        outMidiEvents->clear();
        RecordedMidiEvent ev{};
        while (recordedMidiQueue_.pop(ev)) {
            outMidiEvents->push_back(ev);
        }
    }
    // Let the current producer finish before the writer drains its last block.
    while (rtCallbackActive_.load(std::memory_order_seq_cst)) std::this_thread::yield();
    auto files = diskWriter_.stopAndFinalize();
    const int64_t firstDev = recFirstDeviceSamplePos_.load(std::memory_order_acquire);
    const int64_t lastDev = recLastDeviceSamplePos_.load(std::memory_order_acquire);
    for (auto& f : files) {
        f.firstDeviceSamplePos = firstDev;
        f.lastDeviceSamplePos = lastDev;
    }
    return files;
}

void AudioGraphEngine::triggerLoopbackPulse(int32_t inputCh) {
    lbInputCh_.store(std::max<int32_t>(0, inputCh), std::memory_order_release);
    lbMeasuredSamples_.store(-1, std::memory_order_release);
    lbMeasuredPeak_.store(0.0f, std::memory_order_release);
    lbCompleted_.store(false, std::memory_order_release);
    lbPulseSent_.store(false, std::memory_order_release);
    lbArmed_.store(true, std::memory_order_release);
}

// ==================== CORE REALTIME BLOCK PROCESSOR ====================

void AudioGraphEngine::processBlockInternal(const float* const* hwInputs,
                                            int32_t numHwInputs,
                                            float* outMasterL,
                                            float* outMasterR,
                                            int32_t numFrames,
                                            bool isOffline, CallbackProfile* profile) noexcept {
    // Freeze is post-insert, pre-fader PCM, independent from original DRY audio.
    // Arming, monitoring or opening an editor invalidates it permanently until restaged.
    bool freezeChanged = false;
    for (auto& t : tracks_) {
        bool requested = t->frozenRequested.load(std::memory_order_acquire);
        if (requested && (t->kind != TrackKind::Audio || t->recArmed.load(std::memory_order_relaxed) ||
                          t->monitorEnabled.load(std::memory_order_relaxed))) requested = false;
        if (requested) for (const auto& ins : t->inserts) if (ins && ins->isEditorOpen()) { requested = false; break; }
        if (!requested) t->frozenRequested.store(false, std::memory_order_release);
        const bool active = requested && !t->frozenClips.empty();
        if (t->frozenActive.exchange(active, std::memory_order_acq_rel) != active) freezeChanged = true;
    }
    // Consume kLatencyChanged before routing this block, without a control-plane
    // lock or plugin UI call. Offline rendering uses the same compensation.
    if (freezeChanged || trackDspPdcDirty_.exchange(false, std::memory_order_acq_rel) ||
        lastPdcLatencyRevision_ != Vst3UnifiedInstance::latencyRevision())
        recomputePdcLocked();
    const int64_t devPos = deviceSamplePos_.load(std::memory_order_relaxed);
    int32_t scheduledRecIntraOffset = 0;
    if (!isOffline && recordingScheduled_.load(std::memory_order_acquire)) {
        const int64_t schedDev = scheduledRecDeviceSamplePos_.load(std::memory_order_acquire);
        if (devPos + numFrames > schedDev) {
            scheduledRecIntraOffset = static_cast<int32_t>(std::max<int64_t>(0, schedDev - devPos));
            const int64_t startPos = recStartSamplePos_.load(std::memory_order_acquire);
            projectSamplePos_.store(startPos, std::memory_order_release);
            transportAnchorSample_.store(schedDev, std::memory_order_release);
            recording_.store(true, std::memory_order_release);
            playing_.store(true, std::memory_order_release);
            recordingScheduled_.store(false, std::memory_order_release);
        }
    }

    const int64_t blockStart = projectSamplePos_.load(std::memory_order_relaxed);
    const int64_t blockEnd = blockStart + numFrames;
    const double sr = sampleRate_.load(std::memory_order_relaxed);
    const double tempo = tempo_.load(std::memory_order_relaxed);
    const int32_t sigNum = timeSigNum_.load(std::memory_order_relaxed);
    const int32_t sigDen = timeSigDen_.load(std::memory_order_relaxed);
    const bool masterCapture = !isOffline && masterCaptureActive_.load(std::memory_order_acquire);
    const bool isPlaying = playing_.load(std::memory_order_relaxed) || isOffline;
    const bool isRec = !isOffline && recording_.load(std::memory_order_acquire);
    const int64_t recStart = recStartSamplePos_.load(std::memory_order_relaxed);
    const int32_t vstiTrackId = recordingVstiTrackId_.load(std::memory_order_acquire);
    const bool captureVsti = isRec && vstiTrackId >= -1;
    const auto excludedPlaybackTrack = isRec ? recordingExcludedPlaybackTrackId_.load(std::memory_order_relaxed) : -1;
    if (captureVsti) {
        std::fill_n(vstiRecordL_.data(), numFrames, 0.0f);
        std::fill_n(vstiRecordR_.data(), numFrames, 0.0f);
    }

    std::memset(outMasterL, 0, sizeof(float) * static_cast<size_t>(numFrames));
    std::memset(outMasterR, 0, sizeof(float) * static_cast<size_t>(numFrames));

    // Zero all group bus accumulation buffers (zero heap alloc!)
    for (auto* b : busEvalOrder_) {
        std::memset(b->bufL.data(), 0, sizeof(float) * static_cast<size_t>(numFrames));
        std::memset(b->bufR.data(), 0, sizeof(float) * static_cast<size_t>(numFrames));
    }

    TransportBlockInfo tr{};
    tr.playing = isPlaying;
    tr.projectTimeSamples = blockStart;
    tr.sampleRate = sr;
    tr.tempo = tempo;
    tr.timeSigNum = sigNum;
    tr.timeSigDen = sigDen;

    bool anyTrackSolo = false;
    for (const auto& t : tracks_) {
        if (t->trackId != excludedPlaybackTrack && t->solo.load(std::memory_order_relaxed)) {
            anyTrackSolo = true;
            break;
        }
    }

    const auto trackMixStart = profile ? callbackCpuNs() : 0;
    // Each track owns its scratch, plugin instances, meters and PDC.
    // Recording and profiling remain serial to preserve their shared state.
    const auto processTrack = [&](EngineTrack* t) noexcept {
        float* liveL = t->scratchLiveL.data();
        float* liveR = t->scratchLiveR.data();
        float* chL = t->scratchChL.data();
        float* chR = t->scratchChR.data();
        std::memset(chL, 0, sizeof(float) * static_cast<size_t>(numFrames));
        std::memset(chR, 0, sizeof(float) * static_cast<size_t>(numFrames));

        const bool monOn = t->monitorEnabled.load(std::memory_order_relaxed);
        const bool armed = t->recArmed.load(std::memory_order_relaxed);
        const bool frozen = t->frozenActive.load(std::memory_order_relaxed);

        if (t->kind == TrackKind::Audio) {
            bool inputInvalid = false;
            if (!isOffline && !masterCapture && t->input.enabled) {
                {
                const CallbackStageTimer timer(profile, CallbackStage::input);
                if (!hwInputs || numHwInputs <= 0) {
                    inputInvalid = true;
                    std::memset(liveL, 0, sizeof(float) * static_cast<size_t>(numFrames));
                    std::memset(liveR, 0, sizeof(float) * static_cast<size_t>(numFrames));
                } else if (!t->input.stereo) {
                    if (t->input.chL >= 0 && t->input.chL < numHwInputs && hwInputs[t->input.chL]) {
                        const float* src = hwInputs[t->input.chL];
                        std::memcpy(liveL, src, sizeof(float) * static_cast<size_t>(numFrames));
                        std::memcpy(liveR, src, sizeof(float) * static_cast<size_t>(numFrames));
                    } else {
                        inputInvalid = true;
                        std::memset(liveL, 0, sizeof(float) * static_cast<size_t>(numFrames));
                        std::memset(liveR, 0, sizeof(float) * static_cast<size_t>(numFrames));
                    }
                } else {
                    const bool okL = (t->input.chL >= 0 && t->input.chL < numHwInputs && hwInputs[t->input.chL]);
                    const bool okR = (t->input.chR >= 0 && t->input.chR < numHwInputs && hwInputs[t->input.chR]);
                    if (!okL || !okR) inputInvalid = true;
                    if (okL) std::memcpy(liveL, hwInputs[t->input.chL], sizeof(float) * static_cast<size_t>(numFrames));
                    else std::memset(liveL, 0, sizeof(float) * static_cast<size_t>(numFrames));
                    if (okR) std::memcpy(liveR, hwInputs[t->input.chR], sizeof(float) * static_cast<size_t>(numFrames));
                    else std::memset(liveR, 0, sizeof(float) * static_cast<size_t>(numFrames));
                }

                }

                // DRY PRE-INSERT RECORDING TAP TO LOCK-FREE SPSC RING
                if (isRec && vstiTrackId == -2 && armed && blockEnd > recStart) {
                    const CallbackStageTimer timer(profile, CallbackStage::capture);
                    const int32_t projOff = blockStart < recStart ? static_cast<int32_t>(recStart - blockStart) : 0;
                    const int32_t offset = std::max(projOff, scheduledRecIntraOffset);
                    const int32_t count = numFrames - offset;
                    if (count > 0) {
                        const size_t pushed = t->dryRing.push(liveL + offset, liveR + offset, static_cast<size_t>(count));
                        if (pushed > 0) {
                            const int64_t firstSample = devPos + offset;
                            int64_t expected = -1;
                            recFirstDeviceSamplePos_.compare_exchange_strong(expected, firstSample, std::memory_order_acq_rel);
                            recLastDeviceSamplePos_.store(firstSample + static_cast<int64_t>(pushed) - 1, std::memory_order_release);
                        }
                    }
                }

                if (monOn) {
                    std::memcpy(chL, liveL, sizeof(float) * static_cast<size_t>(numFrames));
                    std::memcpy(chR, liveR, sizeof(float) * static_cast<size_t>(numFrames));
                }
            }
            if (!isOffline) {
                t->invalidInputError.store(inputInvalid, std::memory_order_relaxed);
            }

            // Recorded Audio Clip playback (NEVER silenced by monitorEnabled == false!)
            const auto& playbackClips = frozen ? t->frozenClips : t->audioClips;
            if (isPlaying && t->trackId != excludedPlaybackTrack && !playbackClips.empty()) {
                uint64_t readThisBlock = 0;
                for (const auto& clip : playbackClips) {
                    const int64_t bufLen = static_cast<int64_t>(clip.left.size());
                    const int64_t avail = std::max<int64_t>(0, bufLen - clip.trimStartSample);
                    const int64_t clipLen = (clip.lengthSamples > 0) ? std::min(clip.lengthSamples, avail) : avail;
                    const int64_t clipEnd = clip.startSample + clipLen;
                    if (clipLen <= 0 || clipEnd <= blockStart || clip.startSample >= blockEnd) continue;
                    const int64_t overlapStart = std::max(blockStart, clip.startSample);
                    const int64_t overlapEnd = std::min(blockEnd, clipEnd);
                    const float cg = clip.gain;
                    for (int64_t s = overlapStart; s < overlapEnd; ++s) {
                        const size_t dstIdx = static_cast<size_t>(s - blockStart);
                        const size_t srcIdx = static_cast<size_t>((s - clip.startSample) + clip.trimStartSample);
                        chL[dstIdx] += clip.left[srcIdx] * cg;
                        chR[dstIdx] += clip.right[srcIdx] * cg;
                    }
                    readThisBlock += static_cast<uint64_t>(overlapEnd - overlapStart);
                }
                if (!isOffline && readThisBlock > 0) {
                    t->clipSamplesRead.fetch_add(readThisBlock, std::memory_order_relaxed);
                }
            }

            // Forward MIDI events to Audio FX inserts that accept MIDI input (e.g. Neural DSP MANTRA)
            // without converting the audio track into an instrument track.
            {
                const CallbackStageTimer timer(profile, CallbackStage::midi);
                RtMidiEvent ev{};
                while (t->liveMidiQueue.pop(ev)) {
                    if(masterCapture)continue;
                    for (size_t idx = 0; idx < t->inserts.size(); ++idx) {
                        auto& ins = t->inserts[idx];
                        const bool bypassed = idx < t->insertBypassed.size() && t->insertBypassed[idx] != 0;
                        if (!frozen && !bypassed && ins && ins->isLoaded() && ins->meta().hasEventInput) {
                            ins->enqueueMidiEvent(ev);
                            if (!isOffline) t->midiEventsDelivered.fetch_add(1, std::memory_order_relaxed);
                        }
                    }
                }
            }
        } else {
            // INSTRUMENT / MIDI TRACK
            {
            const CallbackStageTimer timer(profile, CallbackStage::midi);
            RtMidiEvent ev{};
            while (t->liveMidiQueue.pop(ev)) {
                const bool isReleaseEvent =
                    ev.kind == RtMidiEvent::Kind::NoteOff ||
                    (ev.kind == RtMidiEvent::Kind::ControlChange &&
                     (ev.data1 == 123 || ev.data1 == 120 || (ev.data1 == 64 && ev.value <= 0.01f)));
                if (!masterCapture && (monOn || isReleaseEvent) && t->instrument && t->instrument->isLoaded()) {
                    t->instrument->enqueueMidiEvent(ev);
                    if (!isOffline) t->midiEventsDelivered.fetch_add(1, std::memory_order_relaxed);
                }
            }

            if (isPlaying && t->trackId != excludedPlaybackTrack && t->instrument && t->instrument->isLoaded()) {
                auto event = std::lower_bound(t->midiTimeline.begin(), t->midiTimeline.end(), blockStart,
                    [](const MidiClipControl& entry, int64_t start) { return entry.samplePos < start; });
                for (; event != t->midiTimeline.end() && event->samplePos < blockEnd; ++event) {
                    t->instrument->enqueueMidiEvent({event->kind, static_cast<int32_t>(event->samplePos - blockStart),
                                                    event->channel, event->data1, event->value});
                    if (!isOffline) t->midiEventsDelivered.fetch_add(1, std::memory_order_relaxed);
                }
            }

            }

            if (t->instrument && t->instrument->isLoaded()) {
                const int32_t busIdx = t->vstOutputBusIndex.load(std::memory_order_relaxed);
                {
                    const CallbackStageTimer timer(profile, CallbackStage::instrument, t->trackId);
                    t->instrument->processBlock(nullptr, nullptr, chL, chR, numFrames, tr, busIdx);
                }
                if (captureVsti && (vstiTrackId == -1 || t->trackId == vstiTrackId)) {
                    for (int32_t i = 0; i < numFrames; ++i) {
                        vstiRecordL_[i] += chL[i];
                        vstiRecordR_[i] += chR[i];
                    }
                }
            }
        }

        // Pre-FX peak meter (for Signal Trace: verifies signal enters FX chain!)
        if (!isOffline) {
            float preFxL = 0.0f;
            float preFxR = 0.0f;
            for (int32_t i = 0; i < numFrames; ++i) {
                const float al = std::fabs(chL[i]);
                const float ar = std::fabs(chR[i]);
                if (al > preFxL) preFxL = al;
                if (ar > preFxR) preFxR = ar;
            }
            if(masterCapture && isPlaying && t->kind==TrackKind::Instrument && blockEnd>masterCaptureStart_ && blockStart<masterCaptureEnd_){
                float peak=t->exportInstrumentPeak.load(std::memory_order_relaxed);
                const auto first=std::max<int64_t>(0,masterCaptureStart_-blockStart);
                const auto last=std::min<int64_t>(numFrames,masterCaptureEnd_-blockStart);
                for(auto i=first;i<last;++i)peak=std::max({peak,std::fabs(chL[i]),std::fabs(chR[i])});
                t->exportInstrumentPeak.store(peak,std::memory_order_relaxed);
            }
            t->preFxPeakL.store(preFxL, std::memory_order_relaxed);
            t->preFxPeakR.store(preFxR, std::memory_order_relaxed);
        }

        // Process DSP at its canonical position among the existing VST3 slots.
        // The position is structural; bypass/wet/parameters are read only from atomics.
        const auto processDspAt = [&](size_t position) noexcept {
            for (const auto& slot : t->dspRack) {
                const size_t boundary = std::min(t->inserts.size(), static_cast<size_t>(std::max(0, slot.spec.beforeVstSlot)));
                if (boundary != position || !slot.dsp) continue;
                const CallbackStageTimer timer(profile, CallbackStage::trackFx, t->trackId, -1);
                slot.dsp->process(chL, chR, numFrames, -1.0);
            }
        };
        if (!frozen) {
        // Serial VST3 Insert FX chain (respecting per-slot bypass without losing plugin state/GUI)
        for (size_t idx = 0; idx < t->inserts.size(); ++idx) {
            if (!t->dspRack.empty()) processDspAt(idx);
            const bool bypassed = idx < t->insertBypassed.size() && t->insertBypassed[idx] != 0;
            auto& ins = t->inserts[idx];
            if (!bypassed && ins && ins->isLoaded()) {
                const CallbackStageTimer timer(profile, CallbackStage::trackFx, t->trackId, static_cast<int32_t>(idx));
                ins->processBlock(chL, chR, chL, chR, numFrames, tr, 0);
            }
        }
        if (!t->dspRack.empty()) processDspAt(t->inserts.size());
        }

        // Post-FX / Pre-fader peak meter
        float prePkL = 0.0f;
        float prePkR = 0.0f;
        if (!isOffline) {
            for (int32_t i = 0; i < numFrames; ++i) {
                const float al = std::fabs(chL[i]);
                const float ar = std::fabs(chR[i]);
                if (al > prePkL) prePkL = al;
                if (ar > prePkR) prePkR = ar;
            }
            t->postFxPeakL.store(prePkL, std::memory_order_relaxed);
            t->postFxPeakR.store(prePkR, std::memory_order_relaxed);
            t->prePeakL.store(prePkL, std::memory_order_relaxed);
            t->prePeakR.store(prePkR, std::memory_order_relaxed);
        }

        // Gain / Pan / Mute / Solo
        const bool isMuted = t->muted.load(std::memory_order_relaxed);
        const bool isSolo = t->solo.load(std::memory_order_relaxed);
        const bool audible = anyTrackSolo ? (isSolo && !isMuted) : !isMuted;
        const float chGain = audible ? t->gain.load(std::memory_order_relaxed) : 0.0f;
        const float panVal = t->pan.load(std::memory_order_relaxed);
        const float panAngle = static_cast<float>((panVal + 1.0) * (kPi * 0.25));
        const float gL = chGain * std::cos(panAngle);
        const float gR = chGain * std::sin(panAngle);

        float pkL = 0.0f;
        float pkR = 0.0f;
        double sumSq = 0.0;
        for (int32_t i = 0; i < numFrames; ++i) {
            chL[i] *= gL;
            chR[i] *= gR;
            const float al = std::fabs(chL[i]);
            const float ar = std::fabs(chR[i]);
            if (al > pkL) pkL = al;
            if (ar > pkR) pkR = ar;
            sumSq += 0.5 * (static_cast<double>(chL[i]) * chL[i] + static_cast<double>(chR[i]) * chR[i]);
        }

        // PDC Delay Line alignment
        {
            const CallbackStageTimer timer(profile, CallbackStage::pdc);
            t->pdcDelay.processInPlace(chL, chR, numFrames);
        }

        if (!isOffline) {
            t->peakL.store(pkL, std::memory_order_relaxed);
            t->peakR.store(pkR, std::memory_order_relaxed);
            t->rms.store(static_cast<float>(std::sqrt(sumSq / std::max<int32_t>(1, numFrames))), std::memory_order_relaxed);
        }

    };

    // Offload at most one heavy track to one persistent helper. The callback
    // processes all other tracks; the final sum is always in the same order.
    // This also preserves serial processing within every VST/DSP chain.
    EngineTrack* helperTrack = nullptr;
    if (!isRec && !captureVsti && !profile && parallelTracksEnabled_.load(std::memory_order_acquire)) {
        size_t heavy = 0;
        for (const auto& t : tracks_) {
            if (t->frozenActive.load(std::memory_order_relaxed)) continue;
            bool hasFx = t->instrument && t->instrument->isLoaded();
            for (size_t i = 0; !hasFx && i < t->inserts.size(); ++i) {
                const bool bypassed = i < t->insertBypassed.size() && t->insertBypassed[i] != 0;
                hasFx = !bypassed && t->inserts[i] && t->inserts[i]->isLoaded();
            }
            if (hasFx) {
                if (!helperTrack) helperTrack = t.get();
                ++heavy;
            }
        }
        if (heavy < 2) helperTrack = nullptr;
    }
    struct ParallelJob {
        const decltype(processTrack)* fn;
        EngineTrack* track;
    } job{&processTrack, helperTrack};
    const bool dispatched = helperTrack && parallelWorker_.dispatch([](void* p) noexcept {
        const auto& j = *static_cast<ParallelJob*>(p);
        (*j.fn)(j.track);
    }, &job);
    for (auto& t : tracks_) {
        if (!dispatched || t.get() != helperTrack) processTrack(t.get());
    }
    if (dispatched) {
        parallelWorker_.wait();
        parallelBlocks_.fetch_add(1, std::memory_order_relaxed);
    }

    for (auto& t : tracks_) {
        const float* chL = t->scratchChL.data();
        const float* chR = t->scratchChR.data();
        // Route EXCLUSIVELY to target Group Bus OR Master (zero double-summing!)
        EngineBus* targetBus = t->outputBusId.empty() ? nullptr : findBusLocked(t->outputBusId);
        float* dstL = targetBus ? targetBus->bufL.data() : outMasterL;
        float* dstR = targetBus ? targetBus->bufR.data() : outMasterR;
        for (int32_t i = 0; i < numFrames; ++i) {
            dstL[i] += chL[i];
            dstR[i] += chR[i];
        }
    }

    if (trackMixStart) {
        const auto elapsed = callbackCpuNs() - trackMixStart;
        int64_t timed = 0;
        for (const auto stage : {CallbackStage::input, CallbackStage::capture, CallbackStage::midi,
                                CallbackStage::instrument, CallbackStage::trackFx, CallbackStage::pdc}) {
            timed += profile->stageNs[static_cast<size_t>(stage)];
        }
        profile->stageNs[static_cast<size_t>(CallbackStage::trackMix)] = std::max<int64_t>(0, elapsed - timed);
    }

    // 2. Evaluate Group Buses in topological order -> parent bus or Master
    bool anyBusSolo = false;
    for (const auto* b : busEvalOrder_) {
        if (b->solo.load(std::memory_order_relaxed)) {
            anyBusSolo = true;
            break;
        }
    }
    for (auto* b : busEvalOrder_) {
        const CallbackStageTimer timer(profile, CallbackStage::buses);
        float* bL = b->bufL.data();
        float* bR = b->bufR.data();
        for (auto& ins : b->inserts) {
            if (ins && ins->isLoaded()) {
                ins->processBlock(bL, bR, bL, bR, numFrames, tr, 0);
            }
        }
        processBusRack(b->rackInserts, bL, bR, numFrames, tr);
        const bool bMuted = b->muted.load(std::memory_order_relaxed);
        const bool bSolo = b->solo.load(std::memory_order_relaxed);
        const bool bAudible = anyBusSolo ? (bSolo && !bMuted) : !bMuted;
        const float bGain = bAudible ? b->gain.load(std::memory_order_relaxed) : 0.0f;
        const float panAngle = static_cast<float>((b->pan.load(std::memory_order_relaxed) + 1.0) * (kPi * 0.25));
        const float gL = bGain * std::cos(panAngle);
        const float gR = bGain * std::sin(panAngle);

        float pkL = 0.0f;
        float pkR = 0.0f;
        double sumSq = 0.0;
        for (int32_t i = 0; i < numFrames; ++i) {
            bL[i] *= gL;
            bR[i] *= gR;
            const float al = std::fabs(bL[i]);
            const float ar = std::fabs(bR[i]);
            if (al > pkL) pkL = al;
            if (ar > pkR) pkR = ar;
            sumSq += 0.5 * (static_cast<double>(bL[i]) * bL[i] + static_cast<double>(bR[i]) * bR[i]);
        }
        if (!isOffline) {
            b->peakL.store(pkL, std::memory_order_relaxed);
            b->peakR.store(pkR, std::memory_order_relaxed);
            b->rms.store(static_cast<float>(std::sqrt(sumSq / std::max<int32_t>(1, numFrames))), std::memory_order_relaxed);
        }

        EngineBus* parentBus = b->outputBusId.empty() ? nullptr : findBusLocked(b->outputBusId);
        float* dstL = parentBus ? parentBus->bufL.data() : outMasterL;
        float* dstR = parentBus ? parentBus->bufR.data() : outMasterR;
        for (int32_t i = 0; i < numFrames; ++i) {
            dstL[i] += bL[i];
            dstR[i] += bR[i];
        }
    }

    if (!masterRack_.empty()) {
        const CallbackStageTimer timer(profile, CallbackStage::masterRack);
        processBusRack(masterRack_, outMasterL, outMasterR, numFrames, tr);
    }

    const auto masterOutputStart = profile ? callbackCpuNs() : 0;
    // 3. Built-in C++ Metronome driven strictly by projectSamplePos (supports variable MIDI tempo/meter maps)
    if (!isOffline && !masterCapture && isPlaying && metroEnabled_.load(std::memory_order_relaxed)) {
        const float mGain = metroGain_.load(std::memory_order_relaxed);
        const int64_t clickLenDefault = std::max<int64_t>(1, static_cast<int64_t>(sr * 0.015));
        if (!metroGrid_.empty()) {
            const int64_t searchStart = std::max<int64_t>(0, blockStart - clickLenDefault);
            auto it = std::lower_bound(
                metroGrid_.begin(),
                metroGrid_.end(),
                searchStart,
                [](const MetroBeatEvent& ev, int64_t pos) { return ev.samplePos < pos; });
            for (; it != metroGrid_.end() && it->samplePos < blockEnd; ++it) {
                const int64_t beatStart = it->samplePos;
                const int64_t beatEnd = beatStart + clickLenDefault;
                const int64_t ovStart = std::max(blockStart, beatStart);
                const int64_t ovEnd = std::min(blockEnd, beatEnd);
                if (ovEnd <= ovStart) continue;
                const double freq = it->downbeat ? 1500.0 : 1000.0;
                for (int64_t s = ovStart; s < ovEnd; ++s) {
                    const int64_t inBeat = s - beatStart;
                    const double env = 1.0 - (static_cast<double>(inBeat) / static_cast<double>(clickLenDefault));
                    const float click = static_cast<float>(std::sin(2.0 * kPi * freq * (static_cast<double>(inBeat) / sr)) * env * mGain);
                    const int32_t idx = static_cast<int32_t>(s - blockStart);
                    outMasterL[idx] += click;
                    outMasterR[idx] += click;
                }
            }
        } else {
            const double samplesPerBeat = (sr * 60.0) / std::max(20.0, tempo);
            const int64_t beatLen = std::max<int64_t>(1, static_cast<int64_t>(std::llround(samplesPerBeat)));
            const int64_t clickLen = std::min<int64_t>(beatLen / 4, clickLenDefault);
            for (int32_t i = 0; i < numFrames; ++i) {
                const int64_t s = blockStart + i;
                const int64_t beatIdx = s / beatLen;
                const int64_t inBeat = s % beatLen;
                if (inBeat < clickLen) {
                    const bool downbeat = (beatIdx % std::max<int32_t>(1, sigNum)) == 0;
                    const double freq = downbeat ? 1500.0 : 1000.0;
                    const double env = 1.0 - (static_cast<double>(inBeat) / static_cast<double>(clickLen));
                    const float click = static_cast<float>(std::sin(2.0 * kPi * freq * (static_cast<double>(inBeat) / sr)) * env * mGain);
                    outMasterL[i] += click;
                    outMasterR[i] += click;
                }
            }
        }
    }

    // The diagnostic tone must pass through this graph and physical driver, not a legacy Node mix.
    if (!isOffline && !masterCapture && (diagnosticTestToneEnabled_.load(std::memory_order_relaxed) || diagnosticTestToneEnv_ > 0.0001f)) {
        const double inc = (2.0 * kPi * 440.0) / std::max(8000.0, sr);
        for (int32_t i = 0; i < numFrames; ++i) {
            const bool enabled = diagnosticTestToneEnabled_.load(std::memory_order_relaxed);
            diagnosticTestToneEnv_ += enabled
                ? (1.0f - diagnosticTestToneEnv_) * 0.015f
                : -diagnosticTestToneEnv_ * 0.02f;
            const float s = static_cast<float>(std::sin(diagnosticTestTonePhase_) * 0.125 * diagnosticTestToneEnv_);
            outMasterL[i] += s;
            outMasterR[i] += s;
            diagnosticTestTonePhase_ += inc;
            if (diagnosticTestTonePhase_ > 2.0 * kPi) diagnosticTestTonePhase_ -= 2.0 * kPi;
        }
    }

    // 4. Master Gain + Mute + soft-knee safety ceiling
    const float mGain = masterMuted_.load(std::memory_order_relaxed) ? 0.0f : masterGain_.load(std::memory_order_relaxed);
    float mPkL = 0.0f;
    float mPkR = 0.0f;
    for (int32_t i = 0; i < numFrames; ++i) {
        float l = outMasterL[i] * mGain;
        float r = outMasterR[i] * mGain;
        if (!std::isfinite(l)) l = 0.0f;
        if (!std::isfinite(r)) r = 0.0f;
        if (std::fabs(l) > 0.98f) l = std::copysign(0.98f + 0.019f * std::tanh((std::fabs(l) - 0.98f) / 0.019f), l);
        if (std::fabs(r) > 0.98f) r = std::copysign(0.98f + 0.019f * std::tanh((std::fabs(r) - 0.98f) / 0.019f), r);
        outMasterL[i] = l;
        outMasterR[i] = r;
        if (std::fabs(l) > mPkL) mPkL = std::fabs(l);
        if (std::fabs(r) > mPkR) mPkR = std::fabs(r);
    }

    if(masterCapture && isPlaying && !masterCaptureDone_.load(std::memory_order_relaxed)){
        if(clockEpoch_.load(std::memory_order_relaxed)!=masterCaptureEpoch_ || (masterCaptureLastDevice_>=0 && devPos!=masterCaptureLastDevice_))masterCaptureFault_.store(true,std::memory_order_relaxed);
        masterCaptureLastDevice_=devPos+numFrames;
        const auto first=std::max(blockStart,masterCaptureStart_);
        const auto end=std::min(blockEnd,masterCaptureEnd_);
        if(end>first){
            const auto count=static_cast<size_t>(end-first);
            const auto pushed=masterCaptureRing_.push(outMasterL+(first-blockStart),outMasterR+(first-blockStart),count);
            masterCaptureFrames_.fetch_add(static_cast<int64_t>(pushed),std::memory_order_release);
            if(pushed!=count)masterCaptureFault_.store(true,std::memory_order_relaxed);
        }
        if(blockEnd>=masterCaptureEnd_){playing_.store(false,std::memory_order_release);masterCaptureDone_.store(true,std::memory_order_release);}
    }
    if (!isOffline) {
        masterPeakL_.store(mPkL, std::memory_order_relaxed);
        masterPeakR_.store(mPkR, std::memory_order_relaxed);

        // Hardware loopback impulse injection & detection on strictly monotonic deviceSamplePos!
        if (!masterCapture && lbArmed_.load(std::memory_order_relaxed)) {
            if (!lbPulseSent_.load(std::memory_order_relaxed)) {
                const int32_t pLen = std::min<int32_t>(4, numFrames);
                for (int32_t i = 0; i < pLen; ++i) outMasterL[i] = 0.85f;
                lbPulseSample_.store(devPos, std::memory_order_relaxed);
                lbPulseSent_.store(true, std::memory_order_relaxed);
            } else if (!lbCompleted_.load(std::memory_order_relaxed)) {
                const int32_t ch = lbInputCh_.load(std::memory_order_relaxed);
                const int64_t sentAt = lbPulseSample_.load(std::memory_order_relaxed);
                if (hwInputs && ch >= 0 && ch < numHwInputs && hwInputs[ch]) {
                    const float* inBuf = hwInputs[ch];
                    for (int32_t i = 0; i < numFrames; ++i) {
                        const float a = std::fabs(inBuf[i]);
                        if (a > 0.25f) {
                            const int64_t delta = (devPos + i) - sentAt;
                            if (delta >= 0) {
                                lbMeasuredSamples_.store(static_cast<int32_t>(delta), std::memory_order_release);
                                lbMeasuredPeak_.store(a, std::memory_order_release);
                                lbCompleted_.store(true, std::memory_order_release);
                                lbArmed_.store(false, std::memory_order_release);
                                break;
                            }
                        }
                    }
                }
                if (((devPos + numFrames) - sentAt) > static_cast<int64_t>(sr * 1.5)) {
                    lbMeasuredSamples_.store(-1, std::memory_order_release);
                    lbCompleted_.store(true, std::memory_order_release);
                    lbArmed_.store(false, std::memory_order_release);
                }
            }
        }
    }

    if (masterOutputStart) {
        profile->stageNs[static_cast<size_t>(CallbackStage::masterOutput)] =
            std::max<int64_t>(0, callbackCpuNs() - masterOutputStart);
    }
    if (captureVsti) {
        const CallbackStageTimer timer(profile, CallbackStage::capture);
        const int32_t offset = scheduledRecIntraOffset;
        const size_t pushed = vstiRecordRing_.push(vstiRecordL_.data() + offset, vstiRecordR_.data() + offset,
                                                  static_cast<size_t>(numFrames - offset));
        if (pushed > 0) {
            const int64_t firstSample = devPos + offset;
            int64_t expected = -1;
            recFirstDeviceSamplePos_.compare_exchange_strong(expected, firstSample, std::memory_order_acq_rel);
            recLastDeviceSamplePos_.store(firstSample + static_cast<int64_t>(pushed) - 1, std::memory_order_release);
        }
    }

    // 5. Advance separated clocks
    if (!isOffline) {
        deviceSamplePos_.fetch_add(numFrames, std::memory_order_release);
    }
    if (isPlaying || isOffline) {
        int64_t nextProj = blockEnd;
        if (!isOffline && !masterCapture && loopEnabled_.load(std::memory_order_relaxed)) {
            const int64_t lEnd = loopEndSample_.load(std::memory_order_relaxed);
            const int64_t lStart = loopStartSample_.load(std::memory_order_relaxed);
            if (lEnd > lStart && nextProj >= lEnd) {
                nextProj = lStart + ((nextProj - lEnd) % (lEnd - lStart));
            }
        }
        projectSamplePos_.store(nextProj, std::memory_order_release);
    }
}

void AudioGraphEngine::processAudioCallback(const float* const* hwInputs,
                                            int32_t numHwInputs,
                                            float* const* hwOutputs,
                                            int32_t numHwOutputs,
                                            int32_t numFrames) noexcept {
    CallbackProfile profile;
    if (profileCallbackCpu_) profile.start = callbackCpuNs();
    const auto t0 = std::chrono::steady_clock::now();
    const int32_t n = std::min<int32_t>(numFrames, maxBlockSize_.load(std::memory_order_relaxed));

    const auto zeroOutput = [=](int32_t firstFrame) {
        if (!hwOutputs || firstFrame >= numFrames) return;
        for (int32_t ch = 0; ch < numHwOutputs; ++ch) {
            if (hwOutputs[ch]) std::fill(hwOutputs[ch] + firstFrame, hwOutputs[ch] + numFrames, 0.0f);
        }
    };
    if (n <= 0) {
        zeroOutput(0);
        return;
    }

    bool editActive = structuralEditInProgress_.load(std::memory_order_acquire);
    if (!editActive) {
        // The paired seq_cst stores/loads prevent the callback and editor from both
        // observing the other as inactive while entering their critical sections.
        rtCallbackActive_.store(true, std::memory_order_seq_cst);
        editActive = structuralEditInProgress_.load(std::memory_order_seq_cst);
        if (editActive) rtCallbackActive_.store(false, std::memory_order_release);
    }
    if (editActive) {
        zeroOutput(0);
        deviceSamplePos_.fetch_add(numFrames, std::memory_order_release);
        callbacksSkipped_.fetch_add(1, std::memory_order_relaxed);
        return;
    }

    processBlockInternal(hwInputs, numHwInputs, masterBufL_.data(), masterBufR_.data(), n, false, profile.start ? &profile : nullptr);

    if (hwOutputs && numHwOutputs >= 1) {
        if (hwOutputs[0]) std::memcpy(hwOutputs[0], masterBufL_.data(), sizeof(float) * static_cast<size_t>(n));
        if (numHwOutputs >= 2 && hwOutputs[1]) {
            std::memcpy(hwOutputs[1], masterBufR_.data(), sizeof(float) * static_cast<size_t>(n));
        }
    }

    if (n < numFrames) {
        zeroOutput(n);
        const auto missing = numFrames - n;
        deviceSamplePos_.fetch_add(missing, std::memory_order_release);
        truncatedFrames_.fetch_add(missing, std::memory_order_relaxed);
    }

    const auto t1 = std::chrono::steady_clock::now();
    const double elapsedMs = std::chrono::duration<double, std::milli>(t1 - t0).count();
    lastBlockMs_.store(elapsedMs, std::memory_order_relaxed);
    const auto previousCount = callbacksProcessed_.load(std::memory_order_relaxed);
    blockTimingsMs_[previousCount & (kTimingRingSize - 1)].store(elapsedMs, std::memory_order_relaxed);
    callbacksProcessed_.store(previousCount + 1, std::memory_order_release);

    const double sr = sampleRate_.load(std::memory_order_relaxed);
    const double periodMs = (static_cast<double>(n) / std::max(8000.0, sr)) * 1000.0;
    if (elapsedMs > periodMs) {
        xruns_.fetch_add(1, std::memory_order_relaxed);
        const auto cpuEnd = profile.start ? callbackCpuNs() : 0;
        if (cpuEnd >= profile.start && cpuEnd != 0) {
            const double cpuMs = (cpuEnd - profile.start) / 1e6;
            profileSequence_.fetch_add(1, std::memory_order_seq_cst);
            profiledXruns_.fetch_add(1, std::memory_order_relaxed);
            if (cpuMs > periodMs) cpuDeadlineMisses_.fetch_add(1, std::memory_order_relaxed);
            lastXrunWallMs_.store(elapsedMs, std::memory_order_relaxed);
            lastXrunCpuMs_.store(cpuMs, std::memory_order_relaxed);
            for (size_t i = 0; i < kCallbackStages; ++i)
                lastStageNs_[i].store(profile.stageNs[i], std::memory_order_relaxed);
            longestPluginNs_.store(profile.longestPluginNs, std::memory_order_relaxed);
            longestPluginTrack_.store(profile.longestPluginTrack, std::memory_order_relaxed);
            longestPluginSlot_.store(profile.longestPluginSlot, std::memory_order_relaxed);
            profileSequence_.fetch_add(1, std::memory_order_seq_cst);
        }

    }
    rtCallbackActive_.store(false, std::memory_order_release);
}

// ==================== OFFLINE WAV RENDER (100% MIX FIDELITY) ====================

bool AudioGraphEngine::beginMasterCapture(const std::string& outPath,double startSec,double endSec,std::vector<int32_t> expected,std::string& err){
    if(masterCaptureActive_.load()||recording_.load()||recordingScheduled_.load()||playing_.load()){
        err="Detén la reproducción/grabación antes de capturar el máster.";return false;
    }
    const auto sr=sampleRate_.load();
    if(!std::isfinite(startSec)||!std::isfinite(endSec)||startSec<0||endSec<=startSec||endSec>3600){
        err="Rango de captura inválido.";return false;
    }
    const auto frames=static_cast<int64_t>(std::llround((endSec-startSec)*sr));
    if(frames<=0||frames>static_cast<int64_t>(512*1024*1024/8)){err="Captura supera el límite PCM.";return false;}
    // Start writer before enabling the realtime producer.
    masterCaptureRing_.reset();
    TrackRecordingTarget target;
    target.trackId=-1;target.filePath=outPath;target.stereo=true;target.nonDestructive=true;target.ring=&masterCaptureRing_;
    if(!masterCaptureWriter_.start({target},static_cast<uint32_t>(sr))){err="No se pudo abrir el WAV maestro.";return false;}
    masterCaptureSavedPos_=projectSamplePos_.load();
    seekSamples(0);
    structuralEditInProgress_.store(true,std::memory_order_seq_cst);
    while(rtCallbackActive_.load(std::memory_order_seq_cst))std::this_thread::yield();
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        for(auto& t:tracks_){t->pdcDelay.reset();t->exportInstrumentPeak.store(0.0f);}
        masterCaptureExpected_=std::move(expected);
        transportAnchorSample_.store(deviceSamplePos_.load(std::memory_order_relaxed),std::memory_order_release);
        // Run from project zero so notes and controller state before a selected range are preserved.
        const auto latency=std::max<int32_t>(0,maxGraphLatencySamples_.load());
        masterCaptureStart_=static_cast<int64_t>(std::llround(startSec*sr))+latency;
        masterCaptureEnd_=masterCaptureStart_+frames;
        masterCaptureFrames_.store(0);masterCaptureDone_.store(false);masterCaptureFault_.store(false);
        masterCaptureLastDevice_=-1;masterCaptureEpoch_=clockEpoch_.load();
        masterCaptureActive_.store(true,std::memory_order_release);
        playing_.store(true,std::memory_order_release);
    }
    structuralEditInProgress_.store(false,std::memory_order_release);
    return true;
}

bool AudioGraphEngine::finishMasterCapture(bool cancel,std::string& err){
    if(!masterCaptureActive_.load(std::memory_order_acquire)){if(!cancel)err="No hay captura activa.";return cancel;}
    setTransportPlaying(false);
    // The active flag also gates inputs/click until the last producer finishes.
    structuralEditInProgress_.store(true,std::memory_order_seq_cst);
    while(rtCallbackActive_.load(std::memory_order_seq_cst))std::this_thread::yield();
    bool ok=masterCaptureDone_.load()&&!masterCaptureFault_.load()&&masterCaptureFrames_.load()==masterCaptureEnd_-masterCaptureStart_;
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        for(const auto id:masterCaptureExpected_){
            auto* t=findTrackLocked(id);
            if(!t||t->exportInstrumentPeak.load()<=1e-8f){ok=false;err="Instrumento sin señal en captura nativa, pista "+std::to_string(id);break;}
        }
        masterCaptureActive_.store(false,std::memory_order_release);
    }
    structuralEditInProgress_.store(false,std::memory_order_release);
    seekSamples(masterCaptureSavedPos_);
    const auto files=masterCaptureWriter_.stopAndFinalize();
    if(files.size()!=1||files[0].writeFailed||files[0].ringOverruns||files[0].framesWritten!=static_cast<uint64_t>(masterCaptureEnd_-masterCaptureStart_))ok=false;
    masterCaptureExpected_.clear();
    if(!ok&&err.empty())err="Captura maestra incompleta, discontinuidad de audio o fallo de escritura.";
    return cancel||ok;
}

bool AudioGraphEngine::renderOfflineWav(const std::string& outWavPath,
                                        double startSec,
                                        double endSec,
                                        bool pcm24,
                                        std::string& errOut) {
    if (endSec <= startSec) {
        errOut = "Rango de exportacion invalido (endSec <= startSec).";
        return false;
    }

    structuralEditInProgress_.store(true, std::memory_order_seq_cst);
    while (rtCallbackActive_.load(std::memory_order_seq_cst)) {
        std::this_thread::yield();
    }

    bool ok = false;
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        const double sr = sampleRate_.load(std::memory_order_acquire);
        const int32_t bs = maxBlockSize_.load(std::memory_order_acquire);
        const int64_t savedPos = projectSamplePos_.load(std::memory_order_acquire);
        const bool savedPlaying = playing_.load(std::memory_order_acquire);
        const bool savedLoop = loopEnabled_.load(std::memory_order_acquire);

        const int64_t startSample = std::max<int64_t>(0, static_cast<int64_t>(std::llround(startSec * sr)));
        const int64_t totalFrames = std::max<int64_t>(1, static_cast<int64_t>(std::llround((endSec - startSec) * sr)));

        std::error_code ec;
        auto parent = std::filesystem::path(outWavPath).parent_path();
        if (!parent.empty()) std::filesystem::create_directories(parent, ec);

        FILE* f = std::fopen(outWavPath.c_str(), "wb");
        if (!f) {
            errOut = "No se pudo abrir archivo WAV de salida: " + outWavPath;
        } else {
            WavHeaderSpec spec{static_cast<uint32_t>(sr), 2, !pcm24};
            ok = static_cast<uint64_t>(totalFrames) <= maxWavFrames(spec) && writeWavHeader(f, 0, spec);

            for (auto& t : tracks_) t->pdcDelay.reset();
            loopEnabled_.store(false, std::memory_order_release);
            projectSamplePos_.store(startSample, std::memory_order_release);

            std::vector<float> outL(static_cast<size_t>(bs), 0.0f);
            std::vector<float> outR(static_cast<size_t>(bs), 0.0f);
            std::vector<float> inter(static_cast<size_t>(bs) * 2, 0.0f);
            std::vector<uint8_t> pcm24Buf(static_cast<size_t>(bs) * 6, 0);

            int64_t remaining = totalFrames;
            while (ok && remaining > 0) {
                const int32_t chunk = static_cast<int32_t>(std::min<int64_t>(bs, remaining));
                processBlockInternal(nullptr, 0, outL.data(), outR.data(), chunk, true);
                if (!pcm24) {
                    for (int32_t i = 0; i < chunk; ++i) {
                        inter[static_cast<size_t>(i) * 2] = outL[static_cast<size_t>(i)];
                        inter[static_cast<size_t>(i) * 2 + 1] = outR[static_cast<size_t>(i)];
                    }
                    ok = std::fwrite(inter.data(), sizeof(float) * 2, static_cast<size_t>(chunk), f) == static_cast<size_t>(chunk);
                } else {
                    for (int32_t i = 0; i < chunk; ++i) {
                        auto write24 = [](uint8_t* dst, float s) {
                            float clamped = std::max(-1.0f, std::min(1.0f, s));
                            int32_t v = static_cast<int32_t>(std::lrint(clamped * 8388607.0f));
                            dst[0] = static_cast<uint8_t>(v & 0xFF);
                            dst[1] = static_cast<uint8_t>((v >> 8) & 0xFF);
                            dst[2] = static_cast<uint8_t>((v >> 16) & 0xFF);
                        };
                        write24(&pcm24Buf[static_cast<size_t>(i) * 6], outL[static_cast<size_t>(i)]);
                        write24(&pcm24Buf[static_cast<size_t>(i) * 6 + 3], outR[static_cast<size_t>(i)]);
                    }
                    ok = std::fwrite(pcm24Buf.data(), 6, static_cast<size_t>(chunk), f) == static_cast<size_t>(chunk);
                }
                remaining -= chunk;
            }

            if (ok) ok = writeWavHeader(f, static_cast<uint64_t>(totalFrames), spec);
            if (std::fclose(f) != 0) ok = false;
            if (!ok) errOut = "Error escribiendo WAV o se excedió el límite RIFF.";
        }

        projectSamplePos_.store(savedPos, std::memory_order_release);
        playing_.store(savedPlaying, std::memory_order_release);
        loopEnabled_.store(savedLoop, std::memory_order_release);
    }

    structuralEditInProgress_.store(false, std::memory_order_release);
    return ok;
}

void AudioGraphEngine::pollUiUpdatesOnUiThread() {
    std::lock_guard<std::mutex> lk(graphMtx_);
    for (auto& t : tracks_) {
        if (t->instrument) t->instrument->pollRtOutputParamsOnUiThread();
        for (auto& ins : t->inserts) {
            if (ins) ins->pollRtOutputParamsOnUiThread();
        }
    }
    for (auto& b : buses_) {
        for (auto& ins : b->inserts) {
            if (ins) ins->pollRtOutputParamsOnUiThread();
        }
    }
}

EngineTelemetrySnapshot AudioGraphEngine::getTelemetry() const {
    EngineTelemetrySnapshot snap;
    snap.deviceSamplePos = deviceSamplePos_.load(std::memory_order_acquire);
    snap.projectSamplePos = projectSamplePos_.load(std::memory_order_acquire);
    snap.absSamplePos = snap.projectSamplePos;
    snap.transportAnchorSample = transportAnchorSample_.load(std::memory_order_acquire);
    snap.clockEpoch = clockEpoch_.load(std::memory_order_acquire);
    snap.sampleRate = sampleRate_.load(std::memory_order_acquire);
    snap.blockSize = maxBlockSize_.load(std::memory_order_acquire);
    snap.inputLatencySamples = inputLatencySamples_.load(std::memory_order_acquire);
    snap.outputLatencySamples = outputLatencySamples_.load(std::memory_order_acquire);
    snap.maxGraphLatencySamples = maxGraphLatencySamples_.load(std::memory_order_acquire);
    snap.audibleSamplePos = std::max<int64_t>(0, snap.projectSamplePos - snap.outputLatencySamples - snap.maxGraphLatencySamples);
    snap.projectTimeSec = static_cast<double>(snap.projectSamplePos) / std::max(8000.0, snap.sampleRate);
    snap.tempo = tempo_.load(std::memory_order_acquire);
    snap.timeSigNum = timeSigNum_.load(std::memory_order_acquire);
    snap.timeSigDen = timeSigDen_.load(std::memory_order_acquire);
    snap.playing = playing_.load(std::memory_order_acquire);
    snap.recording = recording_.load(std::memory_order_acquire);
    snap.loopEnabled = loopEnabled_.load(std::memory_order_acquire);
    snap.loopStartSample = loopStartSample_.load(std::memory_order_acquire);
    snap.loopEndSample = loopEndSample_.load(std::memory_order_acquire);
    snap.recStartSamplePos = recStartSamplePos_.load(std::memory_order_acquire);
    snap.compensatedLatencySamples = compensatedLatencySamples_.load(std::memory_order_acquire);
    snap.masterPeakL = masterPeakL_.load(std::memory_order_relaxed);
    snap.masterPeakR = masterPeakR_.load(std::memory_order_relaxed);
    snap.callbacksProcessed = callbacksProcessed_.load(std::memory_order_acquire);
    snap.callbacksSkipped = callbacksSkipped_.load(std::memory_order_relaxed);
    snap.parallelBlocks = parallelBlocks_.load(std::memory_order_relaxed);
    snap.clipReloadsAvoided = clipReloadsAvoided_.load(std::memory_order_relaxed);
    snap.parallelTracksEnabled = parallelTracksEnabled_.load(std::memory_order_acquire);
    snap.truncatedFrames = truncatedFrames_.load(std::memory_order_relaxed);
    snap.xruns = xruns_.load(std::memory_order_relaxed);
    snap.profiledXruns = profiledXruns_.load(std::memory_order_relaxed);
    snap.cpuDeadlineMisses = cpuDeadlineMisses_.load(std::memory_order_relaxed);
    const auto sequence = profileSequence_.load(std::memory_order_seq_cst);
    if (sequence != 0 && sequence % 2 == 0) {
        CallbackProfile stages;
        const auto wallMs = lastXrunWallMs_.load(std::memory_order_relaxed);
        const auto cpuMs = lastXrunCpuMs_.load(std::memory_order_relaxed);
        for (size_t i = 0; i < kCallbackStages; ++i)
            stages.stageNs[i] = lastStageNs_[i].load(std::memory_order_relaxed);
        stages.longestPluginNs = longestPluginNs_.load(std::memory_order_relaxed);
        stages.longestPluginTrack = longestPluginTrack_.load(std::memory_order_relaxed);
        stages.longestPluginSlot = longestPluginSlot_.load(std::memory_order_relaxed);
        if (profileSequence_.load(std::memory_order_seq_cst) == sequence) {
            snap.lastXrunWallMs = wallMs;
            snap.lastXrunCpuMs = cpuMs;
            snap.lastXrunStages = stages;
        }
    }
    snap.lastBlockMs = lastBlockMs_.load(std::memory_order_relaxed);

    const size_t total = static_cast<size_t>(std::min<uint64_t>(snap.callbacksProcessed, kTimingRingSize));
    if (total > 0) {
        std::array<double, kTimingRingSize> values;
        for (size_t i = 0; i < total; ++i) values[i] = blockTimingsMs_[i].load(std::memory_order_relaxed);
        const size_t p99Idx = std::min(total - 1, static_cast<size_t>(std::floor(0.99 * static_cast<double>(total))));
        std::nth_element(values.begin(), values.begin() + p99Idx, values.begin() + total);
        snap.p99BlockMs = values[p99Idx];
    }

    snap.loopback.running = lbArmed_.load(std::memory_order_acquire);
    snap.loopback.completed = lbCompleted_.load(std::memory_order_acquire);
    snap.loopback.inputCh = lbInputCh_.load(std::memory_order_acquire);
    snap.loopback.measuredSamples = lbMeasuredSamples_.load(std::memory_order_acquire);
    snap.loopback.measuredPeak = lbMeasuredPeak_.load(std::memory_order_acquire);
    snap.loopback.measuredMs = snap.loopback.measuredSamples >= 0
        ? (static_cast<double>(snap.loopback.measuredSamples) * 1000.0) / std::max(8000.0, snap.sampleRate)
        : -1.0;

    uint64_t totalOverruns = 0;
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        snap.tracks.reserve(tracks_.size());
        for (const auto& t : tracks_) {
            totalOverruns += t->dryRing.overruns();
            Vst3ProcessDiagnostics diag{};
            if (t->instrument && t->instrument->isLoaded()) {
                diag = t->instrument->getDiagnostics();
            } else if (!t->inserts.empty()) {
                for (const auto& ins : t->inserts) {
                    if (ins && ins->isLoaded()) {
                        diag = ins->getDiagnostics();
                        break;
                    }
                }
            }
            int32_t loadedInserts = 0;
            for (const auto& ins : t->inserts) {
                if (ins && ins->isLoaded()) ++loadedInserts;
            }
            snap.tracks.push_back({
                t->trackId,
                t->outputBusId,
                t->preFxPeakL.load(std::memory_order_relaxed),
                t->preFxPeakR.load(std::memory_order_relaxed),
                t->postFxPeakL.load(std::memory_order_relaxed),
                t->postFxPeakR.load(std::memory_order_relaxed),
                t->prePeakL.load(std::memory_order_relaxed),
                t->prePeakR.load(std::memory_order_relaxed),
                t->peakL.load(std::memory_order_relaxed),
                t->peakR.load(std::memory_order_relaxed),
                t->rms.load(std::memory_order_relaxed),
                t->chainLatencySamples.load(std::memory_order_relaxed),
                t->pdcDelay.delaySamples(),
                static_cast<int32_t>(t->audioClips.size()),
                loadedInserts,
                t->clipSamplesRead.load(std::memory_order_relaxed),
                t->midiEventsDelivered.load(std::memory_order_relaxed),
                t->recArmed.load(std::memory_order_relaxed),
                t->monitorEnabled.load(std::memory_order_relaxed),
                t->muted.load(std::memory_order_relaxed),
                t->solo.load(std::memory_order_relaxed),
                t->invalidInputError.load(std::memory_order_relaxed),
                diag,
                t->frozenActive.load(std::memory_order_acquire)
            });
        }
        snap.buses.reserve(buses_.size());
        for (const auto& b : buses_) {
            snap.buses.push_back({
                b->busId,
                b->name,
                b->outputBusId,
                b->peakL.load(std::memory_order_relaxed),
                b->peakR.load(std::memory_order_relaxed),
                b->rms.load(std::memory_order_relaxed),
                b->chainLatencySamples.load(std::memory_order_relaxed),
                b->muted.load(std::memory_order_relaxed),
                b->solo.load(std::memory_order_relaxed),
            });
        }
    }
    snap.ringOverruns = totalOverruns;
    return snap;
}

} // namespace jmc::engine
