// Section 4 of "A Separate Reality (Anguilines)": the wire shader, masked to the three paintings.
//
//   const wire = createWireFX(renderer, W, H, samples, velocitySize);
//   wire.render(t, vis)        // draw the lines at wire-clock time t; vis[k] = 1 if echo k shows
//   wire.texture               // the lines (render target), to add over the video; or null = drawn on the canvas
//   wire.renderVelocity()      // (with velocitySize) the lines' motion, for the fluid shader
import * as THREE from "three";

// A 4x4 sphere (10 points, 25 edges) warped by moving 3D noise, seen from a camera at its surface through a
// 100 deg lens; 17 echoes, each half a second further in the past, turn every edge into a fan of lines.
// It runs on its OWN clock (advancing while the video plays, at the video's speed), not on the playhead, so
// seeking within the section doesn't jump it. A switch is on while the playhead is between 7:58 and 8 s
// (16 echoes x 0.5 s) before the end of the video. Echo k is drawn if the switch was on k x 0.5 s ago on that
// clock: switching on brings the line networks in one per half second; switching off (reaching the end, or
// seeking out of the section) stops new networks and the trail dies off one echo per half second, so at the
// end of the 13 min loop it is gone exactly as the video loops. Added over the video (white lines), only
// inside the paintings (painting-mask.png, white = painting, same 1280x1600 frame as the video).
export const WIRE = { from: 478, echoes: 17, delay: 0.5, amp: 0.9, freq: 0.9 };
const WIRE_VS = `in float aPoint; in float aEcho;
  uniform vec3 uBase[10]; uniform float uTime, uAmp, uFreq, uVis[${WIRE.echoes}]; uniform vec2 uCam;
  out float vVis;
  // 3D simplex noise (Ashima Arts / Stefan Gustavson, MIT)
  vec3 mod289(vec3 x){ return x - floor(x * (1.0 / 289.0)) * 289.0; }
  vec4 mod289(vec4 x){ return x - floor(x * (1.0 / 289.0)) * 289.0; }
  vec4 permute(vec4 x){ return mod289(((x * 34.0) + 10.0) * x); }
  vec4 taylorInvSqrt(vec4 r){ return 1.79284291400159 - 0.85373472095314 * r; }
  float snoise(vec3 v){
    const vec2 C = vec2(1.0 / 6.0, 1.0 / 3.0); const vec4 D = vec4(0.0, 0.5, 1.0, 2.0);
    vec3 i = floor(v + dot(v, C.yyy)), x0 = v - i + dot(i, C.xxx);
    vec3 g = step(x0.yzx, x0.xyz), l = 1.0 - g, i1 = min(g.xyz, l.zxy), i2 = max(g.xyz, l.zxy);
    vec3 x1 = x0 - i1 + C.xxx, x2 = x0 - i2 + C.yyy, x3 = x0 - D.yyy;
    i = mod289(i);
    vec4 p = permute(permute(permute(i.z + vec4(0.0, i1.z, i2.z, 1.0)) + i.y + vec4(0.0, i1.y, i2.y, 1.0)) + i.x + vec4(0.0, i1.x, i2.x, 1.0));
    vec3 ns = 0.142857142857 * D.wyz - D.xzx;
    vec4 j = p - 49.0 * floor(p * ns.z * ns.z), x_ = floor(j * ns.z), y_ = floor(j - 7.0 * x_);
    vec4 x = x_ * ns.x + ns.yyyy, y = y_ * ns.x + ns.yyyy, h = 1.0 - abs(x) - abs(y);
    vec4 b0 = vec4(x.xy, y.xy), b1 = vec4(x.zw, y.zw), s0 = floor(b0) * 2.0 + 1.0, s1 = floor(b1) * 2.0 + 1.0, sh = -step(h, vec4(0.0));
    vec4 a0 = b0.xzyw + s0.xzyw * sh.xxyy, a1 = b1.xzyw + s1.xzyw * sh.zzww;
    vec3 p0 = vec3(a0.xy, h.x), p1 = vec3(a0.zw, h.y), p2 = vec3(a1.xy, h.z), p3 = vec3(a1.zw, h.w);
    vec4 norm = taylorInvSqrt(vec4(dot(p0, p0), dot(p1, p1), dot(p2, p2), dot(p3, p3)));
    p0 *= norm.x; p1 *= norm.y; p2 *= norm.z; p3 *= norm.w;
    vec4 m = max(0.5 - vec4(dot(x0, x0), dot(x1, x1), dot(x2, x2), dot(x3, x3)), 0.0); m = m * m;
    return 105.0 * dot(m * m, vec4(dot(p0, x0), dot(p1, x1), dot(p2, x2), dot(p3, x3)));
  }
  vec4 clipAt(float time){                                           // this vertex, at wire-clock time
    float t = time - aEcho * ${WIRE.delay.toFixed(3)};               // this echo's moment in time
    vec3 p = uBase[int(aPoint)];
    vec3 q = p * uFreq + vec3(0.0, 0.0, t / 25.0);
    p += uAmp * vec3(snoise(q), snoise(q + vec3(31.7, 0.0, 0.0)), snoise(q + vec3(0.0, 57.3, 0.0)));
    vec3 c = p - vec3(0.0, 0.0, 1.0);                                // camera at z = 1 looking down -z
    float n = 0.05, f = 100.0;
    return vec4(c.x / uCam.x, c.y / uCam.y, c.z * (f + n) / (n - f) + 2.0 * f * n / (n - f), -c.z);
  }
  #ifdef VELOCITY
  out vec2 vVel;
  #endif
  void main(){
    vVis = uVis[int(aEcho)];                                         // was the switch on k x 0.5 s ago?
    gl_Position = clipAt(uTime);
    #ifdef VELOCITY
    // how far this point moved on the frame over the last 1/60 s, in frame pixels (1920 x 2400, y up)
    vec4 a = gl_Position, b = clipAt(uTime - 1.0 / 60.0);
    vVel = a.w > 0.05 && b.w > 0.05 ? (a.xy / a.w - b.xy / b.w) * 0.5 * vec2(1920.0, 2400.0) : vec2(0.0);
    float l = length(vVel); if (l > 300.0) vVel *= 300.0 / l;       // (points right at the camera jump wildly)
    #endif
  }`;
// the lines' motion, for the fluid: (velocity x, velocity y, 1) per line pixel, summed (masked to the paintings)
const WIRE_VEL_FS = `in float vVis; in vec2 vVel; out highp vec4 fragColor; uniform sampler2D uMask; uniform vec2 uRes;
  void main(){
    if (vVis < 0.5 || texture(uMask, gl_FragCoord.xy / uRes).r < 0.5) discard;
    fragColor = vec4(vVel, 1.0, 1.0);
  }`;
const WIRE_FS = `in float vVis; out highp vec4 fragColor; uniform sampler2D uMask; uniform vec2 uRes;
  void main(){
    if (vVis < 0.5) discard;
    float m = texture(uMask, gl_FragCoord.xy / uRes).r;   // only inside the paintings
    fragColor = vec4(vec3(m), 1.0);
  }`;
const wireMask = new THREE.TextureLoader().load("painting-mask.png");
export function createWireFX(renderer, W, H, samples, velocitySize = null) {
  // sphere: poles 0 (top) / 1 (bottom), upper ring 2,4,6,8, lower ring 3,5,7,9
  const base = [new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, -1, 0)];
  for (let c = 0; c < 4; c++) {
    const a = (c * Math.PI) / 2, rr = Math.cos(Math.PI / 6), y = Math.sin(Math.PI / 6);
    base[2 + c * 2] = new THREE.Vector3(rr * Math.cos(a), y, rr * Math.sin(a));
    base[3 + c * 2] = new THREE.Vector3(rr * Math.cos(a), -y, rr * Math.sin(a));
  }
  const SEG = [[2,4],[4,6],[6,8],[8,2],[3,5],[5,7],[7,9],[9,3],[0,2],[2,3],[3,1],[0,4],[4,5],[5,1],
               [0,6],[6,7],[7,1],[0,8],[8,9],[9,1],[0,1],[3,4],[5,6],[7,8],[2,9]]; // incl. the quad diagonals
  const pt = [], ec = [];
  for (let e = 0; e < WIRE.echoes; e++) for (const [a, b] of SEG) pt.push(a, b), ec.push(e, e);
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(new Float32Array(pt.length * 3), 3));
  g.setAttribute("aPoint", new THREE.BufferAttribute(new Float32Array(pt), 1));
  g.setAttribute("aEcho", new THREE.BufferAttribute(new Float32Array(ec), 1));
  const uniforms = {
    uBase: { value: base }, uTime: { value: 0 }, uAmp: { value: WIRE.amp }, uFreq: { value: WIRE.freq },
    uVis: { value: new Array(WIRE.echoes).fill(0) },
    uCam: { value: new THREE.Vector2(Math.tan((50 * Math.PI) / 180), (Math.tan((50 * Math.PI) / 180) * H) / W) },
    uMask: { value: wireMask }, uRes: { value: new THREE.Vector2(W, H) },
  };
  const m = new THREE.ShaderMaterial({ glslVersion: THREE.GLSL3, vertexShader: WIRE_VS, fragmentShader: WIRE_FS, uniforms,
    blending: THREE.AdditiveBlending, transparent: true, depthTest: false, depthWrite: false });
  const lines = new THREE.LineSegments(g, m);
  lines.frustumCulled = false;
  const scene = new THREE.Scene(), camO = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  scene.add(lines);
  const target = samples
    ? new THREE.WebGLRenderTarget(W, H, { samples, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter })
    : null;
  // the lines' velocity map (3D view only), at the fluid's grid size: what the fluid's noise R/G follows
  let velTarget = null, velScene = null;
  if (velocitySize) {
    const [VWv, VHv] = velocitySize;
    velTarget = new THREE.WebGLRenderTarget(VWv, VHv, { type: THREE.HalfFloatType, depthBuffer: false,
      minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
    renderer.initRenderTarget(velTarget);
    const vm = new THREE.ShaderMaterial({ glslVersion: THREE.GLSL3, defines: { VELOCITY: 1 }, vertexShader: WIRE_VS,
      fragmentShader: WIRE_VEL_FS, uniforms: { ...uniforms, uRes: { value: new THREE.Vector2(VWv, VHv) } },
      blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor, transparent: true,
      depthTest: false, depthWrite: false });
    const vl = new THREE.LineSegments(g, vm);
    vl.frustumCulled = false;
    velScene = new THREE.Scene();
    velScene.add(vl);
  }
  return {
    texture: target && target.texture,
    velocityTarget: velTarget,
    // draw the lines' velocity (call after render(), which sets the time + visibilities)
    renderVelocity() {
      const prevRT = renderer.getRenderTarget(), prevCol = renderer.getClearColor(new THREE.Color()), prevA = renderer.getClearAlpha();
      renderer.setRenderTarget(velTarget);
      renderer.setClearColor(0x000000, 0);
      renderer.clear();
      renderer.render(velScene, camO);
      renderer.setClearColor(prevCol, prevA);
      renderer.setRenderTarget(prevRT);
    },
    // draw the lines at wire-clock time t, with echo visibilities vis[], into the render target (3D view) or
    // onto the renderer's canvas (phone)
    render(t, vis) {
      uniforms.uTime.value = t;
      uniforms.uVis.value = vis;
      const prevRT = renderer.getRenderTarget(), prevCol = renderer.getClearColor(new THREE.Color()), prevA = renderer.getClearAlpha();
      renderer.setRenderTarget(target);
      renderer.setClearColor(0x000000, 1);
      renderer.clear();
      renderer.render(scene, camO);
      renderer.setClearColor(prevCol, prevA);
      renderer.setRenderTarget(prevRT);
    },
  };
}
