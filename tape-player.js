// Plays the encrypted "tape" media made by build_tape.py: like HAP in TouchDesigner, at any speed down to a dead stop.
//   Sound:   an AudioWorklet reads it at the playback speed, like a record (tape-worklet.js). It is the master clock.
//   Picture: short-GOP H.264 decoded frame by frame on the GPU (WebCodecs); the frame shown is always the one under
//            the sound's position.
// It looks like a <video> to the rest of the page: currentTime, duration, paused, play(), pause(), playbackRate, muted,
// volume, buffered, and the play / pause / volumechange events. New frames are handed to onframe(VideoFrame).
// While the browser holds the sound back (no click yet), a muted tape runs on the ordinary clock instead.

const wrap = (x, m) => ((x % m) + m) % m;
const hex = (s) => new Uint8Array(s.match(/../g).map((b) => parseInt(b, 16)));
const AHEAD = 12; // video chunks (about 1 s each) loaded ahead of the playhead

export const tapeSupported = () =>
  "VideoDecoder" in window && "AudioWorkletNode" in window && !!(window.crypto && crypto.subtle);

export class TapePlayer extends EventTarget {
  // base: the folder with index.json. Throws if the media or the browser isn't up to it (then use the HLS stream).
  static async open(base) {
    if (!tapeSupported()) throw new Error("WebCodecs or AudioWorklet missing");
    const url = new URL(base, location.href);
    const get = async (u) => {
      const r = await fetch(new URL(u, url));
      if (!r.ok) throw new Error(`${u}: ${r.status}`);
      return r;
    };
    const idx = await (await get("index.json")).json();
    const config = {
      codec: idx.codec,
      codedWidth: idx.width,
      codedHeight: idx.height,
      hardwareAcceleration: "prefer-hardware",
      optimizeForLatency: true,
    };
    if (!(await VideoDecoder.isConfigSupported(config)).supported) {
      config.hardwareAcceleration = "no-preference";
      if (!(await VideoDecoder.isConfigSupported(config)).supported) throw new Error(idx.codec + " not supported");
    }
    const key = await crypto.subtle.importKey("raw", await (await get(idx.key)).arrayBuffer(), "AES-CBC", false, [
      "decrypt",
    ]);
    const load = async ({ file, iv }) =>
      crypto.subtle.decrypt({ name: "AES-CBC", iv: hex(iv) }, key, await (await get(file)).arrayBuffer());
    const ac = new AudioContext({ latencyHint: "interactive" });
    await ac.audioWorklet.addModule(new URL("./tape-worklet.js", import.meta.url));
    return new TapePlayer(idx, load, config, ac);
  }

  constructor(idx, load, config, ac) {
    super();
    Object.assign(this, { idx, load, config, ac });
    this.fps = idx.fpsNum / idx.fpsDen;
    this.duration = idx.frames / this.fps;
    this.paused = true;
    this.onframe = null;
    this._cur = 0; // the position being heard / shown (s)
    this._rate = 1;
    this._muted = false;
    this._volume = 1;
    this._gen = 0;
    this._head = null; // the worklet's latest report
    this._onAudio = false; // the worklet is the clock (else the ordinary clock)
    this._hold = false;
    this._last = performance.now();

    this.node = new AudioWorkletNode(ac, "tape", { numberOfInputs: 0, outputChannelCount: [2] });
    this.gain = new GainNode(ac);
    this.node.connect(this.gain).connect(ac.destination);
    const a = idx.audio;
    this._send({ type: "init", total: a.samples, size: a.chunkSamples, rate: a.rate });
    this.node.port.onmessage = ({ data }) => {
      if (data.gen === this._gen) this._head = data;
    };

    this._offsets = idx.chunks.map((c) => c.sizes.reduce((o, s) => (o.push(o[o.length - 1] + s), o), [0]));
    this._chunks = new Map(); // video chunk -> Uint8Array, or null while loading
    this._sound = new Map(); // audio chunk -> "loading" | "sent"
    this._frames = new Map(); // frame -> VideoFrame
    this._gops = new Set(); // GOPs decoded or being decoded
    this._keep = new Set();
    this._shown = -1;
    this._makeDecoder();
    this._feed();
    setInterval(() => this._feed(), 250); // keeps loading while the tab is in the background
    const tick = () => {
      requestAnimationFrame(tick);
      this._tick();
    };
    requestAnimationFrame(tick);
  }

  // ---- the <video> look-alike ----
  get currentTime() {
    return this._cur;
  }
  set currentTime(t) {
    this._seek(Math.min(this.duration - 1 / this.fps, Math.max(0, t)));
    this._feed();
  }
  get playbackRate() {
    return this._rate;
  }
  set playbackRate(r) {
    this._rate = r;
    this._sendRate();
  }
  get muted() {
    return this._muted;
  }
  set muted(m) {
    if (m === this._muted) return;
    this._muted = m;
    if (!m) this.ac.resume();
    this._sendGain();
  }
  get volume() {
    return this._volume;
  }
  set volume(v) {
    if (v === this._volume) return;
    this._volume = v;
    this._sendGain();
  }
  get buffered() {
    // the loaded stretch around the playhead
    const { chunkFrames: cf, chunks } = this.idx,
      c = this._chunkAt(this._cur),
      has = (i) => i >= 0 && i < chunks.length && !!this._chunks.get(i);
    if (!has(c)) return { length: 0 };
    let a = c,
      b = c;
    while (has(a - 1)) a--;
    while (has(b + 1)) b++;
    return {
      length: 1,
      start: () => (a * cf) / this.fps,
      end: () => Math.min(this.duration, ((b + 1) * cf) / this.fps),
    };
  }
  // like a <video>: with sound, it's refused until the visitor has interacted; muted, it always starts
  async play() {
    const was = this.paused;
    this.paused = false;
    this._sendRate();
    if (was) this._emit("play");
    if (this.ac.state === "running") return;
    this.ac.resume();
    if (this._muted) return;
    for (let k = 0; k < 10 && this.ac.state !== "running"; k++) await new Promise((r) => setTimeout(r, 30));
    if (this.ac.state !== "running" && !this._muted) {
      this.pause();
      throw new DOMException("sound is blocked until the visitor interacts", "NotAllowedError");
    }
  }
  pause() {
    if (this.paused) return;
    this.paused = true;
    this._sendRate();
    this._emit("pause");
  }

  // ---- inside ----
  _emit(type) {
    this.dispatchEvent(new Event(type));
  }
  _send(m, transfer) {
    this.node.port.postMessage(m, transfer || []);
  }
  _sendRate() {
    this._send({ type: "rate", rate: this.paused ? 0 : this._rate });
  }
  _sendGain() {
    this.gain.gain.setTargetAtTime(this._muted ? 0 : this._volume, this.ac.currentTime, 0.01);
    this._emit("volumechange");
  }
  _seek(t) {
    this._cur = t;
    this._gen++;
    this._head = null;
    this._send({ type: "seek", pos: t * this.idx.audio.rate, gen: this._gen });
  }
  _chunkAt(t) {
    return Math.min(this.idx.chunks.length - 1, Math.floor((t * this.fps) / this.idx.chunkFrames));
  }

  // load what's coming up: video chunks in order of need (three at a time), and the sound
  _feed() {
    const { chunks, audio } = this.idx,
      NC = chunks.length,
      c = this._chunkAt(this._cur);
    const want = [];
    for (let k = 0; k <= AHEAD; k++) want.push(wrap(c + k, NC));
    for (const i of this._chunks.keys()) if (!want.includes(i) && i !== wrap(c - 1, NC)) this._chunks.delete(i);
    let loading = [...this._chunks.values()].filter((v) => v === null).length;
    for (const i of want) {
      if (loading >= 3) break;
      if (this._chunks.has(i)) continue;
      loading++;
      this._chunks.set(i, null);
      this.load(chunks[i]).then(
        (b) => {
          if (this._chunks.has(i)) this._chunks.set(i, new Uint8Array(b));
          this._feed();
        },
        () => setTimeout(() => this._chunks.get(i) === null && this._chunks.delete(i), 1000), // network trouble: try again
      );
    }
    const NA = audio.chunks.length,
      a = Math.floor((this._cur * audio.rate) / audio.chunkSamples),
      hear = [-1, 0, 1, 2, 3].map((k) => wrap(a + k, NA));
    for (const i of this._sound.keys())
      if (!hear.includes(i)) {
        this._sound.delete(i);
        this._send({ type: "drop", i });
      }
    for (const i of [1, 2, 3, 4, 0].map((k) => hear[k])) {
      if (this._sound.has(i)) continue;
      this._sound.set(i, "loading");
      this.load(audio.chunks[i]).then(
        (b) => {
          if (this._sound.get(i) !== "loading") return; // no longer wanted
          this._sound.set(i, "sent");
          this._send({ type: "chunk", i, pcm: new Int16Array(b) }, [b]);
        },
        () => setTimeout(() => this._sound.get(i) === "loading" && this._sound.delete(i), 1000),
      );
    }
  }

  _makeDecoder() {
    this.decoder = new VideoDecoder({
      output: (f) => {
        const i = f.timestamp;
        if (!this._keep.has(Math.floor(i / this.idx.gop)) || this._frames.has(i)) f.close();
        else this._frames.set(i, f);
      },
      error: (e) => {
        console.error(e);
        this._gops.clear();
        this._makeDecoder();
      },
    });
    this.decoder.configure(this.config);
  }
  _decodeGop(g) {
    const { gop, frames, chunkFrames: cf } = this.idx;
    if (this._gops.has(g)) return;
    const first = g * gop,
      c = Math.floor(first / cf),
      data = this._chunks.get(c);
    if (!data) return; // not loaded yet
    this._gops.add(g);
    const o = this._offsets[c];
    for (let i = first; i < Math.min(frames, first + gop); i++) {
      const k = i - c * cf;
      this.decoder.decode(
        new EncodedVideoChunk({
          type: i === first ? "key" : "delta",
          timestamp: i,
          data: data.subarray(o[k], o[k + 1]),
        }),
      );
    }
    this.decoder.flush().catch(() => {});
  }

  _tick() {
    const now = performance.now(),
      dt = Math.min(0.25, (now - this._last) / 1000),
      { ac, idx } = this;
    this._last = now;

    // where are we? the sound if it's running, else the ordinary clock
    const running = ac.state === "running";
    if (running !== this._onAudio) {
      this._onAudio = running;
      if (running) this._seek(this._cur); // hand over from the ordinary clock
    }
    if (running) {
      const h = this._head;
      if (h) {
        const lat = (ac.outputLatency || 0) + (ac.baseLatency || 0);
        const p = h.pos / idx.audio.rate + (ac.currentTime - h.t - lat) * h.rate;
        this._cur = wrap(p, this.duration);
      }
    } else if (!this.paused && !this._hold) this._cur = wrap(this._cur + dt * this._rate, this.duration);

    const fi = Math.min(idx.frames - 1, Math.floor(this._cur * this.fps)),
      g = Math.floor(fi / idx.gop),
      NG = Math.ceil(idx.frames / idx.gop);

    // the sound waits if the picture isn't loaded yet
    const hold = !this._chunks.get(this._chunkAt(this._cur));
    if (hold !== this._hold) {
      this._hold = hold;
      this._send({ type: "hold", hold });
      if (hold) this._feed();
    }

    const want = [g, g + 1, g + 2].map((x) => wrap(x, NG));
    this._keep = new Set([...want, wrap(g - 1, NG)]);
    if (this.decoder.decodeQueueSize < 48) want.forEach((x) => this._decodeGop(x));
    for (const [i, f] of this._frames)
      if (!this._keep.has(Math.floor(i / idx.gop))) {
        f.close();
        this._frames.delete(i);
      }
    for (const x of this._gops) if (!this._keep.has(x)) this._gops.delete(x);

    if (fi !== this._shown && this._frames.has(fi)) {
      this._shown = fi;
      if (this.onframe) this.onframe(this._frames.get(fi));
    }
  }
}
