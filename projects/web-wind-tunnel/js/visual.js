// 可视化：色表、切片、体渲染、体素显示
import * as THREE from 'three';

// ---------- 色表 ----------
const poly = (c, x) => c.map((_, k) => c.reduceRight((acc, row) => acc * x + row[k], 0));
const VIRIDIS = [
  [0.2777273272234177, 0.005407344544966578, 0.3340998053353061], [0.1050930431085774, 1.404613529898575, 1.384590162594685],
  [-0.3308618287255563, 0.214847559468213, 0.09509516302823659], [-4.634230498983486, -5.799100973351585, -19.33244095627987],
  [6.228269936347081, 14.17993336680509, 56.69055260068105], [4.776384997670288, -13.74514537774601, -65.35303263337234],
  [-5.435455855934631, 4.645852612178535, 26.3124352495832]];
const INFERNO = [
  [0.0002189403691192265, 0.001651004631001012, -0.01948089843709184], [0.1065134194856116, 0.5639564367884091, 3.932712388889277],
  [11.60249308247187, -3.972853965665698, -15.9423941062914], [-41.70399613139459, 17.43639888205313, 44.35414519872813],
  [77.162935699427, -33.40235894210092, -81.80730925738993], [-71.31942824499214, 32.62606426397723, 73.20951985803202],
  [25.13112622477341, -12.24266895238567, -23.07032500287172]];
const COOLWARM = [[0, 59, 76, 192], [0.25, 124, 159, 249], [0.5, 221, 221, 221], [0.75, 244, 154, 123], [1, 180, 4, 38]];

function turbo(x) {
  return [
    0.13572138 + x * (4.6153926 + x * (-42.66032258 + x * (132.13108234 + x * (-152.94239396 + x * 59.28637943)))),
    0.09140261 + x * (2.19418839 + x * (4.84296658 + x * (-14.18503333 + x * (4.27729857 + x * 2.82956604)))),
    0.1066733 + x * (12.64194608 + x * (-60.58204836 + x * (110.36276771 + x * (-89.90310912 + x * 27.34824973)))),
  ];
}
function coolwarm(x) {
  for (let i = 0; i < COOLWARM.length - 1; i++) {
    const a = COOLWARM[i], b = COOLWARM[i + 1];
    if (x <= b[0]) { const t = (x - a[0]) / (b[0] - a[0]); return [1, 2, 3].map((k) => (a[k] + (b[k] - a[k]) * t) / 255); }
  }
  return COOLWARM[COOLWARM.length - 1].slice(1).map((v) => v / 255);
}
export function colormap(name, x) {
  switch (name) {
    case 'viridis': return poly(VIRIDIS, x);
    case 'inferno': return poly(INFERNO, x);
    case 'coolwarm': return coolwarm(x);
    default: return turbo(x);
  }
}

export function createLut() {
  const data = new Uint8Array(256 * 4);
  const tex = new THREE.DataTexture(data, 256, 1, THREE.RGBAFormat);
  tex.minFilter = tex.magFilter = THREE.LinearFilter;
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  return tex;
}
export function fillLut(tex, name) {
  const d = tex.image.data;
  for (let i = 0; i < 256; i++) {
    const c = colormap(name, i / 255);
    for (let k = 0; k < 3; k++) d[i * 4 + k] = Math.round(Math.min(1, Math.max(0, c[k])) * 255);
    d[i * 4 + 3] = 255;
  }
  tex.needsUpdate = true;
}
export function drawLegend(canvas, name) {
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(canvas.width, canvas.height);
  for (let x = 0; x < canvas.width; x++) {
    const c = colormap(name, x / (canvas.width - 1));
    for (let y = 0; y < canvas.height; y++) {
      const o = (y * canvas.width + x) * 4;
      for (let k = 0; k < 3; k++) img.data[o + k] = Math.min(255, Math.max(0, c[k] * 255));
      img.data[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
}

// ---------- 场采样 GLSL ----------
export const FIELD_UNIFORMS = () => ({
  uMacro: { value: null }, uDerived: { value: null }, uMask: { value: null }, uLut: { value: null },
  uN: { value: new THREE.Vector3(1, 1, 1) }, uTX: { value: 1 }, uAtlas: { value: new THREE.Vector2(1, 1) },
  uMin: { value: new THREE.Vector3() }, uH: { value: 1 },
  uField: { value: 0 }, uVel: { value: 1 }, uP: { value: 1 }, uRho0: { value: 1 }, uC2inv: { value: 0 },
  uVort: { value: 1 }, uQ: { value: 1 }, uRange: { value: new THREE.Vector2(0, 1) },
});

const FIELD_GLSL = /* glsl */`
precision highp float;
precision highp sampler2D;
uniform sampler2D uMacro; uniform sampler2D uDerived; uniform sampler2D uMask; uniform sampler2D uLut;
uniform vec3 uN; uniform float uTX; uniform vec2 uAtlas; uniform vec3 uMin; uniform float uH;
uniform int uField; uniform float uVel; uniform float uP; uniform float uRho0; uniform float uC2inv;
uniform float uVort; uniform float uQ; uniform vec2 uRange;
vec2 tileOrigin(float z) { float ty = floor((z + 0.5) / uTX); float tx = z - ty * uTX; return vec2(tx * uN.x, ty * uN.y); }
vec4 sampleAtlas(sampler2D t, vec3 g) {
  vec3 c = clamp(g, vec3(0.5), uN - 0.5);
  float zf = c.z - 0.5; float z0 = floor(zf); float z1 = min(z0 + 1.0, uN.z - 1.0);
  vec4 a = textureLod(t, (tileOrigin(z0) + c.xy) / uAtlas, 0.0);
  vec4 b = textureLod(t, (tileOrigin(z1) + c.xy) / uAtlas, 0.0);
  return mix(a, b, zf - z0);
}
bool isSolid(vec3 g) {
  if (any(lessThan(g, vec3(0.0))) || any(greaterThanEqual(g, uN))) return false;
  vec3 c = floor(g);
  return texelFetch(uMask, ivec2(tileOrigin(c.z) + c.xy), 0).r > 0.5;
}
float fieldValue(vec3 g) {
  vec4 m = sampleAtlas(uMacro, g);
  if (uField == 0) return length(m.yzw) * uVel;
  if (uField == 1) return m.y * uVel;
  if (uField == 2) return m.z * uVel;
  if (uField == 3) return m.w * uVel;
  float p = (m.x - 1.0) / 3.0 * uP;
  if (uField == 4) return p;
  if (uField == 5) return uRho0 + p * uC2inv;
  vec4 d = sampleAtlas(uDerived, g);
  if (uField == 6) return length(d.xyz) * uVort;
  return d.w * uQ;
}
float norm01(float v) { return (v - uRange.x) / max(uRange.y - uRange.x, 1e-20); }
vec3 lut(float t) { return texture(uLut, vec2(clamp(t, 0.0, 1.0) * 0.996 + 0.002, 0.5)).rgb; }
`;

// ---------- 切片 ----------
const SLICE_VERT = /* glsl */`
varying vec3 vWorld;
void main() {
  vec4 w = modelMatrix * vec4(position, 1.0);
  vWorld = w.xyz;
  gl_Position = projectionMatrix * viewMatrix * w;
}`;
const SLICE_FRAG = FIELD_GLSL + /* glsl */`
uniform float uOpacity;
varying vec3 vWorld;
void main() {
  vec3 g = (vWorld - uMin) / uH;
  if (isSolid(g)) discard;
  float t = norm01(fieldValue(g));
  vec3 c = lut(t);
  // 轻微等值线，便于看清形状
  float k = t * 12.0;
  float dl = abs(fract(k + 0.5) - 0.5);
  float w = max(fwidth(k), 1e-4);
  c *= 1.0 - 0.14 * (1.0 - smoothstep(0.0, w * 1.2, dl));
  gl_FragColor = vec4(c, uOpacity);
}`;

export class Slices {
  constructor(uniforms, domain) {
    this.uniforms = uniforms;
    this.domain = domain; // {min:[], size:[]}
    this.group = new THREE.Group();
    this.meshes = {};
    const { size } = domain;
    const defs = {
      XY: [size[0], size[1], (m) => {}],
      XZ: [size[0], size[2], (m) => { m.rotation.x = -Math.PI / 2; }],
      YZ: [size[2], size[1], (m) => { m.rotation.y = Math.PI / 2; }],
    };
    this.opacity = { value: 0.92 };
    for (const [k, [w, h, rot]] of Object.entries(defs)) {
      const mat = new THREE.ShaderMaterial({
        vertexShader: SLICE_VERT, fragmentShader: SLICE_FRAG,
        uniforms: { ...uniforms, uOpacity: this.opacity },
        side: THREE.DoubleSide, transparent: true,
      });
      const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h, 1, 1), mat);
      rot(m);
      m.renderOrder = 1;
      m.name = k;
      this.meshes[k] = m;
      this.group.add(m);
    }
  }
  setPosition(k, f) {
    const { min, size } = this.domain;
    const c = [min[0] + size[0] / 2, min[1] + size[1] / 2, min[2] + size[2] / 2];
    const m = this.meshes[k];
    m.position.set(c[0], c[1], c[2]);
    if (k === 'XY') m.position.z = min[2] + f * size[2];
    if (k === 'XZ') m.position.y = min[1] + f * size[1];
    if (k === 'YZ') m.position.x = min[0] + f * size[0];
  }
  setOpacity(o) {
    this.opacity.value = o;
    for (const m of Object.values(this.meshes)) { m.material.depthWrite = o > 0.99; }
  }
}

// ---------- 体渲染 ----------
const VOL_VERT = /* glsl */`
varying vec3 vWorld;
void main() {
  vec4 w = modelMatrix * vec4(position, 1.0);
  vWorld = w.xyz;
  gl_Position = projectionMatrix * viewMatrix * w;
}`;
const VOL_FRAG = FIELD_GLSL + /* glsl */`
uniform int uMode;
uniform float uDensity;
uniform vec3 uBoxMin; uniform vec3 uBoxMax;
varying vec3 vWorld;
float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
void main() {
  vec3 ro = cameraPosition;
  vec3 rd = normalize(vWorld - ro);
  vec3 inv = 1.0 / rd;
  vec3 t0 = (uBoxMin - ro) * inv, t1 = (uBoxMax - ro) * inv;
  vec3 tmin = min(t0, t1), tmax = max(t0, t1);
  float tn = max(max(max(tmin.x, tmin.y), tmin.z), 0.0);
  float tf = min(min(tmax.x, tmax.y), tmax.z);
  if (tf <= tn) discard;
  const int STEPS = 180;
  float dt = (tf - tn) / float(STEPS);
  float t = tn + dt * hash(gl_FragCoord.xy);
  vec3 acc = vec3(0.0); float A = 0.0;
  for (int i = 0; i < STEPS; i++) {
    vec3 p = ro + rd * t;
    vec3 g = (p - uMin) / uH;
    if (isSolid(g)) break;
    float v = clamp(norm01(fieldValue(g)), 0.0, 1.0);
    float a;
    if (uMode == 0) a = smoothstep(0.25, 1.0, v);
    else if (uMode == 1) a = smoothstep(0.75, 0.0, v);
    else a = smoothstep(0.35, 1.0, abs(2.0 * v - 1.0));
    a = 1.0 - exp(-a * a * uDensity * dt / uH * 0.6);
    acc += (1.0 - A) * a * lut(v);
    A += (1.0 - A) * a;
    if (A > 0.97) break;
    t += dt;
  }
  if (A < 0.004) discard;
  gl_FragColor = vec4(acc / A, A);
}`;

export class Volume {
  constructor(uniforms, domain) {
    const { min, size } = domain;
    this.mode = { value: 0 };
    this.density = { value: 1.2 };
    const max = min.map((v, i) => v + size[i]);
    this.mesh = new THREE.Mesh(
      new THREE.BoxGeometry(size[0], size[1], size[2]),
      new THREE.ShaderMaterial({
        vertexShader: VOL_VERT, fragmentShader: VOL_FRAG,
        uniforms: {
          ...uniforms, uMode: this.mode, uDensity: this.density,
          uBoxMin: { value: new THREE.Vector3(...min) }, uBoxMax: { value: new THREE.Vector3(...max) },
        },
        side: THREE.BackSide, transparent: true, depthWrite: false, depthTest: false,
      }),
    );
    this.mesh.position.set(min[0] + size[0] / 2, min[1] + size[1] / 2, min[2] + size[2] / 2);
    this.mesh.renderOrder = 2;
    this.mesh.frustumCulled = false;
  }
}

// ---------- 体素显示（表面体素） ----------
export function buildVoxelMesh(mask, grid) {
  const { nx, ny, nz, min, h } = grid;
  const surf = [];
  const S = (i, j, k) => (i < 0 || j < 0 || k < 0 || i >= nx || j >= ny || k >= nz) ? 0 : mask[i + nx * (j + ny * k)];
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    if (!S(i, j, k)) continue;
    if (!S(i - 1, j, k) || !S(i + 1, j, k) || !S(i, j - 1, k) || !S(i, j + 1, k) || !S(i, j, k - 1) || !S(i, j, k + 1)) surf.push(i, j, k);
  }
  const n = surf.length / 3;
  const mesh = new THREE.InstancedMesh(
    new THREE.BoxGeometry(h * 0.96, h * 0.96, h * 0.96),
    new THREE.MeshStandardMaterial({ color: 0x5aa9ff, roughness: 0.6, transparent: true, opacity: 0.85 }),
    Math.max(n, 1),
  );
  const m = new THREE.Matrix4();
  for (let q = 0; q < n; q++) {
    m.makeTranslation(min[0] + (surf[q * 3] + 0.5) * h, min[1] + (surf[q * 3 + 1] + 0.5) * h, min[2] + (surf[q * 3 + 2] + 0.5) * h);
    mesh.setMatrixAt(q, m);
  }
  mesh.count = n;
  mesh.instanceMatrix.needsUpdate = true;
  return mesh;
}
