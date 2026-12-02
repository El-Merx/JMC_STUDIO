#include "audio_graph.h"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <filesystem>

namespace jmc::engine {

static constexpr double kPi = 3.14159265358979323846;

AudioGraphEngine::AudioGraphEngine(Vst3UiThread& uiThread) : uiThread_(uiThread) {
    configureAudioFormat(48000.0, 512);
}

AudioGraphEngine::~AudioGraphEngine() {
    stopRecording();
    structuralEditInProgress_.store(true, std::memory_order_release);
    while (rtCallbackActive_.load(std::memory_order_acquire)) {
        std::this_thread::yield();
    }
    std::lock_guard<std::mutex> lk(graphMtx_);
    tracks_.clear();
}

void AudioGraphEngine::configureAudioFormat(double sampleRate, int32_t maxBlockSize) {
    structuralEditInProgress_.store(true, std::memory_order_release);
    while (rtCallbackActive_.load(std::memory_order_acquire)) {
        std::this_thread::yield();
    }
    std::lock_guard<std::mutex> lk(graphMtx_);
    const double sr = sampleRate > 0.0 ? sampleRate : 48000.0;
    const int32_t bs = std::max<int32_t>(32, std::min<int32_t>(8192, maxBlockSize));
    sampleRate_.store(sr, std::memory_order_release);
    maxBlockSize_.store(bs, std::memory_order_release);
    masterBufL_.assign(static_cast<size_t>(bs), 0.0f);
    masterBufR_.assign(static_cast<size_t>(bs), 0.0f);
    for (auto& t : tracks_) {
        t->scratchLiveL.assign(static_cast<size_t>(bs), 0.0f);
        t->scratchLiveR.assign(static_cast<size_t>(bs), 0.0f);
        t->scratchChL.assign(static_cast<size_t>(bs), 0.0f);
        t->scratchChR.assign(static_cast<size_t>(bs), 0.0f);
    }
    structuralEditInProgress_.store(false, std::memory_order_release);
}

EngineTrack* AudioGraphEngine::findTrackLocked(int32_t trackId) {
    for (auto& t : tracks_) {
        if (t && t->trackId == trackId) return t.get();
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

void AudioGraphEngine::recomputePdcLocked() {
    int32_t maxLat = 0;
    for (auto& t : tracks_) {
        int32_t lat = 0;
        if (t->instrument && t->instrument->isLoaded()) {
            lat += std::max<int32_t>(0, t->instrument->latencySamples());
        }
        for (auto& ins : t->inserts) {
            if (ins && ins->isLoaded()) {
                lat += std::max<int32_t>(0, ins->latencySamples());
            }
        }
        t->chainLatencySamples.store(lat, std::memory_order_release);
        if (lat > maxLat) maxLat = lat;
    }
    for (auto& t : tracks_) {
        const int32_t lat = t->chainLatencySamples.load(std::memory_order_acquire);
        t->pdcDelay.setDelaySamples(std::max<int32_t>(0, maxLat - lat));
    }
    maxGraphLatencySamples_.store(maxLat, std::memory_order_release);
}

bool AudioGraphEngine::configureTrack(const TrackConfigPatch& patch) {
    // Fast path: if track already exists, update atomics/input without stalling RT
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        if (auto* existing = findTrackLocked(patch.trackId)) {
            existing->kind = patch.kind;
            existing->input = patch.input;
            existing->recArmed.store(patch.recArmed, std::memory_order_release);
            existing->monitorEnabled.store(patch.monitorEnabled, std::memory_order_release);
            existing->muted.store(patch.muted, std::memory_order_release);
            existing->solo.store(patch.solo, std::memory_order_release);
            existing->gain.store(std::max(0.0f, std::min(4.0f, patch.gain)), std::memory_order_release);
            existing->pan.store(std::max(-1.0f, std::min(1.0f, patch.pan)), std::memory_order_release);
            return true;
        }
    }

    // Structural insertion
    structuralEditInProgress_.store(true, std::memory_order_release);
    while (rtCallbackActive_.load(std::memory_order_acquire)) {
        std::this_thread::yield();
    }
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        auto t = std::make_unique<EngineTrack>();
        t->trackId = patch.trackId;
        t->kind = patch.kind;
        t->input = patch.input;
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
    structuralEditInProgress_.store(false, std::memory_order_release);
    return true;
}

bool AudioGraphEngine::removeTrack(int32_t trackId) {
    structuralEditInProgress_.store(true, std::memory_order_release);
    while (rtCallbackActive_.load(std::memory_order_acquire)) {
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

bool AudioGraphEngine::loadInstrument(int32_t trackId, const std::string& pluginPath, int classIndex, std::string& errOut) {
    auto inst = std::make_unique<Vst3UnifiedInstance>(uiThread_);
    const double sr = sampleRate_.load(std::memory_order_acquire);
    const int32_t bs = maxBlockSize_.load(std::memory_order_acquire);
    if (!inst->load(pluginPath, classIndex, sr, bs, false, errOut)) {
        return false;
    }

    structuralEditInProgress_.store(true, std::memory_order_release);
    while (rtCallbackActive_.load(std::memory_order_acquire)) {
        std::this_thread::yield();
    }
    bool ok = false;
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        if (auto* t = findTrackLocked(trackId)) {
            t->kind = TrackKind::Instrument;
            t->instrument = std::move(inst);
            recomputePdcLocked();
            ok = true;
        } else {
            errOut = "Track no encontrado.";
        }
    }
    structuralEditInProgress_.store(false, std::memory_order_release);
    return ok;
}

bool AudioGraphEngine::unloadInstrument(int32_t trackId) {
    structuralEditInProgress_.store(true, std::memory_order_release);
    while (rtCallbackActive_.load(std::memory_order_acquire)) {
        std::this_thread::yield();
    }
    bool ok = false;
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        if (auto* t = findTrackLocked(trackId)) {
            t->instrument.reset();
            recomputePdcLocked();
            ok = true;
        }
    }
    structuralEditInProgress_.store(false, std::memory_order_release);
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

    structuralEditInProgress_.store(true, std::memory_order_release);
    while (rtCallbackActive_.load(std::memory_order_acquire)) {
        std::this_thread::yield();
    }
    bool ok = false;
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        if (auto* t = findTrackLocked(trackId)) {
            if (static_cast<size_t>(slotIndex) >= t->inserts.size()) {
                t->inserts.resize(static_cast<size_t>(slotIndex) + 1);
            }
            t->inserts[static_cast<size_t>(slotIndex)] = std::move(inst);
            recomputePdcLocked();
            ok = true;
        } else {
            errOut = "Track no encontrado.";
        }
    }
    structuralEditInProgress_.store(false, std::memory_order_release);
    return ok;
}

bool AudioGraphEngine::unloadInsert(int32_t trackId, int slotIndex) {
    structuralEditInProgress_.store(true, std::memory_order_release);
    while (rtCallbackActive_.load(std::memory_order_acquire)) {
        std::this_thread::yield();
    }
    bool ok = false;
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        if (auto* t = findTrackLocked(trackId)) {
            if (slotIndex >= 0 && slotIndex < static_cast<int>(t->inserts.size())) {
                t->inserts[static_cast<size_t>(slotIndex)].reset();
                recomputePdcLocked();
                ok = true;
            }
        }
    }
    structuralEditInProgress_.store(false, std::memory_order_release);
    return ok;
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
    return t->liveMidiQueue.push(ev);
}

bool AudioGraphEngine::setTrackAudioClip(int32_t trackId, int64_t startSample, std::vector<float> L, std::vector<float> R) {
    structuralEditInProgress_.store(true, std::memory_order_release);
    while (rtCallbackActive_.load(std::memory_order_acquire)) {
        std::this_thread::yield();
    }
    bool ok = false;
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        if (auto* t = findTrackLocked(trackId)) {
            t->audioClips.clear();
            if (!L.empty()) {
                if (R.empty()) R = L;
                t->audioClips.push_back({startSample, std::move(L), std::move(R)});
            }
            ok = true;
        }
    }
    structuralEditInProgress_.store(false, std::memory_order_release);
    return ok;
}

bool AudioGraphEngine::setTrackMidiNotes(int32_t trackId, std::vector<MidiClipNote> notes) {
    structuralEditInProgress_.store(true, std::memory_order_release);
    while (rtCallbackActive_.load(std::memory_order_acquire)) {
        std::this_thread::yield();
    }
    bool ok = false;
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        if (auto* t = findTrackLocked(trackId)) {
            t->midiNotes = std::move(notes);
            ok = true;
        }
    }
    structuralEditInProgress_.store(false, std::memory_order_release);
    return ok;
}

void AudioGraphEngine::setTransportPlaying(bool playing) {
    playing_.store(playing, std::memory_order_release);
}

void AudioGraphEngine::setTransportTempo(double tempo, int32_t sigNum, int32_t sigDen) {
    tempo_.store(std::max(20.0, std::min(300.0, tempo)), std::memory_order_release);
    timeSigNum_.store(std::max<int32_t>(1, sigNum), std::memory_order_release);
    timeSigDen_.store(std::max<int32_t>(1, sigDen), std::memory_order_release);
}

void AudioGraphEngine::seekSamples(int64_t samplePos) {
    absSamplePos_.store(std::max<int64_t>(0, samplePos), std::memory_order_release);
}

void AudioGraphEngine::setMetronome(bool enabled, float gain) {
    metroEnabled_.store(enabled, std::memory_order_release);
    metroGain_.store(std::max(0.0f, std::min(2.0f, gain)), std::memory_order_release);
}

void AudioGraphEngine::setMaster(float gain, bool muted) {
    masterGain_.store(std::max(0.0f, std::min(4.0f, gain)), std::memory_order_release);
    masterMuted_.store(muted, std::memory_order_release);
}

void AudioGraphEngine::setCompensatedLatencySamples(int32_t samples) {
    compensatedLatencySamples_.store(std::max<int32_t>(0, samples), std::memory_order_release);
}

bool AudioGraphEngine::startRecordingAt(int64_t targetSamplePos, const std::string& outDir, std::string& errOut) {
    std::error_code ec;
    std::filesystem::create_directories(outDir, ec);

    std::vector<TrackRecordingTarget> targets;
    const int32_t trimSamples = compensatedLatencySamples_.load(std::memory_order_acquire);
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        for (auto& t : tracks_) {
            if (!t->recArmed.load(std::memory_order_acquire)) continue;
            t->dryRing.reset();
            TrackRecordingTarget tgt;
            tgt.trackId = t->trackId;
            tgt.filePath = (std::filesystem::path(outDir) / ("track-" + std::to_string(t->trackId) + "-dry.wav")).string();
            tgt.stereo = t->input.stereo;
            tgt.trimSamplesRemaining = trimSamples;
            tgt.ring = &t->dryRing;
            targets.push_back(std::move(tgt));
        }
    }
    if (targets.empty()) {
        errOut = "No hay pistas armadas (recArmed) para grabar.";
        return false;
    }

    const uint32_t sr = static_cast<uint32_t>(sampleRate_.load(std::memory_order_acquire));
    if (!diskWriter_.start(std::move(targets), sr)) {
        errOut = "No se pudieron abrir los archivos WAV de grabacion en " + outDir;
        return false;
    }

    recStartSamplePos_.store(std::max<int64_t>(0, targetSamplePos), std::memory_order_release);
    absSamplePos_.store(std::max<int64_t>(0, targetSamplePos), std::memory_order_release);
    recording_.store(true, std::memory_order_release);
    playing_.store(true, std::memory_order_release);
    return true;
}

std::vector<FinishedRecordingInfo> AudioGraphEngine::stopRecording() {
    recording_.store(false, std::memory_order_release);
    return diskWriter_.stopAndFinalize();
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
                                            bool isOffline) noexcept {
    const int64_t blockStart = absSamplePos_.load(std::memory_order_relaxed);
    const int64_t blockEnd = blockStart + numFrames;
    const double sr = sampleRate_.load(std::memory_order_relaxed);
    const double tempo = tempo_.load(std::memory_order_relaxed);
    const int32_t sigNum = timeSigNum_.load(std::memory_order_relaxed);
    const int32_t sigDen = timeSigDen_.load(std::memory_order_relaxed);
    const bool isPlaying = playing_.load(std::memory_order_relaxed) || isOffline;
    const bool isRec = !isOffline && recording_.load(std::memory_order_relaxed);
    const int64_t recStart = recStartSamplePos_.load(std::memory_order_relaxed);

    std::memset(outMasterL, 0, sizeof(float) * static_cast<size_t>(numFrames));
    std::memset(outMasterR, 0, sizeof(float) * static_cast<size_t>(numFrames));

    TransportBlockInfo tr{};
    tr.playing = isPlaying;
    tr.projectTimeSamples = blockStart;
    tr.sampleRate = sr;
    tr.tempo = tempo;
    tr.timeSigNum = sigNum;
    tr.timeSigDen = sigDen;

    bool anySolo = false;
    for (const auto& t : tracks_) {
        if (t->solo.load(std::memory_order_relaxed)) {
            anySolo = true;
            break;
        }
    }

    for (auto& t : tracks_) {
        float* liveL = t->scratchLiveL.data();
        float* liveR = t->scratchLiveR.data();
        float* chL = t->scratchChL.data();
        float* chR = t->scratchChR.data();
        std::memset(chL, 0, sizeof(float) * static_cast<size_t>(numFrames));
        std::memset(chR, 0, sizeof(float) * static_cast<size_t>(numFrames));

        const bool monOn = t->monitorEnabled.load(std::memory_order_relaxed);
        const bool armed = t->recArmed.load(std::memory_order_relaxed);

        if (t->kind == TrackKind::Audio) {
            // 1. STRICT PHYSICAL INPUT ISOLATION (UMC1820 / multichannel)
            if (!isOffline && t->input.enabled && hwInputs && numHwInputs > 0) {
                if (!t->input.stereo) {
                    // MONO MODE: copy EXCLUSIVELY hwInputs[chL] to L and R — zero bleed from any other channel!
                    if (t->input.chL >= 0 && t->input.chL < numHwInputs && hwInputs[t->input.chL]) {
                        const float* src = hwInputs[t->input.chL];
                        std::memcpy(liveL, src, sizeof(float) * static_cast<size_t>(numFrames));
                        std::memcpy(liveR, src, sizeof(float) * static_cast<size_t>(numFrames));
                    } else {
                        std::memset(liveL, 0, sizeof(float) * static_cast<size_t>(numFrames));
                        std::memset(liveR, 0, sizeof(float) * static_cast<size_t>(numFrames));
                    }
                } else {
                    if (t->input.chL >= 0 && t->input.chL < numHwInputs && hwInputs[t->input.chL]) {
                        std::memcpy(liveL, hwInputs[t->input.chL], sizeof(float) * static_cast<size_t>(numFrames));
                    } else {
                        std::memset(liveL, 0, sizeof(float) * static_cast<size_t>(numFrames));
                    }
                    if (t->input.chR >= 0 && t->input.chR < numHwInputs && hwInputs[t->input.chR]) {
                        std::memcpy(liveR, hwInputs[t->input.chR], sizeof(float) * static_cast<size_t>(numFrames));
                    } else {
                        std::memset(liveR, 0, sizeof(float) * static_cast<size_t>(numFrames));
                    }
                }

                // 2. DRY PRE-INSERT RECORDING TAP TO LOCK-FREE SPSC RING (exact sample alignment)
                if (isRec && armed && blockEnd > recStart) {
                    const int32_t offset = blockStart < recStart ? static_cast<int32_t>(recStart - blockStart) : 0;
                    const int32_t count = numFrames - offset;
                    if (count > 0) {
                        t->dryRing.push(liveL + offset, liveR + offset, static_cast<size_t>(count));
                    }
                }

                // 3. Live monitoring only when monitorEnabled == true
                if (monOn) {
                    std::memcpy(chL, liveL, sizeof(float) * static_cast<size_t>(numFrames));
                    std::memcpy(chR, liveR, sizeof(float) * static_cast<size_t>(numFrames));
                }
            }

            // 4. Recorded Audio Clip playback (NEVER silenced by monitorEnabled == false!)
            if (isPlaying && !t->audioClips.empty()) {
                for (const auto& clip : t->audioClips) {
                    const int64_t clipLen = static_cast<int64_t>(clip.left.size());
                    const int64_t clipEnd = clip.startSample + clipLen;
                    if (clipEnd <= blockStart || clip.startSample >= blockEnd) continue;
                    const int64_t overlapStart = std::max(blockStart, clip.startSample);
                    const int64_t overlapEnd = std::min(blockEnd, clipEnd);
                    for (int64_t s = overlapStart; s < overlapEnd; ++s) {
                        const size_t dstIdx = static_cast<size_t>(s - blockStart);
                        const size_t srcIdx = static_cast<size_t>(s - clip.startSample);
                        chL[dstIdx] += clip.left[srcIdx];
                        chR[dstIdx] += clip.right[srcIdx];
                    }
                }
            }
        } else {
            // INSTRUMENT / MIDI TRACK
            // 1. Live MIDI input (only gated by monitorEnabled == true)
            RtMidiEvent ev{};
            while (t->liveMidiQueue.pop(ev)) {
                if ((monOn || ev.kind == RtMidiEvent::Kind::NoteOff) && t->instrument && t->instrument->isLoaded()) {
                    t->instrument->enqueueMidiEvent(ev);
                }
            }

            // 2. Sample-exact MIDI clip sequencer (NEVER silenced by monitorEnabled == false!)
            if (isPlaying && t->instrument && t->instrument->isLoaded() && !t->midiNotes.empty()) {
                for (const auto& n : t->midiNotes) {
                    if (n.startSample >= blockStart && n.startSample < blockEnd) {
                        RtMidiEvent on{};
                        on.kind = RtMidiEvent::Kind::NoteOn;
                        on.sampleOffset = static_cast<int32_t>(n.startSample - blockStart);
                        on.channel = n.channel;
                        on.data1 = n.pitch;
                        on.value = n.velocity;
                        t->instrument->enqueueMidiEvent(on);
                    }
                    if (n.endSample >= blockStart && n.endSample < blockEnd) {
                        RtMidiEvent off{};
                        off.kind = RtMidiEvent::Kind::NoteOff;
                        off.sampleOffset = static_cast<int32_t>(n.endSample - blockStart);
                        off.channel = n.channel;
                        off.data1 = n.pitch;
                        off.value = 0.0f;
                        t->instrument->enqueueMidiEvent(off);
                    }
                }
            }

            // 3. Render VSTi instrument
            if (t->instrument && t->instrument->isLoaded()) {
                t->instrument->processBlock(nullptr, nullptr, chL, chR, numFrames, tr);
            }
        }

        // 5. Serial VST3 Insert FX chain
        for (auto& ins : t->inserts) {
            if (ins && ins->isLoaded()) {
                ins->processBlock(chL, chR, chL, chR, numFrames, tr);
            }
        }

        // 6. Gain / Pan / Mute / Solo (muted == true ALWAYS silences output!)
        const bool isMuted = t->muted.load(std::memory_order_relaxed);
        const bool isSolo = t->solo.load(std::memory_order_relaxed);
        const bool audible = anySolo ? (isSolo && !isMuted) : !isMuted;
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

        // 7. PDC Delay Line alignment (preallocated, zero alloc)
        t->pdcDelay.processInPlace(chL, chR, numFrames);

        if (!isOffline) {
            t->peakL.store(pkL, std::memory_order_relaxed);
            t->peakR.store(pkR, std::memory_order_relaxed);
            t->rms.store(static_cast<float>(std::sqrt(sumSq / std::max<int32_t>(1, numFrames))), std::memory_order_relaxed);
        }

        // 8. Sum into Master
        for (int32_t i = 0; i < numFrames; ++i) {
            outMasterL[i] += chL[i];
            outMasterR[i] += chR[i];
        }
    }

    // Built-in C++ Metronome driven strictly by absSamplePos
    if (!isOffline && isPlaying && metroEnabled_.load(std::memory_order_relaxed)) {
        const float mGain = metroGain_.load(std::memory_order_relaxed);
        const double samplesPerBeat = (sr * 60.0) / std::max(20.0, tempo);
        const int64_t beatLen = std::max<int64_t>(1, static_cast<int64_t>(std::llround(samplesPerBeat)));
        const int64_t clickLen = std::min<int64_t>(beatLen / 4, static_cast<int64_t>(sr * 0.015)); // 15 ms click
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

    // Master Gain + Mute + soft-knee safety ceiling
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

    if (!isOffline) {
        masterPeakL_.store(mPkL, std::memory_order_relaxed);
        masterPeakR_.store(mPkR, std::memory_order_relaxed);

        // Hardware loopback impulse injection & detection on absSamplePos
        if (lbArmed_.load(std::memory_order_relaxed)) {
            if (!lbPulseSent_.load(std::memory_order_relaxed)) {
                // Inject 4-sample 0.85 impulse at blockStart
                const int32_t pLen = std::min<int32_t>(4, numFrames);
                for (int32_t i = 0; i < pLen; ++i) outMasterL[i] = 0.85f;
                lbPulseSample_.store(blockStart, std::memory_order_relaxed);
                lbPulseSent_.store(true, std::memory_order_relaxed);
            } else if (!lbCompleted_.load(std::memory_order_relaxed)) {
                const int32_t ch = lbInputCh_.load(std::memory_order_relaxed);
                const int64_t sentAt = lbPulseSample_.load(std::memory_order_relaxed);
                if (hwInputs && ch >= 0 && ch < numHwInputs && hwInputs[ch]) {
                    const float* inBuf = hwInputs[ch];
                    for (int32_t i = 0; i < numFrames; ++i) {
                        const float a = std::fabs(inBuf[i]);
                        if (a > 0.25f) {
                            const int64_t delta = (blockStart + i) - sentAt;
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
                // Timeout after 1.5 seconds of samples
                if ((blockEnd - sentAt) > static_cast<int64_t>(sr * 1.5)) {
                    lbMeasuredSamples_.store(-1, std::memory_order_release);
                    lbCompleted_.store(true, std::memory_order_release);
                    lbArmed_.store(false, std::memory_order_release);
                }
            }
        }
    }

    if (isPlaying || isOffline) {
        absSamplePos_.store(blockEnd, std::memory_order_release);
    }
}

void AudioGraphEngine::processAudioCallback(const float* const* hwInputs,
                                            int32_t numHwInputs,
                                            float* const* hwOutputs,
                                            int32_t numHwOutputs,
                                            int32_t numFrames) noexcept {
    const auto t0 = std::chrono::steady_clock::now();
    const int32_t n = std::min<int32_t>(numFrames, maxBlockSize_.load(std::memory_order_relaxed));

    if (structuralEditInProgress_.load(std::memory_order_acquire) || n <= 0) {
        if (hwOutputs) {
            for (int32_t ch = 0; ch < numHwOutputs; ++ch) {
                if (hwOutputs[ch]) std::memset(hwOutputs[ch], 0, sizeof(float) * static_cast<size_t>(std::max<int32_t>(0, numFrames)));
            }
        }
        return;
    }

    rtCallbackActive_.store(true, std::memory_order_release);
    if (structuralEditInProgress_.load(std::memory_order_acquire)) {
        rtCallbackActive_.store(false, std::memory_order_release);
        return;
    }

    processBlockInternal(hwInputs, numHwInputs, masterBufL_.data(), masterBufR_.data(), n, false);

    if (hwOutputs && numHwOutputs >= 1) {
        if (hwOutputs[0]) std::memcpy(hwOutputs[0], masterBufL_.data(), sizeof(float) * static_cast<size_t>(n));
        if (numHwOutputs >= 2 && hwOutputs[1]) {
            std::memcpy(hwOutputs[1], masterBufR_.data(), sizeof(float) * static_cast<size_t>(n));
        }
    }

    rtCallbackActive_.store(false, std::memory_order_release);

    const auto t1 = std::chrono::steady_clock::now();
    const double elapsedMs = std::chrono::duration<double, std::milli>(t1 - t0).count();
    lastBlockMs_.store(elapsedMs, std::memory_order_relaxed);
    const size_t idx = blockTimingIdx_.fetch_add(1, std::memory_order_relaxed) & (kTimingRingSize - 1);
    blockTimingsMs_[idx] = elapsedMs;
    callbacksProcessed_.fetch_add(1, std::memory_order_relaxed);

    const double sr = sampleRate_.load(std::memory_order_relaxed);
    const double periodMs = (static_cast<double>(n) / std::max(8000.0, sr)) * 1000.0;
    if (elapsedMs > periodMs) {
        xruns_.fetch_add(1, std::memory_order_relaxed);
    }
}

// ==================== OFFLINE WAV RENDER (100% MIX FIDELITY) ====================

bool AudioGraphEngine::renderOfflineWav(const std::string& outWavPath,
                                        double startSec,
                                        double endSec,
                                        bool pcm24,
                                        std::string& errOut) {
    if (endSec <= startSec) {
        errOut = "Rango de exportacion invalido (endSec <= startSec).";
        return false;
    }

    structuralEditInProgress_.store(true, std::memory_order_release);
    while (rtCallbackActive_.load(std::memory_order_acquire)) {
        std::this_thread::yield();
    }

    bool ok = false;
    {
        std::lock_guard<std::mutex> lk(graphMtx_);
        const double sr = sampleRate_.load(std::memory_order_acquire);
        const int32_t bs = maxBlockSize_.load(std::memory_order_acquire);
        const int64_t savedPos = absSamplePos_.load(std::memory_order_acquire);
        const bool savedPlaying = playing_.load(std::memory_order_acquire);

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
            writeWavHeader(f, 0, spec);

            for (auto& t : tracks_) t->pdcDelay.reset();
            absSamplePos_.store(startSample, std::memory_order_release);

            std::vector<float> outL(static_cast<size_t>(bs), 0.0f);
            std::vector<float> outR(static_cast<size_t>(bs), 0.0f);
            std::vector<float> inter(static_cast<size_t>(bs) * 2, 0.0f);
            std::vector<uint8_t> pcm24Buf(static_cast<size_t>(bs) * 6, 0);

            int64_t remaining = totalFrames;
            while (remaining > 0) {
                const int32_t chunk = static_cast<int32_t>(std::min<int64_t>(bs, remaining));
                processBlockInternal(nullptr, 0, outL.data(), outR.data(), chunk, true);
                if (!pcm24) {
                    for (int32_t i = 0; i < chunk; ++i) {
                        inter[static_cast<size_t>(i) * 2] = outL[static_cast<size_t>(i)];
                        inter[static_cast<size_t>(i) * 2 + 1] = outR[static_cast<size_t>(i)];
                    }
                    std::fwrite(inter.data(), sizeof(float) * 2, static_cast<size_t>(chunk), f);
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
                    std::fwrite(pcm24Buf.data(), 6, static_cast<size_t>(chunk), f);
                }
                remaining -= chunk;
            }

            writeWavHeader(f, static_cast<uint64_t>(totalFrames), spec);
            std::fclose(f);
            ok = true;
        }

        absSamplePos_.store(savedPos, std::memory_order_release);
        playing_.store(savedPlaying, std::memory_order_release);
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
}

EngineTelemetrySnapshot AudioGraphEngine::getTelemetry() const {
    EngineTelemetrySnapshot snap;
    snap.absSamplePos = absSamplePos_.load(std::memory_order_acquire);
    snap.sampleRate = sampleRate_.load(std::memory_order_acquire);
    snap.blockSize = maxBlockSize_.load(std::memory_order_acquire);
    snap.projectTimeSec = static_cast<double>(snap.absSamplePos) / std::max(8000.0, snap.sampleRate);
    snap.tempo = tempo_.load(std::memory_order_acquire);
    snap.playing = playing_.load(std::memory_order_acquire);
    snap.recording = recording_.load(std::memory_order_acquire);
    snap.recStartSamplePos = recStartSamplePos_.load(std::memory_order_acquire);
    snap.compensatedLatencySamples = compensatedLatencySamples_.load(std::memory_order_acquire);
    snap.maxGraphLatencySamples = maxGraphLatencySamples_.load(std::memory_order_acquire);
    snap.masterPeakL = masterPeakL_.load(std::memory_order_relaxed);
    snap.masterPeakR = masterPeakR_.load(std::memory_order_relaxed);
    snap.callbacksProcessed = callbacksProcessed_.load(std::memory_order_relaxed);
    snap.xruns = xruns_.load(std::memory_order_relaxed);
    snap.lastBlockMs = lastBlockMs_.load(std::memory_order_relaxed);

    // Compute p99 block time from ring
    const size_t total = static_cast<size_t>(std::min<uint64_t>(callbacksProcessed_.load(std::memory_order_relaxed), kTimingRingSize));
    if (total > 0) {
        std::vector<double> sorted(blockTimingsMs_.begin(), blockTimingsMs_.begin() + static_cast<ptrdiff_t>(total));
        std::sort(sorted.begin(), sorted.end());
        const size_t p99Idx = std::min(sorted.size() - 1, static_cast<size_t>(std::floor(0.99 * static_cast<double>(sorted.size()))));
        snap.p99BlockMs = sorted[p99Idx];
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
            snap.tracks.push_back({
                t->trackId,
                t->peakL.load(std::memory_order_relaxed),
                t->peakR.load(std::memory_order_relaxed),
                t->rms.load(std::memory_order_relaxed),
                t->chainLatencySamples.load(std::memory_order_relaxed),
                t->pdcDelay.delaySamples(),
                t->recArmed.load(std::memory_order_relaxed),
                t->monitorEnabled.load(std::memory_order_relaxed),
                t->muted.load(std::memory_order_relaxed),
                t->solo.load(std::memory_order_relaxed),
            });
        }
    }
    snap.ringOverruns = totalOverruns;
    return snap;
}

} // namespace jmc::engine
