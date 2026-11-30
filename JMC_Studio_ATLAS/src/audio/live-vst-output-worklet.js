/**
 * JMC SIGNAL LIVE — Lock-Free Stereo Float32 Ring-Buffer AudioWorklet Output Sink (REV-01 / RT-01).
 * Receives interleaved Float32 stereo PCM frames over MessagePort from `/ws/signal-live-audio`
 * and outputs continuously to the physical audio device even when transport is STOPPED.
 */
class LiveVstOutputProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.capacity = 16384; // ~341 ms max stereo ring capacity at 48 kHz
    this.mask = this.capacity - 1;
    this.ringL = new Float32Array(this.capacity);
    this.ringR = new Float32Array(this.capacity);
    this.writeIdx = 0;
    this.readIdx = 0;
    this.lastL = 0;
    this.lastR = 0;
    this.underruns = 0;
    this.framesOut = 0;

    this.port.onmessage = (ev) => {
      const data = ev.data;
      if (data instanceof ArrayBuffer) {
        const f32 = new Float32Array(data);
        const frames = f32.length >>> 1;
        for (let i = 0; i < frames; i++) {
          const nextW = (this.writeIdx + 1) & this.mask;
          if (nextW === this.readIdx) {
            // Ring full: advance read pointer to keep latency bounded
            this.readIdx = (this.readIdx + 1) & this.mask;
          }
          this.ringL[this.writeIdx] = f32[i * 2];
          this.ringR[this.writeIdx] = f32[i * 2 + 1];
          this.writeIdx = nextW;
        }
      } else if (data && data.type === 'clear') {
        this.readIdx = this.writeIdx;
        this.lastL = 0;
        this.lastR = 0;
      }
    };
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const outL = out[0];
    const outR = out[1] || out[0];
    const n = outL.length;
    let hadUnderrun = false;

    for (let i = 0; i < n; i++) {
      if (this.readIdx !== this.writeIdx) {
        const l = this.ringL[this.readIdx];
        const r = this.ringR[this.readIdx];
        this.readIdx = (this.readIdx + 1) & this.mask;
        this.lastL = l;
        this.lastR = r;
        outL[i] = l;
        outR[i] = r;
      } else {
        // Smooth decay to zero on underrun (no loud clicks)
        this.lastL *= 0.96;
        this.lastR *= 0.96;
        outL[i] = this.lastL;
        outR[i] = this.lastR;
        hadUnderrun = true;
      }
    }

    if (hadUnderrun) this.underruns++;
    this.framesOut += n;
    if ((this.framesOut & 0x3fff) === 0) {
      const buffered = (this.writeIdx - this.readIdx) & this.mask;
      this.port.postMessage({ type: 'stats', bufferedFrames: buffered, underruns: this.underruns, framesOut: this.framesOut });
    }
    return true;
  }
}

registerProcessor('jmc-live-vst-output', LiveVstOutputProcessor);
