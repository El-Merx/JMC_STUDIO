#!/usr/bin/env python3
"""
JMC SMART ENGINE — Real local audio analysis, Audio-to-MIDI (mono/poly/drums) and spectral denoising.
Uses NumPy + SciPy + standard wave/struct (with optional soundfile & mido). Zero cloud dependencies.
"""
import argparse
import json
import math
import struct
import sys
import wave
import numpy as np

NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
# Krumhansl-Schmuckler key profiles
KRUM_MAJOR = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88], dtype=np.float64)
KRUM_MINOR = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17], dtype=np.float64)


def read_wav_mono(path: str):
    """Read PCM16/24/32 or Float32 WAV into (mono float64 [-1..1], sample_rate)."""
    try:
        import soundfile as sf
        data, sr = sf.read(path, dtype="float64", always_2d=True)
        return np.mean(data, axis=1), int(sr)
    except Exception:
        pass
    with open(path, "rb") as f:
        raw = f.read()
    if raw[:4] != b"RIFF" or raw[8:12] != b"WAVE":
        raise ValueError("Archivo WAV inválido.")
    pos = 12
    fmt_code = 1
    channels = 1
    sr = 48000
    bits = 16
    pcm = b""
    while pos + 8 <= len(raw):
        cid = raw[pos:pos + 4]
        csz = struct.unpack_from("<I", raw, pos + 4)[0]
        body = raw[pos + 8:pos + 8 + csz]
        if cid == b"fmt ":
            fmt_code, channels, sr, _, _, bits = struct.unpack_from("<HHIIHH", body, 0)
        elif cid == b"data":
            pcm = body
            break
        pos += 8 + csz + (csz & 1)
    if not pcm:
        raise ValueError("WAV sin datos PCM.")
    if fmt_code == 3 and bits == 32:
        arr = np.frombuffer(pcm, dtype="<f4").astype(np.float64)
    elif bits == 16:
        arr = np.frombuffer(pcm, dtype="<i2").astype(np.float64) / 32768.0
    elif bits == 24:
        b = np.frombuffer(pcm, dtype=np.uint8).reshape(-1, 3)
        vals = (b[:, 0].astype(np.int32) | (b[:, 1].astype(np.int32) << 8) | (b[:, 2].astype(np.int32) << 16))
        vals = np.where(vals >= 0x800000, vals - 0x1000000, vals)
        arr = vals.astype(np.float64) / 8388608.0
    else:
        arr = np.frombuffer(pcm, dtype="<i4").astype(np.float64) / 2147483648.0
    if channels > 1:
        arr = arr[: (len(arr) // channels) * channels].reshape(-1, channels).mean(axis=1)
    return arr, int(sr)


def write_wav_mono(path: str, samples: np.ndarray, sr: int):
    clipped = np.clip(samples, -1.0, 1.0)
    pcm16 = (clipped * 32767.0).astype("<i2")
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(pcm16.tobytes())


def stft_mag(x: np.ndarray, sr: int, n_fft: int = 4096, hop: int = 1024):
    if len(x) < n_fft:
        x = np.pad(x, (0, n_fft - len(x)))
    win = np.hanning(n_fft)
    n_frames = 1 + (len(x) - n_fft) // hop
    frames = np.lib.stride_tricks.as_strided(
        x, shape=(n_frames, n_fft), strides=(x.strides[0] * hop, x.strides[0])
    )
    spec = np.fft.rfft(frames * win, axis=1)
    freqs = np.fft.rfftfreq(n_fft, 1.0 / sr)
    return np.abs(spec), spec, freqs


def compute_chroma(mag: np.ndarray, freqs: np.ndarray):
    chroma = np.zeros((mag.shape[0], 12), dtype=np.float64)
    valid = (freqs >= 55.0) & (freqs <= 4200.0)
    f_v = freqs[valid]
    m_v = mag[:, valid] ** 2
    midi_bins = np.round(69.0 + 12.0 * np.log2(f_v / 440.0)).astype(int) % 12
    for pc in range(12):
        mask = midi_bins == pc
        if np.any(mask):
            chroma[:, pc] = m_v[:, mask].sum(axis=1)
    norms = np.linalg.norm(chroma, axis=1, keepdims=True) + 1e-12
    return chroma / norms


def detect_key(chroma: np.ndarray):
    mean_c = chroma.mean(axis=0)
    best_score = -1e9
    best_key = "C"
    best_mode = "major"
    for root in range(12):
        maj = np.roll(KRUM_MAJOR, root)
        minp = np.roll(KRUM_MINOR, root)
        s_maj = float(np.corrcoef(mean_c, maj)[0, 1]) if np.std(mean_c) > 1e-9 else 0.0
        s_min = float(np.corrcoef(mean_c, minp)[0, 1]) if np.std(mean_c) > 1e-9 else 0.0
        if s_maj > best_score:
            best_score, best_key, best_mode = s_maj, NOTE_NAMES[root], "major"
        if s_min > best_score:
            best_score, best_key, best_mode = s_min, NOTE_NAMES[root], "minor"
    return {"tonic": best_key, "mode": best_mode, "label": f"{best_key} {best_mode}", "confidence": round(max(0.0, best_score), 4)}


def detect_chords(chroma: np.ndarray, sr: int, hop: int, window_sec: float = 1.0):
    frames_per_win = max(1, int(round(window_sec * sr / hop)))
    templates = []
    for r in range(12):
        v = np.zeros(12); v[[r, (r + 4) % 12, (r + 7) % 12]] = [1.0, 0.85, 0.9]
        templates.append((NOTE_NAMES[r], v / np.linalg.norm(v)))
        vm = np.zeros(12); vm[[r, (r + 3) % 12, (r + 7) % 12]] = [1.0, 0.85, 0.9]
        templates.append((f"{NOTE_NAMES[r]}m", vm / np.linalg.norm(vm)))
    chords = []
    for start in range(0, chroma.shape[0], frames_per_win):
        seg = chroma[start:start + frames_per_win].mean(axis=0)
        n = np.linalg.norm(seg)
        if n < 1e-6:
            continue
        seg /= n
        best_lbl, best_s = max(((lbl, float(np.dot(seg, tpl))) for lbl, tpl in templates), key=lambda kv: kv[1])
        t0 = round(start * hop / sr, 3)
        t1 = round(min(chroma.shape[0], start + frames_per_win) * hop / sr, 3)
        if chords and chords[-1]["chord"] == best_lbl:
            chords[-1]["endSec"] = t1
        else:
            chords.append({"startSec": t0, "endSec": t1, "chord": best_lbl, "confidence": round(best_s, 3)})
    return chords


def detect_structure(mag: np.ndarray, sr: int, hop: int):
    duration = mag.shape[0] * hop / sr
    if duration < 4.0:
        return [{"name": "Section A", "startSec": 0.0, "endSec": round(duration, 3)}]
    # Spectral flux novelty curve smoothed to detect structural boundaries
    flux = np.sqrt(np.mean(np.maximum(0.0, np.diff(mag, axis=0)) ** 2, axis=1))
    win = max(1, int(round(2.0 * sr / hop)))
    kernel = np.ones(win) / win
    smooth = np.convolve(flux, kernel, mode="same")
    thr = float(np.mean(smooth) + 1.2 * np.std(smooth))
    min_gap = max(1, int(round(4.0 * sr / hop)))
    cuts = [0]
    for i in range(min_gap, len(smooth) - min_gap):
        if smooth[i] > thr and smooth[i] >= smooth[i - 1] and smooth[i] >= smooth[i + 1]:
            if i - cuts[-1] >= min_gap:
                cuts.append(i)
    cuts.append(mag.shape[0])
    labels = ["Intro", "Verse", "Chorus", "Bridge", "Outro"]
    sections = []
    for idx in range(len(cuts) - 1):
        name = labels[idx] if idx < len(labels) else f"Section {idx + 1}"
        sections.append({
            "name": name,
            "startSec": round(cuts[idx] * hop / sr, 3),
            "endSec": round(cuts[idx + 1] * hop / sr, 3),
        })
    return sections


def write_smf_midi(path: str, notes: list, bpm: float = 120.0):
    """Write a valid Format 0 Standard MIDI File (pure Python fallback if mido absent)."""
    try:
        import mido
        mid = mido.MidiFile(ticks_per_beat=480)
        track = mido.MidiTrack()
        mid.tracks.append(track)
        tempo = mido.bpm2tempo(bpm)
        track.append(mido.MetaMessage("set_tempo", tempo=tempo, time=0))
        events = []
        for n in notes:
            t_on = max(0, int(round(n["startSec"] * (bpm / 60.0) * 480)))
            t_off = max(t_on + 1, int(round((n["startSec"] + n["durationSec"]) * (bpm / 60.0) * 480)))
            ch = int(n.get("channel", 0)) & 0x0F
            pitch = max(0, min(127, int(n["pitch"])))
            vel = max(1, min(127, int(n.get("velocity", 96))))
            events.append((t_on, 1, mido.Message("note_on", note=pitch, velocity=vel, channel=ch)))
            events.append((t_off, 0, mido.Message("note_off", note=pitch, velocity=0, channel=ch)))
        events.sort(key=lambda e: (e[0], e[1]))
        last_t = 0
        for t, _, msg in events:
            msg.time = max(0, t - last_t)
            track.append(msg)
            last_t = t
        mid.save(path)
        return
    except Exception:
        pass
    # Pure Python minimal SMF writer
    def vlq(val):
        out = [val & 0x7F]
        val >>= 7
        while val:
            out.append((val & 0x7F) | 0x80)
            val >>= 7
        return bytes(reversed(out))
    tpb = 480
    us_per_beat = int(round(60_000_000 / bpm))
    ev = []
    for n in notes:
        t_on = max(0, int(round(n["startSec"] * (bpm / 60.0) * tpb)))
        t_off = max(t_on + 1, int(round((n["startSec"] + n["durationSec"]) * (bpm / 60.0) * tpb)))
        ch = int(n.get("channel", 0)) & 0x0F
        pitch = max(0, min(127, int(n["pitch"])))
        vel = max(1, min(127, int(n.get("velocity", 96))))
        ev.append((t_on, 1, bytes([0x90 | ch, pitch, vel])))
        ev.append((t_off, 0, bytes([0x80 | ch, pitch, 0])))
    ev.sort(key=lambda x: (x[0], x[1]))
    trk = bytearray()
    trk += vlq(0) + b"\xFF\x51\x03" + us_per_beat.to_bytes(3, "big")
    last = 0
    for t, _, raw in ev:
        trk += vlq(max(0, t - last)) + raw
        last = t
    trk += vlq(0) + b"\xFF\x2F\x00"
    hdr = b"MThd" + struct.pack(">IHHH", 6, 0, 1, tpb)
    body = b"MTrk" + struct.pack(">I", len(trk)) + bytes(trk)
    with open(path, "wb") as f:
        f.write(hdr + body)


def audio_to_midi(x: np.ndarray, sr: int, mode: str = "mono"):
    notes = []
    if mode == "drums":
        n_fft, hop = 1024, 256
        mag, _, freqs = stft_mag(x, sr, n_fft, hop)
        bands = [
            (36, (freqs >= 40) & (freqs < 160)),     # Kick
            (38, (freqs >= 160) & (freqs < 2200)),   # Snare
            (42, (freqs >= 5000) & (freqs < 14000)), # Closed Hi-Hat
        ]
        min_gap = max(1, int(round(0.08 * sr / hop)))
        for pitch, mask in bands:
            e = mag[:, mask].mean(axis=1)
            flux = np.maximum(0.0, np.diff(e, prepend=e[0]))
            thr = float(np.mean(flux) + 2.2 * np.std(flux))
            if thr < 1e-4:
                continue
            last = -min_gap
            peak_max = float(np.max(flux)) + 1e-9
            for i in range(1, len(flux) - 1):
                if flux[i] > thr and flux[i] >= flux[i - 1] and flux[i] >= flux[i + 1] and (i - last) >= min_gap:
                    vel = int(np.clip(40 + 87 * (flux[i] / peak_max), 35, 127))
                    notes.append({
                        "pitch": pitch,
                        "startSec": round(i * hop / sr, 4),
                        "durationSec": 0.08,
                        "velocity": vel,
                        "channel": 9,
                    })
                    last = i
        notes.sort(key=lambda n: n["startSec"])
        return notes

    if mode == "poly":
        n_fft, hop = 4096, 1024
        mag, _, freqs = stft_mag(x, sr, n_fft, hop)
        valid = (freqs >= 65.0) & (freqs <= 2100.0)
        f_v = freqs[valid]
        m_v = mag[:, valid]
        active = {}
        frame_dur = hop / sr
        global_peak = float(np.max(m_v)) + 1e-9
        thr = global_peak * 0.14
        for fi in range(m_v.shape[0]):
            row = m_v[fi]
            found = set()
            # Top local spectral peaks
            for k in range(1, len(row) - 1):
                if row[k] > thr and row[k] >= row[k - 1] and row[k] >= row[k + 1]:
                    midi_n = int(round(69.0 + 12.0 * math.log2(f_v[k] / 440.0)))
                    if 36 <= midi_n <= 96:
                        found.add((midi_n, float(row[k])))
            pitches_now = {}
            for p, amp in found:
                if p not in pitches_now or amp > pitches_now[p]:
                    pitches_now[p] = amp
            for p, amp in pitches_now.items():
                if p not in active:
                    active[p] = [fi, amp]
                else:
                    active[p][1] = max(active[p][1], amp)
            for p in list(active.keys()):
                if p not in pitches_now:
                    s_fi, pk = active.pop(p)
                    dur = (fi - s_fi) * frame_dur
                    if dur >= 0.06:
                        notes.append({
                            "pitch": p,
                            "startSec": round(s_fi * frame_dur, 4),
                            "durationSec": round(dur, 4),
                            "velocity": int(np.clip(35 + 92 * (pk / global_peak), 30, 127)),
                            "channel": 0,
                        })
        for p, (s_fi, pk) in active.items():
            dur = (m_v.shape[0] - s_fi) * frame_dur
            if dur >= 0.06:
                notes.append({
                    "pitch": p,
                    "startSec": round(s_fi * frame_dur, 4),
                    "durationSec": round(dur, 4),
                    "velocity": int(np.clip(35 + 92 * (pk / global_peak), 30, 127)),
                    "channel": 0,
                })
        notes.sort(key=lambda n: (n["startSec"], n["pitch"]))
        return notes

    # Monophonic mode: autocorrelation pitch tracking (f0)
    win_len = 2048
    hop = 512
    min_lag = max(2, int(sr / 1400))
    max_lag = min(win_len // 2, int(sr / 65))
    frame_dur = hop / sr
    cur_pitch = None
    cur_start = 0
    cur_peak = 0.0
    for fi, pos in enumerate(range(0, max(1, len(x) - win_len), hop)):
        seg = x[pos:pos + win_len]
        rms = float(np.sqrt(np.mean(seg ** 2)))
        pitch = None
        if rms > 0.015:
            seg_z = seg - np.mean(seg)
            ac = np.correlate(seg_z, seg_z, mode="full")[win_len - 1:]
            if ac[0] > 1e-9:
                sub = ac[min_lag:max_lag]
                if len(sub) > 0:
                    best_i = int(np.argmax(sub))
                    if sub[best_i] / ac[0] > 0.45:
                        lag = min_lag + best_i
                        hz = sr / lag
                        pitch = int(round(69.0 + 12.0 * math.log2(hz / 440.0)))
        if pitch != cur_pitch:
            if cur_pitch is not None:
                dur = (fi - cur_start) * frame_dur
                if dur >= 0.05:
                    notes.append({
                        "pitch": cur_pitch,
                        "startSec": round(cur_start * frame_dur, 4),
                        "durationSec": round(dur, 4),
                        "velocity": int(np.clip(30 + cur_peak * 160, 30, 127)),
                        "channel": 0,
                    })
            cur_pitch = pitch
            cur_start = fi
            cur_peak = rms
        elif cur_pitch is not None:
            cur_peak = max(cur_peak, rms)
    if cur_pitch is not None:
        dur = ((len(x) - win_len) // hop - cur_start) * frame_dur
        if dur >= 0.05:
            notes.append({
                "pitch": cur_pitch,
                "startSec": round(cur_start * frame_dur, 4),
                "durationSec": round(dur, 4),
                "velocity": int(np.clip(30 + cur_peak * 160, 30, 127)),
                "channel": 0,
            })
    return notes


def spectral_denoise(x: np.ndarray, sr: int, strength: float = 0.85):
    """Real Wiener-style spectral noise reduction using overlap-add STFT/ISTFT."""
    n_fft = 2048
    hop = 512
    win = np.hanning(n_fft)
    pad_len = n_fft + len(x)
    x_pad = np.pad(x, (n_fft // 2, n_fft // 2))
    n_frames = 1 + (len(x_pad) - n_fft) // hop
    out = np.zeros(len(x_pad), dtype=np.float64)
    norm = np.zeros(len(x_pad), dtype=np.float64)

    # First pass: estimate noise floor from the quietest 25% frames by total energy
    mags = []
    specs = []
    for i in range(n_frames):
        seg = x_pad[i * hop:i * hop + n_fft] * win
        s = np.fft.rfft(seg)
        specs.append(s)
        mags.append(np.abs(s))
    mags_arr = np.array(mags)
    frame_energy = np.sum(mags_arr ** 2, axis=1)
    k_quiet = max(2, int(round(n_frames * 0.25)))
    quiet_idx = np.argsort(frame_energy)[:k_quiet]
    noise_psd = np.mean(mags_arr[quiet_idx] ** 2, axis=0) + 1e-12
    alpha = max(0.0, min(1.0, strength))
    floor_gain = 1.0 - 0.94 * alpha

    for i, s in enumerate(specs):
        psd = (np.abs(s) ** 2) + 1e-12
        wiener = np.maximum(floor_gain, 1.0 - (alpha * 2.2 * noise_psd) / psd)
        clean_seg = np.fft.irfft(s * wiener, n=n_fft) * win
        start = i * hop
        out[start:start + n_fft] += clean_seg
        norm[start:start + n_fft] += win ** 2

    valid = norm > 1e-8
    out[valid] /= norm[valid]
    return out[n_fft // 2:n_fft // 2 + len(x)]


def main():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)

    p_an = sub.add_parser("analyze")
    p_an.add_argument("--in", dest="inp", required=True)

    p_m = sub.add_parser("audio-to-midi")
    p_m.add_argument("--in", dest="inp", required=True)
    p_m.add_argument("--mode", choices=["mono", "poly", "drums"], default="mono")
    p_m.add_argument("--bpm", type=float, default=120.0)
    p_m.add_argument("--out-midi", dest="out_midi", default=None)

    p_d = sub.add_parser("denoise")
    p_d.add_argument("--in", dest="inp", required=True)
    p_d.add_argument("--out", dest="out", required=True)
    p_d.add_argument("--strength", type=float, default=0.85)

    args = p.parse_args()
    x, sr = read_wav_mono(args.inp)

    if args.cmd == "analyze":
        mag, _, freqs = stft_mag(x, sr, 4096, 1024)
        chroma = compute_chroma(mag, freqs)
        res = {
            "ok": True,
            "sampleRate": sr,
            "durationSec": round(len(x) / sr, 3),
            "key": detect_key(chroma),
            "chords": detect_chords(chroma, sr, 1024),
            "structure": detect_structure(mag, sr, 1024),
        }
        print(json.dumps(res))
    elif args.cmd == "audio-to-midi":
        notes = audio_to_midi(x, sr, args.mode)
        if args.out_midi:
            write_smf_midi(args.out_midi, notes, args.bpm)
        print(json.dumps({"ok": True, "mode": args.mode, "noteCount": len(notes), "notes": notes, "midiFile": args.out_midi}))
    elif args.cmd == "denoise":
        clean = spectral_denoise(x, sr, args.strength)
        write_wav_mono(args.out, clean, sr)
        in_rms = float(np.sqrt(np.mean(x ** 2)))
        out_rms = float(np.sqrt(np.mean(clean ** 2)))
        print(json.dumps({"ok": True, "sampleRate": sr, "inputRms": round(in_rms, 6), "outputRms": round(out_rms, 6), "out": args.out}))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
        sys.exit(1)
