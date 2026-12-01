// Fluid_Room1 (Processing + PixelFlow) as WebGL2 shaders, packaged to run inside another page's WebGL2 context.
// A PixelFlow-style fluid (advect, curl noise, vorticity, pressure solve) with the three painting outlines + a border as
// walls carries a pool of 131,072 particles coloured by speed (blue -> white -> gold). A moving 2D curl-noise field
// (its R/G, a "flow memory" fed back by the flow and pushed away from crowded walls) stirs the fluid, and particles are
// emitted at rest where the noise's blue channel is dense, each replacing the oldest once the pool is full.
//
//   const fluid = createFluid(gl, opts);   // gl: a WebGL2 context with EXT_color_buffer_float; opts below
//   fluid.step(pointer, lines);            // one simulation step (the sketch ran 60 a second); see step()
//   fluid.video(texture, dt);              // a new video frame: measure its motion (optical flow); see video()
//   fluid.render(framebuffer, w, h);       // draw the frame into a framebuffer (null = the canvas), w x h
//   fluid.reset();                         // empty it
// It sets all the GL state it needs; a host renderer (e.g. three.js) should reset its own state cache afterwards.

// opts (all optional; the defaults are the desktop settings):
//   cell: fluid grid cell size in frame px (default 4 = a 480 x 600 grid; 8 = 240 x 300, a coarser, cheaper sim)
//   particles: fraction of the 131,072-particle pool (default 1; 0.5 = 65,536). The emission rates scale with it,
//              so particles live as long as with the full pool.
//   pointSize: particle size in frame px (default 5)
//   fluid.grid gives the grid size [w, h] (the wire lines' motion map must match it).
export function createFluid(gl, opts = {}) {
  // ---------------- settings ----------------
  const VW = 1920, VH = 2400;                       // frame size
  const CELL = opts.cell ?? 4, FW = VW / CELL, FH = VH / CELL;   // fluid grid: 480 x 600 cells of 4 px by default
  const PSCALE = opts.particles ?? 1;
  const PX = 512, PY = Math.round(256 * PSCALE), MAX_P = PX * PY;   // particle pool: 2^17 = 131,072 by default
  const S = {
    timestep: 0.45, gridscale: CELL / 3, vorticity: 0.15,
    densCap: 3, wallCurl: 20, wallReach: Math.round(64 / CELL), particlePush: 0.15,
    wallPushExp: 4, wallPush: 6, wallPushRate: 0.008,
    dissipation: Math.pow(0.999, 0.05), inertia: 0.5, pointSize: opts.pointSize ?? 5,
    emitPerStep: 150 * PSCALE,
    // cursor: particles per step = 450 x (pointer speed / 20 px), up to 3000, in radius 96 px; push = movement x 4
    mouseCount: 450 * PSCALE, mouseRefSpeed: 20, mouseMaxCount: 3000 * PSCALE, mouseRadius: VW / 20, mousePush: 4, pushRadius: 60,
    noiseScale: 16 / 1.2, noiseSpeed: 0.1125, noiseAmp: 13, blur: 0.25, noiseExponent: 1,
    gainRG: 0.35, gainB: 0.7, noiseRate: 0.06, memRelax: 0.006,
    lineRate: 0.3,           // where wire lines pass, the noise R/G is pulled 30% per step toward the lines' motion
    flowTexture: 1e-6, flowMotion: 1e-4,   // video optical flow: texture (det) and motion (mean dI^2) it needs to count
    minSpeed: 0.12, blueSpeed: 2.2, whiteSpeed: 4.2, goldSpeed: 7.5,
  };
  const m = 5;                                      // time / velocity: time scale / 5, pushes x 5
  const f = v => Number(v).toFixed(6);              // number -> GLSL float literal

  // ---------------- shaders ----------------
  const HEAD = `#version 300 es
precision highp float; precision highp sampler2D;
out vec4 o;
#define N(s, x, y) textureOffset(s, p, ivec2(x, y))
#define WALL if (texture(oC, p).x == 1.0) { o = vec4(0); return; }
const vec2 INV = vec2(${f(1 / FW)}, ${f(1 / FH)});
`;
  const P = `vec2 p = gl_FragCoord.xy * INV;`;
  const NOISE = `
  float h(vec3 q){ q = fract(q * 0.3183099 + 0.1) * 17.0; return fract(q.x * q.y * q.z * (q.x + q.y + q.z)); }
  float vn(vec3 x){ vec3 i = floor(x), t = fract(x); t = t * t * (3.0 - 2.0 * t);
    return mix(mix(mix(h(i), h(i + vec3(1, 0, 0)), t.x), mix(h(i + vec3(0, 1, 0)), h(i + vec3(1, 1, 0)), t.x), t.y),
               mix(mix(h(i + vec3(0, 0, 1)), h(i + vec3(1, 0, 1)), t.x), mix(h(i + vec3(0, 1, 1)), h(i + vec3(1, 1, 1)), t.x), t.y), t.z); }
  // soft (0..1) blurs the noise: it fades out the two finer octaves, leaving the broad base layer (1 = fully soft)
  uniform float soft;
  float n(vec3 x, float g){
    float g2 = g * (1.0 - soft), g3 = g * g * (1.0 - soft) * (1.0 - soft);
    float v = (vn(x) + g2 * vn(x * 2.0) + g3 * vn(x * 4.0)) / (1.0 + g2 + g3) * 2.0 - 1.0;
    return 0.5 + 0.5 * sign(v) * pow(abs(v), ${f(S.noiseExponent)});
  }
  uniform vec2 shift;   // the noise texture's position (noise units): the page slides it with the phone's motion
  vec3 noiseAt(vec2 uv, float z){ return vec3(uv * vec2(${f(S.noiseScale)}, ${f(S.noiseScale * FH / FW)}) + shift, z); }
`;
  const FS = {
    walls: `
      float box(vec2 q, vec2 xy, vec2 sz){ vec2 d = abs(q - xy - sz * 0.5) - sz * 0.5 + 20.0;
        return abs(length(max(d, 0.0)) + min(max(d.x, d.y), 0.0) - 20.0); }
      void main(){
        vec2 q = vec2(gl_FragCoord.x, ${f(FH)} - gl_FragCoord.y) * ${f(CELL)};
        float d = min(min(box(q, vec2(${f(VW / 2.65)}, ${f(VH / 6.3)}), vec2(465, 660)),
                          box(q, vec2(${f(VW / 14.7)}, ${f(VH / 6.4)}), vec2(468, 660))),
                          box(q, vec2(${f(VW / 1.445)}, ${f(VH / 6.3)}), vec2(465, 660)));
        float edge = min(min(q.x, ${f(VW)} - q.x), min(q.y, ${f(VH)} - q.y));
        o = vec4(d < ${f(1 + CELL / 2)} || edge < ${f(5 + CELL / 2)} ? 1.0 : 0.0);
      }`,
    wallNear: `uniform sampler2D oC;
      void main(){
        ivec2 c = ivec2(gl_FragCoord.xy); float near = 0.0;
        for (int y = -${S.wallReach}; y <= ${S.wallReach}; y++) for (int x = -${S.wallReach}; x <= ${S.wallReach}; x++)
          if (texelFetch(oC, clamp(c + ivec2(x, y), ivec2(0), ivec2(${FW - 1}, ${FH - 1})), 0).x > 0.0)
            near = max(near, 1.0 - length(vec2(x, y)) / ${f(S.wallReach + 1)});
        o = vec4(near);
      }`,
    wallSides: `uniform sampler2D oC;
      void main(){ ${P} o = vec4(N(oC, 0, 1).x, N(oC, 0, -1).x, N(oC, 1, 0).x, N(oC, -1, 0).x); }`,
    advect: `uniform sampler2D vel, oC; uniform float dt;
      void main(){ ${P} WALL o = ${f(S.dissipation)} * texture(vel, p - dt * texture(vel, p).xy * INV); }`,
    push: `uniform sampler2D vel; uniform vec2 pos, v; uniform float rad;   // PixelFlow addVelocity (max magnitude)
      void main(){ ${P}
        vec2 old = texture(vel, p).xy;
        float d = distance(pos / ${f(CELL)}, gl_FragCoord.xy), r = rad / ${f(CELL)};
        vec2 nv = v * (1.0 - clamp(d / r, 0.0, 1.0));
        o = vec4(d < r && length(old) <= length(nv) ? mix(old, nv, 0.5) : old, 0, 0); }`,
    spawn: `uniform sampler2D parts; uniform float lo, hi, rad, angle; uniform vec2 pos;   // a fibonacci-spiral burst
      void main(){
        ivec2 c = ivec2(gl_FragCoord.xy);
        float i = float(c.y * ${PX} + c.x) - lo, n = hi - lo, a = i * 2.3999631 + angle;
        o = i >= 0.0 && i < n
          ? vec4(clamp((pos + vec2(cos(a), sin(a)) * rad * (i + 1.0) / n) / vec2(${f(VW)}, ${f(VH)}), 0.004, 0.996), 0, 0)
          : texelFetch(parts, c, 0);
      }`,
    memory: `uniform sampler2D mem, vel, oC, near, dens, lines, vflow; uniform float dt, z, amp, turb; ${NOISE}
      void main(){ ${P} WALL
        vec2 carried = texture(mem, p - dt * texture(vel, p).xy * INV).xy;
        vec3 q = noiseAt(p, z);
        const vec3 X = vec3(0.01, 0, 0), Y = vec3(0, 0.01, 0);
        const float g = ${f(S.gainRG)};
        vec2 curl = vec2(n(q + Y, g) - n(q - Y, g), n(q - X, g) - n(q + X, g)) * 50.0;
        if (turb > 0.0) {   // turbulence: a finer, faster curl-noise layer (3x the frequency, 4x the speed) mixed in
          vec3 q2 = vec3(q.xy * 3.0 + vec2(11.3, 7.7), q.z * 4.0);
          curl += vec2(n(q2 + Y, g) - n(q2 - Y, g), n(q2 - X, g) - n(q2 + X, g)) * 50.0 * turb;
        }
        vec2 slope = vec2(N(near, 1, 0).x - N(near, -1, 0).x, N(near, 0, 1).x - N(near, 0, -1).x);
        float fall = (exp(${f(S.wallPushExp)} * texture(near, p).x) - 1.0) / ${f(Math.exp(S.wallPushExp) - 1)};
        float w = fall * 2.0 * n(q + vec3(57.1, 23.9, 0), g) * step(1e-4, length(slope)) * min(texture(dens, p).x, ${f(S.densCap)});
        vec2 away = -normalize(slope + 1e-6) * ${f(S.wallPush)};
        vec2 mm = mix(carried, curl * amp, ${f(S.memRelax)}) + away * w * ${f(S.wallPushRate)};
        // optical flow from the video (shown or not): follow its motion where it moves
        vec4 V = texture(vflow, p);
        mm = mix(mm, V.xy / ${f(S.timestep / m / S.gridscale * CELL)}, ${f(S.lineRate)} * V.z);
        // optical flow from the wire lines: where lines pass, follow their motion (frame px per step -> fluid units)
        vec4 L = texture(lines, p);
        if (L.b > 0.5) mm = mix(mm, L.rg / L.b / ${f(S.timestep / m / S.gridscale * CELL)}, ${f(S.lineRate)});
        o = vec4(mm, 0, 0); }`,
    blur: `uniform sampler2D mem, oC; uniform float amount;
      void main(){ ${P} WALL
        vec2 s = 4.0 * texture(mem, p).xy
               + 2.0 * (N(mem, 1, 0).xy + N(mem, -1, 0).xy + N(mem, 0, 1).xy + N(mem, 0, -1).xy)
               + N(mem, 1, 1).xy + N(mem, -1, 1).xy + N(mem, 1, -1).xy + N(mem, -1, -1).xy;
        o = vec4(mix(texture(mem, p).xy, s / 16.0, amount), 0, 0); }`,
    steer: `uniform sampler2D vel, mem, oC;
      void main(){ ${P} WALL o = vec4(mix(texture(vel, p).xy, texture(mem, p).xy, ${f(S.noiseRate)}), 0, 0); }`,
    curl: `uniform sampler2D vel, oC;
      void main(){ ${P} WALL o = vec4(${f(0.5 / S.gridscale)} * ((N(vel, 0, 1).x - N(vel, 0, -1).x) - (N(vel, 1, 0).y - N(vel, -1, 0).y))); }`,
    vorticity: `uniform sampler2D vel, curl, near, dens; uniform float strength;
      void main(){ ${P}
        vec2 g = vec2(abs(N(curl, 0, 1).x) - abs(N(curl, 0, -1).x), abs(N(curl, 1, 0).x) - abs(N(curl, -1, 0).x));
        vec2 dw = normalize(${f(0.5 / S.gridscale)} * g + 0.000001) * vec2(-1, 1);
        o = vec4(texture(vel, p).xy + dw * texture(curl, p).x * strength
          * (1.0 + ${f(S.wallCurl)} * texture(near, p).x * min(texture(dens, p).x, ${f(S.densCap)})), 0, 0); }`,
    divergence: `uniform sampler2D vel, oC, oN;
      void main(){ ${P} WALL
        vec2 c = texture(vel, p).xy; vec4 w = texture(oN, p);
        vec2 t = mix(N(vel, 0, 1).xy, -c, w.x), b = mix(N(vel, 0, -1).xy, -c, w.y);
        vec2 r = mix(N(vel, 1, 0).xy, -c, w.z), l = mix(N(vel, -1, 0).xy, -c, w.w);
        o = vec4(${f(0.5 / S.gridscale)} * ((r.x - l.x) + (t.y - b.y))); }`,
    jacobi: `uniform sampler2D x, b, oC, oN;
      void main(){ ${P} WALL
        vec4 c = texture(x, p), w = texture(oN, p);
        o = (mix(N(x, 0, 1), c, w.x) + mix(N(x, 0, -1), c, w.y) + mix(N(x, 1, 0), c, w.z) + mix(N(x, -1, 0), c, w.w)
             - ${f(S.gridscale * S.gridscale)} * texture(b, p)) * 0.25; }`,
    gradient: `uniform sampler2D vel, pres, oC, oN;
      void main(){ ${P} WALL
        float c = texture(pres, p).x; vec4 w = texture(oN, p);
        vec2 g = vec2(mix(N(pres, 1, 0).x, c, w.z) - mix(N(pres, -1, 0).x, c, w.w),
                      mix(N(pres, 0, 1).x, c, w.x) - mix(N(pres, 0, -1).x, c, w.y));
        o = vec4(texture(vel, p).xy - ${f(1 / S.gridscale)} * g, 0, 0); }`,
    emit: `uniform sampler2D parts; uniform float lo, hi, z, seed; ${NOISE}
      uint hash(uint x){ x ^= x >> 16; x *= 0x7feb352dU; x ^= x >> 15; x *= 0x846ca68bU; x ^= x >> 16; return x; }
      float rand(uint k){ return float(hash(k)) / 4294967295.0; }
      void main(){
        ivec2 c = ivec2(gl_FragCoord.xy);
        float i = float(c.y * ${PX} + c.x) - lo;
        o = texelFetch(parts, c, 0);
        if (i < 0.0 || i >= hi - lo) return;
        uint k = hash(uint(i) ^ hash(uint(seed)));
        vec2 uv;
        for (uint t = 0u; t < 16u; t++) {
          uv = vec2(rand(k + t * 3u), rand(k + t * 3u + 1u));
          float density = clamp(n(noiseAt(uv, z) + vec3(31.7, 11.3, 0), ${f(S.gainB)}), 0.0, 1.0);
          if (rand(k + t * 3u + 2u) < density) break;
        }
        o = vec4(clamp(uv, 0.004, 0.996), 0, 0);
      }`,
    move: `uniform sampler2D parts, vel, oC, near, dens; uniform float dt;
      void main(){
        vec4 d = texelFetch(parts, ivec2(gl_FragCoord.xy), 0);
        bool wall = texture(oC, d.xy).x > 0.0;
        vec2 slope = vec2(texture(near, d.xy + vec2(INV.x, 0)).x - texture(near, d.xy - vec2(INV.x, 0)).x,
                          texture(near, d.xy + vec2(0, INV.y)).x - texture(near, d.xy - vec2(0, INV.y)).x);
        vec2 out_ = length(slope) > 1e-4 ? -normalize(slope) : normalize(vec2(0.5) - d.xy + 1e-6);
        if (wall) { o = vec4(clamp(d.xy + out_ * INV, 0.001, 0.999), 0, 0); return; }
        vec2 dir = mix(texture(vel, d.xy).xy, d.zw, ${f(S.inertia)});
        if (length(slope) > 1e-4)
          dir += out_ * texture(near, d.xy).x * min(texture(dens, d.xy).x, ${f(S.densCap)}) * ${f(S.particlePush)};
        o = vec4(clamp(d.xy + dt * dir * INV, 0.001, 0.999), dir);
      }`,
    gray: `uniform sampler2D video;   // the video's brightness per fluid cell (4 taps)
      void main(){ ${P}
        vec2 e = INV * 0.25;
        vec3 c = texture(video, p - e).rgb + texture(video, p + e).rgb
               + texture(video, p + vec2(e.x, -e.y)).rgb + texture(video, p + vec2(-e.x, e.y)).rgb;
        o = vec4(dot(c * 0.25, vec3(0.299, 0.587, 0.114))); }`,
    flow: `uniform sampler2D cur, prev; uniform float scale;   // Lucas-Kanade optical flow over a 5x5 window
      float C(ivec2 q){ return texelFetch(cur, q, 0).x; }
      float Q(ivec2 q){ return texelFetch(prev, q, 0).x; }
      void main(){
        ivec2 c = ivec2(gl_FragCoord.xy), X = ivec2(1, 0), Y = ivec2(0, 1);
        float xx = 0.0, xy = 0.0, yy = 0.0, xt = 0.0, yt = 0.0, tt = 0.0;
        for (int y = -2; y <= 2; y++) for (int x = -2; x <= 2; x++) {
          ivec2 q = clamp(c + ivec2(x, y), ivec2(1), ivec2(${FW - 2}, ${FH - 2}));
          float ix = 0.25 * (C(q + X) - C(q - X) + Q(q + X) - Q(q - X));
          float iy = 0.25 * (C(q + Y) - C(q - Y) + Q(q + Y) - Q(q - Y));
          float it = C(q) - Q(q);
          xx += ix * ix; xy += ix * iy; yy += iy * iy; xt += ix * it; yt += iy * it; tt += it * it;
        }
        float det = xx * yy - xy * xy;
        vec2 v = det > 1e-9 ? -vec2(yy * xt - xy * yt, xx * yt - xy * xt) / det : vec2(0);
        float l = length(v); if (l > 3.0) v *= 3.0 / l;   // cells per video frame (small motions only)
        // trust it where there is texture to track and something moved
        float conf = det / (det + ${f(S.flowTexture)}) * smoothstep(0.0, ${f(S.flowMotion)}, tt / 25.0);
        o = vec4(v * scale, conf, 1.0); }`,
    show: `uniform sampler2D img; uniform vec2 res;
      void main(){ o = vec4(texture(img, gl_FragCoord.xy / res).rgb, 1.0); }`,
  };
  const VS_QUAD = `#version 300 es
in vec2 q; void main(){ gl_Position = vec4(q, 0.0, 1.0); }`;
  const VS_DENS = `#version 300 es
precision highp float; precision highp sampler2D;
uniform sampler2D parts;
void main(){
  vec2 p = texelFetch(parts, ivec2(gl_VertexID % ${PX}, gl_VertexID / ${PX}), 0).xy;
  gl_Position = vec4(p * 2.0 - 1.0, 0, 1); gl_PointSize = 1.0;
}`;
  const FS_DENS = `#version 300 es
precision highp float; out vec4 o; void main(){ o = vec4(${f(FW * FH / MAX_P)}); }`;
  const VS_POINTS = `#version 300 es
precision highp float; precision highp sampler2D;
uniform sampler2D parts; out vec4 d;
void main(){
  d = texelFetch(parts, ivec2(gl_VertexID % ${PX}, gl_VertexID / ${PX}), 0);
  gl_Position = vec4(d.xy * 2.0 - 1.0, 0, 1);
  gl_PointSize = ${f(S.pointSize)};
}`;
  // colour ramp (ramp1.tiff, 64 samples): orange (fast) -> white -> blue (slow)
  const RAMP = [255,128,0,255,140,11,255,153,22,255,165,33,255,178,45,255,189,56,255,196,68,255,204,81,255,211,94,255,218,106,
    255,225,119,255,232,131,255,237,144,255,241,156,255,244,168,255,247,180,255,251,192,255,254,204,255,255,211,255,255,216,
    255,255,221,255,255,226,255,255,230,255,255,235,255,255,240,255,255,245,255,255,249,255,255,254,255,255,255,255,255,255,
    255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,247,255,255,
    237,255,255,227,255,255,217,255,255,207,254,255,196,250,253,186,245,251,176,241,250,166,237,248,156,233,246,146,228,245,
    136,222,245,126,215,246,115,209,247,105,202,247,95,191,248,85,172,249,75,154,250,65,135,250,55,116,251,44,94,252,34,71,253,
    24,49,253,14,26,254,4,4,255];
  // colour by speed (log scale): 80% the soft blue / off-white / champagne-gold palette, 20% the ramp
  const FS_POINTS = `#version 300 es
precision highp float;
in vec4 d; out vec4 o; uniform sampler2D ramp;
float at(float s){ return clamp(log(s / ${f(S.minSpeed)}) / ${f(Math.log(S.goldSpeed / S.minSpeed))}, 0.0, 1.0); }
void main(){
  float r = length(d.xy * vec2(${f(VW)}, ${f(VH)}) - gl_FragCoord.xy) / ${f(S.pointSize / 2)};
  float t = at(length(d.zw) / ${f(m)}), tB = at(${f(S.blueSpeed)}), tW = at(${f(S.whiteSpeed)});
  float u = t < tW ? 1.0 - 0.5 * t / tW : 0.5 - 0.5 * (t - tW) / (1.0 - tW);
  vec3 fromRamp = texture(ramp, vec2(u, 0.5)).rgb;
  const vec3 BLUE = vec3(0.30, 0.555, 0.96), WHITE = vec3(0.93, 0.93, 0.92), GOLD = vec3(0.96, 0.80, 0.50);
  vec3 earlier = t < tW ? mix(BLUE, WHITE, sqrt(smoothstep(tB, tW, t))) : mix(WHITE, GOLD, pow(smoothstep(tW, 1.0, t), 2.0));
  o = vec4(mix(fromRamp, earlier, 0.8), 0.75 * pow(1.0 - clamp(r, 0.0, 1.0), 0.3));
}`;

  function program(vs, fs) {
    const p = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
      const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) + '\n' + src);
      gl.attachShader(p, s);
    }
    gl.bindAttribLocation(p, 0, 'q'); gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const u = {};
    for (let i = 0; i < gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i++) {
      const n = gl.getActiveUniform(p, i).name; u[n] = gl.getUniformLocation(p, n);
    }
    return { p, u };
  }
  const prog = { points: program(VS_POINTS, FS_POINTS), dens: program(VS_DENS, FS_DENS) };
  for (const k in FS) prog[k] = program(VS_QUAD, HEAD + FS[k]);

  // ---------------- buffers + textures ----------------
  const quad = gl.createVertexArray(); gl.bindVertexArray(quad);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  const noAttribs = gl.createVertexArray();
  gl.bindVertexArray(null);

  function target(w, h, ifmt, type, filter) {
    const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, ifmt, w, h, 0, gl.RGBA, type, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const fb = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
    return { t, f: fb, w, h };
  }
  function pingpong(...a) { const p = { a: target(...a), b: target(...a) }; p.swap = () => ([p.a, p.b] = [p.b, p.a]); return p; }
  const field = () => [FW, FH, gl.RGBA16F, gl.HALF_FLOAT, gl.LINEAR];
  const vel = pingpong(...field()), pres = pingpong(...field()), mem = pingpong(...field());
  const div = target(...field()), curl = target(...field()), near = target(...field()), dens = target(...field());
  const oC = target(FW, FH, gl.RGBA8, gl.UNSIGNED_BYTE, gl.NEAREST), oN = target(FW, FH, gl.RGBA8, gl.UNSIGNED_BYTE, gl.NEAREST);
  const parts = pingpong(PX, PY, gl.RGBA32F, gl.FLOAT, gl.NEAREST);
  const img = target(VW, VH, gl.RGBA8, gl.UNSIGNED_BYTE, gl.LINEAR);
  const vgray = pingpong(...field()), vflow = target(...field());   // video brightness (now / last frame), its flow
  const rampTex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, rampTex);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false); gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB8, RAMP.length / 3, 1, 0, gl.RGB, gl.UNSIGNED_BYTE, new Uint8Array(RAMP));
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  // the GL state these passes rely on (a host renderer may have left anything set)
  function prepare() {
    gl.disable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE); gl.disable(gl.SCISSOR_TEST); gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.BLEND); gl.colorMask(true, true, true, true);
  }
  // one full-screen pass into a target: pass(name, target, { sampler: texture }, { uniform: number or [x, y] })
  function pass(name, dst, texs = {}, unis = {}) {
    const { p, u } = prog[name]; gl.useProgram(p);
    gl.bindFramebuffer(gl.FRAMEBUFFER, dst.f); gl.viewport(0, 0, dst.w, dst.h);
    let unit = 0;
    for (const k in texs) { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, texs[k].t); gl.uniform1i(u[k], unit++); }
    for (const k in unis) { const v = [].concat(unis[k]); gl[`uniform${v.length}f`](u[k], ...v); }
    gl.bindVertexArray(quad); gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  const into = (pp, name, texs, unis) => { pass(name, pp.b, texs, unis); pp.swap(); };
  function clear(t, r = 0, g = 0) { gl.bindFramebuffer(gl.FRAMEBUFFER, t.f); gl.clearColor(r, g, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT); }
  function points(program, count) { gl.useProgram(program.p); gl.bindVertexArray(noAttribs); gl.drawArrays(gl.POINTS, 0, count); }

  // ---------------- simulation ----------------
  let next = 0, used = 0, steps = 0, hasFrame = false;
  const dt = S.timestep / m / S.gridscale;

  function reset() {
    prepare();
    for (const t of [vel.a, vel.b, pres.a, pres.b, div, curl, mem.a, mem.b, vflow]) clear(t);
    clear(parts.a, -1, -1); clear(parts.b, -1, -1);
    next = used = 0; steps = 0; hasFrame = false;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }
  prepare();
  pass('walls', oC);
  pass('wallSides', oN, { oC });
  pass('wallNear', near, { oC });
  reset();

  // reserve the next `count` slots of the ring buffer (replacing the oldest once the pool is full)
  function slots(count) {
    if (next === MAX_P) next = 0;
    const lo = next, hi = Math.min(next + Math.round(count), MAX_P);
    next = hi; used = Math.max(used, hi);
    return [lo, hi];
  }

  // step(pointer): pointer = { x, y, px, py } in frame pixels (1920 x 2400, y up) while dragging, else null.
  // Dragging pushes the fluid (and the noise R/G) the way the pointer moved and spawns particles there, at a rate set
  // by its speed; otherwise particles are emitted where the noise's blue channel is dense.
  // lines: optional WebGLTexture at the fluid grid's size holding (vx, vy, count) of moving lines (frame px per step)
  // The video's motion (from video()) steers the noise R/G too, wherever the video moves.
  const noLines = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, noLines);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
  // noiseTime: seconds that set the noise field's z position (its drift). The page passes the playhead's time, so the
  // noise moves with the video and holds still while it's paused (the fluid and particles keep simulating).
  // Without it, the noise drifts with the step count (60 steps = 1 s).
  // blur: how much the noise field (the flow memory that steers the fluid) is blurred each step, 0..1 (default 0.25;
  // the page raises it a little while the video is paused, softening the noise's pull).
  // soft: blurs the RGB noise itself (R/G steer the flow, B places new particles), 0 = full detail, 1 = only the
  // broad base octave (the page eases it up while paused).
  // gain: strength of the noise's push on the flow, 0..1 (the page fades it gradually to 0.1 while paused, so the
  // fluid settles toward semi-still).
  // shift: [x, y] where the noise texture (the R/G flow modulator and B emitter) sits, in noise units; the page moves
  // it with the phone's motion, so the noise's currents slide, and the flow and particles follow them.
  // turb: turbulence, 0.. (the page raises it while the phone's motion moves the noise): adds a finer, faster swirl layer
  function step(pointer, lines = null, noiseTime = null, blur = S.blur, soft = 0, gain = 1, shift = [0, 0], turb = 0) {
    const z = (noiseTime ?? steps / 60) * S.noiseSpeed;
    prepare();
    into(vel, 'advect', { vel: vel.a, oC }, { dt });
    if (pointer) {
      const vx = (pointer.x - pointer.px) * S.mousePush * m, vy = (pointer.y - pointer.py) * S.mousePush * m;
      into(vel, 'push', { vel: vel.a }, { pos: [pointer.x, pointer.y], rad: S.pushRadius, v: [vx, vy] });
      into(mem, 'push', { vel: mem.a }, { pos: [pointer.x, pointer.y], rad: S.pushRadius, v: [vx, vy] });
      const count = Math.min(S.mouseMaxCount, S.mouseCount * Math.hypot(pointer.x - pointer.px, pointer.y - pointer.py) / S.mouseRefSpeed);
      if (count >= 1) {
        const [lo, hi] = slots(count);
        into(parts, 'spawn', { parts: parts.a }, { lo, hi, rad: S.mouseRadius, angle: Math.random() * Math.PI, pos: [pointer.x, pointer.y] });
      }
    } else {
      const [lo, hi] = slots(S.emitPerStep);
      into(parts, 'emit', { parts: parts.a }, { lo, hi, z, seed: steps, soft, shift });
    }
    // particle density per fluid cell
    gl.bindFramebuffer(gl.FRAMEBUFFER, dens.f); gl.viewport(0, 0, FW, FH);
    gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, parts.a.t);
    gl.useProgram(prog.dens.p); gl.uniform1i(prog.dens.u.parts, 0);
    points(prog.dens, used);
    gl.disable(gl.BLEND);
    // flow memory (noise R/G), blur, steer, swirl, pressure
    into(mem, 'memory', { mem: mem.a, vel: vel.a, oC, near, dens, lines: { t: lines || noLines }, vflow },
      { dt, z, amp: S.noiseAmp * m * gain, soft, shift, turb });
    into(mem, 'blur', { mem: mem.a, oC }, { amount: blur });
    into(vel, 'steer', { vel: vel.a, mem: mem.a, oC });
    pass('curl', curl, { vel: vel.a, oC });
    into(vel, 'vorticity', { vel: vel.a, curl, near, dens }, { strength: S.timestep / m * S.vorticity });
    pass('divergence', div, { vel: vel.a, oC, oN });
    clear(pres.a);
    for (let i = 0; i < 40; i++) into(pres, 'jacobi', { x: pres.a, b: div, oC, oN });
    into(vel, 'gradient', { vel: vel.a, pres: pres.a, oC, oN });
    into(parts, 'move', { parts: parts.a, vel: vel.a, oC, near, dens }, { dt });
    steps++;
  }

  // video(texture, dtVideo): call once per new video frame (texture: a WebGLTexture of the 1920 x 2400 frame layout,
  // dtVideo: video seconds since the last frame). Measures how the picture moved since then (optical flow, in frame px
  // per step), which steers the noise R/G in step(); a jump (seek, or a gap while it wasn't called) just starts over.
  function video(texture, dtVideo) {
    prepare();
    into(vgray, 'gray', { video: { t: texture } });
    if (hasFrame && dtVideo > 0 && dtVideo < 0.2)
      pass('flow', vflow, { cur: vgray.a, prev: vgray.b }, { scale: CELL / (dtVideo * 60) });
    else clear(vflow);
    hasFrame = true;
  }

  // draw the particles (additive, onto black) and put the frame into a framebuffer (null = canvas) of size w x h
  function render(framebuffer, w, h) {
    prepare();
    gl.bindFramebuffer(gl.FRAMEBUFFER, img.f); gl.viewport(0, 0, VW, VH);
    gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
    gl.useProgram(prog.points.p);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, parts.a.t); gl.uniform1i(prog.points.u.parts, 0);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rampTex); gl.uniform1i(prog.points.u.ramp, 1);
    points(prog.points, used);
    gl.disable(gl.BLEND);
    pass('show', { f: framebuffer, w, h }, { img }, { res: [w, h] });
  }

  return { step, video, render, reset, grid: [FW, FH] };
}
