// Runs on the audio rendering thread: takes stereo input chunks and sends 20 ms stereo
// chunks at 48 kHz to the page, so encoding keeps working even while the tab is in the
// background. It resamples if the device's AudioContext does not run at 48 kHz (some
// phones create a context at 44.1 kHz when the hardware rate does not match).
class PcmTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.on = false;
    this.outFrames = 0;
    this.outL = new Float32Array(960);
    this.outR = new Float32Array(960);
    this.inL = new Float32Array(4096);
    this.inR = new Float32Array(4096);
    this.len = 0;
    this.pos = 0;
    this.step = sampleRate / 48000;
    this.port.onmessage = (event) => {
      const data = event.data;
      if (data && data.on !== undefined) {
        this.on = !!data.on;
        this.len = 0;
        this.pos = 0;
        this.outFrames = 0;
      }
    };
  }

  process(inputs) {
    if (!this.on) return true;
    const input = inputs[0];
    if (!input || !input[0] || !input[0].length) return true;
    const l = input[0];
    const r = input[1] || input[0];
    const n = l.length;

    if (this.len + n > this.inL.length) {
      const start = Math.floor(this.pos);
      const keep = this.len - start;
      if (keep + n <= this.inL.length) {
        this.inL.copyWithin(0, start, this.len);
        this.inR.copyWithin(0, start, this.len);
        this.len = keep;
        this.pos -= start;
      } else {
        const cap = Math.max(this.inL.length * 2, keep + n + 256);
        const nl = new Float32Array(cap);
        const nr = new Float32Array(cap);
        nl.set(this.inL.subarray(start, this.len), 0);
        nr.set(this.inR.subarray(start, this.len), 0);
        this.inL = nl;
        this.inR = nr;
        this.len = keep;
        this.pos -= start;
      }
    }
    this.inL.set(l, this.len);
    this.inR.set(r, this.len);
    this.len += n;

    const step = this.step;
    while (this.outFrames < 960 && this.pos + step < this.len) {
      const i0 = Math.floor(this.pos);
      const frac = this.pos - i0;
      const i1 = i0 + 1 < this.len ? i0 + 1 : i0;
      this.outL[this.outFrames] = this.inL[i0] + (this.inL[i1] - this.inL[i0]) * frac;
      this.outR[this.outFrames] = this.inR[i0] + (this.inR[i1] - this.inR[i0]) * frac;
      this.outFrames++;
      this.pos += step;
    }
    if (this.outFrames === 960) {
      const data = new Float32Array(1920);
      data.set(this.outL, 0);
      data.set(this.outR, 960);
      this.port.postMessage({ data: data.buffer, frames: 960 }, [data.buffer]);
      this.outFrames = 0;
    }
    const drop = Math.floor(this.pos) - 1;
    if (drop > 0) {
      this.inL.copyWithin(0, drop, this.len);
      this.inR.copyWithin(0, drop, this.len);
      this.len -= drop;
      this.pos -= drop;
    }
    return true;
  }
}

registerProcessor('pcm-tap', PcmTap);
