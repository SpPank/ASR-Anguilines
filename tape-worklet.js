// The sound of tape-player.js: reads 16-bit PCM at a variable speed, like tape or a record. Pitch follows speed
// exactly, down to a dead stop, with no pitch correction anywhere. The PCM arrives in chunks while it plays.
class TapeProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.chunks = new Map(); // chunk index -> Int16Array (interleaved stereo)
    this.total = 0; // samples in the whole track
    this.size = 1; // samples per chunk
    this.ratio = 1;
    this.pos = 0;
    this.rate = 0;
    this.target = 0;
    this.hold = false; // the picture isn't loaded yet: wait for it
    this.gen = 0; // which seek the position belongs to
    this.glide = 1 - Math.exp(-1 / (0.015 * sampleRate)); // smooths the steps between speed updates
    this.dcX = [0, 0];
    this.dcY = [0, 0];
    this.blocks = 0;
    this.port.onmessage = ({ data: m }) => {
      if (m.type === "init") {
        this.total = m.total;
        this.size = m.size;
        this.ratio = m.rate / sampleRate;
      } else if (m.type === "chunk") this.chunks.set(m.i, m.pcm);
      else if (m.type === "drop") this.chunks.delete(m.i);
      else if (m.type === "rate") this.target = m.rate;
      else if (m.type === "hold") this.hold = m.hold;
      else if (m.type === "seek") {
        this.pos = m.pos;
        this.gen = m.gen;
      }
    };
  }

  // one sample (i wraps around the loop), or null if its chunk isn't here yet
  sample(i, c) {
    i = ((i % this.total) + this.total) % this.total;
    const d = this.chunks.get(Math.floor(i / this.size));
    return d ? d[(i % this.size) * 2 + c] / 32768 : null;
  }

  process(_in, [out]) {
    const n = out[0].length;
    for (let s = 0; s < n; s++) {
      this.rate += (this.target - this.rate) * this.glide;
      if (Math.abs(this.target - this.rate) < 1e-5) this.rate = this.target;
      const i = Math.floor(this.pos),
        f = this.pos - i,
        ready = this.total > 0 && !this.hold && this.sample(i, 0) !== null && this.sample(i + 2, 0) !== null;
      for (let c = 0; c < out.length; c++) {
        let x = 0;
        if (ready) {
          // 4-point cubic (Catmull-Rom)
          const b = this.sample(i, c),
            a = this.sample(i - 1, c) ?? b,
            d = this.sample(i + 1, c),
            e = this.sample(i + 2, c);
          x = b + 0.5 * f * (d - a + f * (2 * a - 5 * b + 4 * d - e + f * (3 * (b - d) + e - a)));
        }
        // DC blocker: a stopped record is silent, not a frozen offset
        out[c][s] = x - this.dcX[c] + 0.9995 * this.dcY[c];
        this.dcX[c] = x;
        this.dcY[c] = out[c][s];
      }
      if (ready) {
        this.pos += this.rate * this.ratio;
        if (this.pos >= this.total) this.pos -= this.total;
        else if (this.pos < 0) this.pos += this.total;
      }
      this.moving = ready;
    }
    if (++this.blocks % 4 === 0)
      this.port.postMessage({
        pos: this.pos,
        rate: this.moving ? this.rate : 0,
        t: currentTime + n / sampleRate,
        gen: this.gen,
      });
    return true;
  }
}
registerProcessor("tape", TapeProcessor);
