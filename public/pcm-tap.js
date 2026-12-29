// Runs on the audio rendering thread: takes 20 ms stereo chunks from the stream bus and
// sends them to the page, so encoding keeps working even while the tab is in the background.
class PcmTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.on = false;
    this.frames = 0;
    this.left = null;
    this.right = null;
    this.port.onmessage = (event) => {
      const data = event.data;
      if (data && data.on !== undefined) {
        this.on = !!data.on;
        this.frames = 0;
        this.left = null;
        this.right = null;
      }
    };
  }

  process(inputs) {
    if (!this.on) return true;
    const input = inputs[0];
    if (!input || !input[0] || !input[0].length) return true;
    const l = input[0];
    const r = input[1] || input[0];
    let offset = 0;
    while (offset < l.length) {
      if (!this.left) {
        this.left = new Float32Array(960);
        this.right = new Float32Array(960);
      }
      const take = Math.min(960 - this.frames, l.length - offset);
      this.left.set(l.subarray(offset, offset + take), this.frames);
      this.right.set(r.subarray(offset, offset + take), this.frames);
      this.frames += take;
      offset += take;
      if (this.frames === 960) {
        const data = new Float32Array(1920);
        data.set(this.left, 0);
        data.set(this.right, 960);
        this.port.postMessage({ data: data.buffer, frames: 960 }, [data.buffer]);
        this.frames = 0;
        this.left = null;
        this.right = null;
      }
    }
    return true;
  }
}

registerProcessor('pcm-tap', PcmTap);
