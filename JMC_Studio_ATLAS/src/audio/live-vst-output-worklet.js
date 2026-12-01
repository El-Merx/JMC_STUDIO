/**
 * JMC SIGNAL LIVE — AudioWorklet Realtime Output Sink (ATLAS 3.5.1 · S03).
 * Receives framed Float32 stereo PCM (`JMCP` 24-byte header + interleaved Float32)
 * or raw interleaved Float32 over MessagePort from `/ws/signal-live-audio`.
 *
 * Key stability improvements (S03):
 *  - Configurable preroll watermark (default 512 frames ~10.6 ms @ 48 kHz) before starting playback,
 *    preventing immediate first-jitter underruns/crackles.
 *  - Sequence number validation (`seqGaps`) & corrupt packet rejection (`corruptPackets`).
 *  - Smooth 32-sample crossfade ramp on underrun recovery and overflow trim (eliminates digital clicks
 *    while STILL honestly counting every underrun and overrun — never hiding drops!).
 *  - Periodic consumer watermark & health telemetry posted back to main thread -> WebSocket (`consumer_stats`).
 */
const JMCP_MAGIC = 0x50434d4a; // "JMCP" LE
const FADE_SAMPLES = 32;

class LiveVstOutputProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.capFrames = 16384; // ~341 ms @ 48 kHz
    this.bufL = new Float32Array(this.capFrames);
    this.bufR = new Float32Array(this.capFrames);
    this.readIdx = 0;
    this.writeIdx = 0;
    this.available = 0;
    this.targetFrames = 512; // Default preroll watermark (immediately configured down to 64..256 by midiLiveService)
    this.muted = false;      // Muted automatically when native ASIO/WASAPI duplex renders master output
    this.primed = false;
    this.underruns = 0;
    this.overruns = 0;
    this.seqGaps = 0;
    this.corruptPackets = 0;
    this.lastSeq = 0;
    this.hasSeq = false;
    this.lastOutL = 0;
    this.lastOutR = 0;
    this.fadeInRemaining = 0;
    this.blocksSinceStats = 0;

    this.port.onmessage = (e) => {
      const data = e.data;
      if (data instanceof ArrayBuffer) {
        this.enqueueFramePacket(data);
        return;
      }
      if (data && data.type === 'configure') {
        if (Number.isFinite(data.targetFrames)) {
          this.targetFrames = Math.max(64, Math.min(4096, Math.round(data.targetFrames)));
        }
        return;
      }
      if (data && data.type === 'mute') {
        this.muted = Boolean(data.muted);
        return;
      }
      if (data && data.type === 'reset') {
        this.readIdx = 0;
        this.writeIdx = 0;
        this.available = 0;
        this.primed = false;
        this.hasSeq = false;
        this.lastSeq = 0;
        this.fadeInRemaining = FADE_SAMPLES;
        return;
      }
      if (data && data.type === 'stats') {
        this.postStats();
      }
    };
  }

  postStats() {
    this.port.postMessage({
      type: 'stats',
      available: this.available,
      bufferedFrames: this.available,
      targetFrames: this.targetFrames,
      primed: this.primed,
      underruns: this.underruns,
      overruns: this.overruns,
      seqGaps: this.seqGaps,
      corruptPackets: this.corruptPackets,
    });
  }

  enqueueFramePacket(ab) {
    if (!ab || ab.byteLength < 8) {
      this.corruptPackets++;
      return;
    }
    let samples;
    let frames;

    if (ab.byteLength >= 24) {
      const dv = new DataView(ab);
      const magic = dv.getUint32(0, true);
      if (magic === JMCP_MAGIC) {
        const seq = dv.getUint32(4, true);
        frames = dv.getUint32(8, true);
        if (frames === 0 || ab.byteLength !== 24 + frames * 8) {
          this.corruptPackets++;
          return;
        }
        if (this.hasSeq && seq !== ((this.lastSeq + 1) >>> 0)) {
          const diff = (seq - this.lastSeq - 1) >>> 0;
          this.seqGaps += diff > 0 && diff < 10000 ? diff : 1;
        }
        this.lastSeq = seq;
        this.hasSeq = true;
        samples = new Float32Array(ab, 24, frames * 2);
      }
    }

    if (!samples) {
      if ((ab.byteLength & 7) !== 0) {
        this.corruptPackets++;
        return;
      }
      samples = new Float32Array(ab);
      frames = samples.length >> 1;
    }

    const cap = this.capFrames;
    for (let i = 0; i < frames; i++) {
      this.bufL[this.writeIdx] = samples[i * 2];
      this.bufR[this.writeIdx] = samples[i * 2 + 1];
      this.writeIdx = (this.writeIdx + 1) % cap;
    }
    this.available += frames;

    // Trim overflow smoothly to targetFrames * 2 while honestly counting every overrun
    const maxAllowed = Math.max(this.targetFrames * 4, 2048);
    if (this.available > maxAllowed) {
      const drop = this.available - this.targetFrames * 2;
      this.readIdx = (this.readIdx + drop) % cap;
      this.available -= drop;
      this.overruns++;
      this.fadeInRemaining = FADE_SAMPLES;
    }

    if (!this.primed && this.available >= this.targetFrames) {
      this.primed = true;
      this.fadeInRemaining = FADE_SAMPLES;
    }
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const outL = out[0];
    const outR = out[1] || out[0];
    const n = outL.length;
    const cap = this.capFrames;

    // Wait for initial preroll watermark before starting output (prevents immediate startup underrun)
    if (!this.primed) {
      for (let i = 0; i < n; i++) {
        // Gentle decay to zero if we had previous signal
        this.lastOutL *= 0.9;
        this.lastOutR *= 0.9;
        outL[i] = this.lastOutL;
        outR[i] = this.lastOutR;
      }
    } else if (this.available >= n) {
      for (let i = 0; i < n; i++) {
        let sl = this.bufL[this.readIdx];
        let sr = this.bufR[this.readIdx];
        this.readIdx = (this.readIdx + 1) % cap;
        if (this.fadeInRemaining > 0) {
          const alpha = 1 - this.fadeInRemaining / FADE_SAMPLES;
          sl = this.lastOutL * (1 - alpha) + sl * alpha;
          sr = this.lastOutR * (1 - alpha) + sr * alpha;
          this.fadeInRemaining--;
        }
        outL[i] = this.muted ? 0 : sl;
        outR[i] = this.muted ? 0 : sr;
        this.lastOutL = this.muted ? 0 : sl;
        this.lastOutR = this.muted ? 0 : sr;
      }
      this.available -= n;
    } else {
      // Underrun: consume remaining samples, ramp smoothly down to 0, count underrun honestly, re-prime
      this.underruns++;
      let i = 0;
      for (; i < this.available; i++) {
        outL[i] = this.bufL[this.readIdx];
        outR[i] = this.bufR[this.readIdx];
        this.lastOutL = outL[i];
        this.lastOutR = outR[i];
        this.readIdx = (this.readIdx + 1) % cap;
      }
      this.available = 0;
      const rem = Math.max(1, Math.min(FADE_SAMPLES, n - i));
      for (let k = 0; i < n; i++, k++) {
        const gain = k < rem ? 1 - (k + 1) / rem : 0;
        outL[i] = this.lastOutL * gain;
        outR[i] = this.lastOutR * gain;
      }
      this.lastOutL = 0;
      this.lastOutR = 0;
      this.primed = false;
      this.fadeInRemaining = FADE_SAMPLES;
    }

    // Post periodic consumer watermark feedback (~every 16 render quanta ≈ 42 ms @ 48 kHz)
    this.blocksSinceStats++;
    if (this.blocksSinceStats >= 16) {
      this.blocksSinceStats = 0;
      this.postStats();
    }
    return true;
  }
}

registerProcessor('jmc-live-vst-output', LiveVstOutputProcessor);
