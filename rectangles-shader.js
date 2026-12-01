// Section 2 of "A Separate Reality (Anguilines)": the Rectangles shader (ported from the TouchDesigner network).
// Four audio-placed rectangles, XOR'd, with an RGB frame delay and a short trail, laid over the video with a
// DIFFERENCE blend. All of it runs in GLSL (three.js ShaderMaterials); the only value from outside is the audio level.
//
//   const fx = createRectFX(renderer, W, H);   // W x H output (render target)
//   fx.step(fxLevel(t), dt, t);                // one step at video time t (dt = time since the last step)
//   fx.texture                                 // the latest output, to blend over the video
//   fx.show(mix)                               // or draw it onto the renderer's own canvas (phone overlay)
//   fxMix(t)                                   // 0..1: how much it shows at video time t
import * as THREE from "three";

// The audio level (RMS) comes from a precomputed 60 Hz envelope of the soundtrack from 3:36 to 6:20 (the section
// plus its fade-out), so it works muted too.
// Passes (ping-ponged render targets): state 5x1 (lag/trigger/held values) -> mask (rects, 3-frame history) -> out.
export const FX = { from: 216, to: 360, fade: 0.5, fadeOut: 20, rmsScale: 0.5 }; // fades in over 0.5 s at 3:36, out from 6:00 to 6:20
const FX_RMS = Uint8Array.from(
  atob(
    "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",
  ),
  (c) => c.charCodeAt(0),
); // 60 values/s from FX.from, 0-255 = 0-0.5 RMS
const FX_VS = `out vec2 vUV; void main(){ vUV = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;
const FX_COMMON = `in vec2 vUV; out highp vec4 fragColor;
  uint pcg(uint v){ uint s = v * 747796405u + 2891336453u; uint w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u; return (w >> 22u) ^ w; }
  float u01(uint h){ return float(h) / 4294967295.0; }
  float rnd(uint a, uint b){ return u01(pcg(a ^ pcg(b * 7919u + 1u))) * 2.0 - 1.0; }
  float gnoise(float x, uint seed){
    float i = floor(x), f = x - i, u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
    return mix(rnd(uint(int(i) + 1000000), seed) * f, rnd(uint(int(i) + 1000001), seed) * (f - 1.0), u);
  }
  float smoothN(float t, float period, uint seed, float ex, float amp){   // like TD's "sparse" noise CHOP
    float n = clamp(gnoise(t / (period * 0.9), seed) * 1.94, -1.0, 1.0);
    return sign(n) * pow(abs(n), ex) * amp;
  }`;
// 1) lag (instant up, 0.7 s fall) -> x3 -0.25 -> on when > 0 -> on each off->on edge, new held random values
const FX_STATE =
  FX_COMMON +
  `
  uniform sampler2D uPrev; uniform float uLevel, uDt;
  void main(){
    int k = int(gl_FragCoord.x);
    vec4 st = texelFetch(uPrev, ivec2(4, 0), 0), prev = texelFetch(uPrev, ivec2(k, 0), 0);
    float lag = uLevel >= st.x ? uLevel : uLevel + (st.x - uLevel) * pow(0.1, uDt / 0.7);
    float trig = (lag * 3.0 - 0.25) > 0.0 ? 1.0 : 0.0;
    bool fire = (trig > 0.5 && st.y < 0.5) || st.w < 0.5;
    float count = mod(st.z + (fire ? 1.0 : 0.0), 1024.0);
    vec4 o = prev;
    uint c = uint(count);
    if (k == 4) o = vec4(lag, trig, count, 1.0);
    else if (fire) {   // (tx, ty, sx, sy); the four 0 slots are the live sparse noises (mask pass)
      if (k == 0)      o = vec4(rnd(c, 3u) * 0.5,  rnd(c, 4u),        0.0,         rnd(c, 2u) * 3.0);
      else if (k == 1) o = vec4(rnd(c, 7u),        rnd(c, 8u),        rnd(c, 5u),  0.0);
      else if (k == 2) o = vec4(0.0,               rnd(c, 12u) * 0.5, rnd(c, 9u),  rnd(c, 10u));
      else             o = vec4(rnd(c, 16u) * 0.5, 0.0,               rnd(c, 14u), rnd(c, 15u));
    }
    fragColor = o;
  }`;
// 2) the four rectangles, XOR'd (2x2 supersampled); r = now, g = 1 frame ago, b = 2 frames ago
const FX_MASK =
  FX_COMMON +
  `
  uniform sampler2D uPrev, uState; uniform float uTime; uniform vec2 uPx;
  vec4 R[4];
  float rectMask(vec2 uv, vec4 r){
    vec2 h = vec2(0.25 * abs(r.z), 0.25 * (480.0 / 270.0) * abs(r.w));
    vec2 d = abs(uv - (vec2(0.5) + r.xy));
    return (d.x <= h.x && d.y <= h.y) ? 1.0 : 0.0;
  }
  float xorMask(vec2 uv){
    float m = abs(rectMask(uv, R[0]) - rectMask(uv, R[1]));
    m = abs(m - rectMask(uv, R[2]));
    return abs(rectMask(uv, R[3]) - m);
  }
  void main(){
    for (int k = 0; k < 4; k++) R[k] = texelFetch(uState, ivec2(k, 0), 0);
    float t = uTime;   // the sparse noises run continuously: the steady drift
    R[0].z = smoothN(t, 10.0, 1u, 1.0, 1.0);
    R[1].w = smoothN(t, 10.0, 6u, 1.0, 1.0);
    float h = (smoothN(t, 3.0, 11u, 1.0, 1.0) + 0.5 * smoothN(2.0 * t + 17.3, 3.0, 12u, 1.0, 1.0)) / 1.3;
    R[2].x = sign(h) * pow(abs(h), 0.5) * 0.5;
    R[3].y = smoothN(t, 3.0, 17u, 0.5, 0.5);
    float m = 0.0;
    for (int i = 0; i < 2; i++) for (int j = 0; j < 2; j++) m += xorMask(vUV + (vec2(i, j) - 0.5) * 0.5 * uPx);
    vec4 prev = texture(uPrev, vUV);
    fragColor = vec4(m * 0.25, prev.r, prev.g, 1.0);
  }`;
// 3) RGB delay (R = 2 frames ago, G = 1, B = now) + 32.6% of the last output (trail)
const FX_OUT = `in vec2 vUV; out highp vec4 fragColor; uniform sampler2D uMask, uPrev;
  void main(){ vec4 s = texture(uMask, vUV), p = texture(uPrev, vUV); fragColor = vec4(mix(s.bgr, p.rgb, 0.326), 1.0); }`;
export function createRectFX(renderer, W, H) {
  const camO = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1),
    quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2)),
    scene = new THREE.Scene();
  quad.frustumCulled = false;
  scene.add(quad);
  const rt = (w, h, type, filter) =>
    new THREE.WebGLRenderTarget(w, h, {
      type,
      minFilter: filter,
      magFilter: filter,
      depthBuffer: false,
      generateMipmaps: false,
    });
  const pair = (...a) => [rt(...a), rt(...a)];
  const state = pair(5, 1, THREE.HalfFloatType, THREE.NearestFilter),
    mask = pair(W, H, THREE.UnsignedByteType, THREE.LinearFilter),
    out = pair(W, H, THREE.UnsignedByteType, THREE.LinearFilter);
  const mat = (fs, uniforms) =>
    new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: FX_VS,
      fragmentShader: fs,
      uniforms,
      depthTest: false,
      depthWrite: false,
    });
  const mState = mat(FX_STATE, { uPrev: { value: null }, uLevel: { value: 0 }, uDt: { value: 0 } }),
    mMask = mat(FX_MASK, {
      uPrev: { value: null },
      uState: { value: null },
      uTime: { value: 0 },
      uPx: { value: new THREE.Vector2(1 / W, 1 / H) },
    }),
    mOut = mat(FX_OUT, { uMask: { value: null }, uPrev: { value: null } });
  const showMat = mat(
    `in vec2 vUV; out highp vec4 fragColor; uniform sampler2D uTex; uniform float uMix; void main(){ fragColor = vec4(texture(uTex, vUV).rgb * uMix, 1.0); }`,
    { uTex: { value: null }, uMix: { value: 0 } },
  );
  const pass = (m, target) => {
    quad.material = m;
    renderer.setRenderTarget(target);
    renderer.render(scene, camO);
  };
  return {
    texture: out[0].texture, // the latest output (updated in step)
    step(level, dt, time) {
      const prevRT = renderer.getRenderTarget();
      mState.uniforms.uPrev.value = state[0].texture;
      mState.uniforms.uLevel.value = level;
      mState.uniforms.uDt.value = dt;
      pass(mState, state[1]);
      mMask.uniforms.uPrev.value = mask[0].texture;
      mMask.uniforms.uState.value = state[1].texture;
      mMask.uniforms.uTime.value = time;
      pass(mMask, mask[1]);
      mOut.uniforms.uMask.value = mask[1].texture;
      mOut.uniforms.uPrev.value = out[0].texture;
      pass(mOut, out[1]);
      renderer.setRenderTarget(prevRT);
      state.reverse();
      mask.reverse();
      out.reverse();
      this.texture = out[0].texture;
    },
    // draw the output to the renderer's own canvas, scaled by mix (phone overlay)
    show(mix) {
      showMat.uniforms.uTex.value = out[0].texture;
      showMat.uniforms.uMix.value = mix;
      pass(showMat, null);
    },
  };
}
// section 2 fade in/out, and the audio level at video time t
export const fxMix = (t) =>
  Math.min(1, Math.max(0, (t - FX.from) / FX.fade), Math.max(0, (FX.to + FX.fadeOut - t) / FX.fadeOut));
export const fxLevel = (t) =>
  (FX_RMS[Math.min(FX_RMS.length - 1, Math.max(0, Math.floor((t - FX.from) * 60)))] / 255) * FX.rmsScale;
