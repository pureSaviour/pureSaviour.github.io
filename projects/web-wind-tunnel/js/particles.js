// 示踪粒子 + 拖尾。轨迹缓冲按"时间槽"分块存放，每帧只上传最新一槽。
import * as THREE from 'three';

const VERT = /* glsl */`
attribute float aVal;
attribute float aSlot;
uniform float uHead;
uniform float uSlots;
varying float vVal;
varying float vAlpha;
void main() {
  vVal = aVal;
  float age = mod(uHead - aSlot + uSlots, uSlots) / uSlots;
  vAlpha = 1.0 - age;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;
const FRAG = /* glsl */`
uniform sampler2D uLut;
uniform float uOpacity;
varying float vVal;
varying float vAlpha;
void main() {
  vec3 c = texture2D(uLut, vec2(clamp(vVal, 0.0, 1.0) * 0.996 + 0.002, 0.5)).rgb;
  gl_FragColor = vec4(c, pow(vAlpha, 1.3) * uOpacity);
}`;

export class Particles {
  constructor(lut) {
    this.material = new THREE.ShaderMaterial({
      vertexShader: VERT, fragmentShader: FRAG,
      uniforms: { uHead: { value: 0 }, uSlots: { value: 1 }, uLut: { value: lut }, uOpacity: { value: 0.9 } },
      transparent: true, depthWrite: false,
    });
    this.mesh = new THREE.LineSegments(new THREE.BufferGeometry(), this.material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 3;
    this.count = 0;
    this.trail = 0;
    this.head = 0;
    this.focus = null; // {y0,y1,z0,z1}
    this.bounds = null; // {min, max}
    this.maxAge = 25;
    this._v = new Float32Array(4);
  }

  configure(count, trail, bounds) {
    this.bounds = bounds;
    if (count === this.count && trail === this.trail) return;
    this.count = count; this.trail = trail;
    const S = trail - 1;
    this.slots = S;
    const nv = count * S * 2;
    this.posArr = new Float32Array(nv * 3);
    this.valArr = new Float32Array(nv);
    const slotArr = new Float32Array(nv);
    for (let s = 0; s < S; s++) slotArr.fill(s, s * count * 2, (s + 1) * count * 2);
    const geo = new THREE.BufferGeometry();
    this.posAttr = new THREE.BufferAttribute(this.posArr, 3).setUsage(THREE.DynamicDrawUsage);
    this.valAttr = new THREE.BufferAttribute(this.valArr, 1).setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('position', this.posAttr);
    geo.setAttribute('aVal', this.valAttr);
    geo.setAttribute('aSlot', new THREE.BufferAttribute(slotArr, 1));
    this.mesh.geometry.dispose();
    this.mesh.geometry = geo;
    this.material.uniforms.uSlots.value = S;
    this.p = new Float32Array(count * 3);
    this.age = new Float32Array(count);
    this.head = 0;
    for (let i = 0; i < count; i++) this.spawn(i, true);
    // 初始轨迹全部退化
    for (let s = 0; s < S; s++) for (let i = 0; i < count; i++) {
      const o = ((s * count + i) * 2) * 3;
      for (let v = 0; v < 2; v++) for (let c = 0; c < 3; c++) this.posArr[o + v * 3 + c] = this.p[i * 3 + c];
    }
    this.posAttr.needsUpdate = true;
  }

  spawn(i, anywhere) {
    const { min, max } = this.bounds;
    let x, y, z;
    if (anywhere) {
      x = min[0] + Math.random() * (max[0] - min[0]);
    } else {
      x = min[0] + Math.random() * 0.04;
    }
    if (this.focus && Math.random() < 0.8) {
      const f = this.focus;
      y = f.y0 + Math.random() * (f.y1 - f.y0);
      z = f.z0 + Math.random() * (f.z1 - f.z0);
    } else {
      y = min[1] + Math.random() * (max[1] - min[1]);
      z = min[2] + Math.random() * (max[2] - min[2]);
    }
    this.p[i * 3] = x; this.p[i * 3 + 1] = y; this.p[i * 3 + 2] = z;
    this.age[i] = anywhere ? Math.random() * this.maxAge * 0.5 : 0;
  }

  /** 三线性采样：返回 out = [vx, vy, vz, scalar]，并在 osc 模型下叠加涡脱落摆动 */
  sample(field, x, y, z, t, out) {
    const { nx, ny, nz, min, h, data, stride, scalar } = field;
    let gx = (x - min[0]) / h - 0.5, gy = (y - min[1]) / h - 0.5, gz = (z - min[2]) / h - 0.5;
    gx = Math.min(Math.max(gx, 0), nx - 1.001); gy = Math.min(Math.max(gy, 0), ny - 1.001); gz = Math.min(Math.max(gz, 0), nz - 1.001);
    const i = gx | 0, j = gy | 0, k = gz | 0;
    const fx = gx - i, fy = gy - j, fz = gz - k;
    let vx = 0, vy = 0, vz = 0, sc = 0, O = 0, D = 0;
    const sy = nx, sz = nx * ny;
    for (let c = 0; c < 8; c++) {
      const a = c & 1, b = (c >> 1) & 1, e = c >> 2;
      const w = (a ? fx : 1 - fx) * (b ? fy : 1 - fy) * (e ? fz : 1 - fz);
      const idx = i + a + sy * (j + b) + sz * (k + e);
      const o = idx * stride;
      vx += w * data[o]; vy += w * data[o + 1]; vz += w * data[o + 2];
      sc += w * scalar[idx];
      if (field.osc) { O += w * data[o + 3]; D += w * data[o + 4]; }
    }
    if (field.osc && O > 1e-4) {
      const os = field.osc;
      const ph = os.omega * t - os.k * D;
      const s1 = os.amp * O * Math.sin(ph), s2 = os.amp * 0.35 * O * Math.cos(ph * 1.0 + 0.7);
      vx += s1 * os.e1[0] + s2 * os.e2[0];
      vy += s1 * os.e1[1] + s2 * os.e2[1];
      vz += s1 * os.e1[2] + s2 * os.e2[2];
    }
    out[0] = vx; out[1] = vy; out[2] = vz; out[3] = sc;
  }

  isSolid(field, x, y, z) {
    const { nx, ny, nz, min, h, solid } = field;
    const i = Math.floor((x - min[0]) / h), j = Math.floor((y - min[1]) / h), k = Math.floor((z - min[2]) / h);
    if (i < 0 || j < 0 || k < 0 || i >= nx || j >= ny || k >= nz) return false;
    return solid[i + nx * (j + ny * k)] === 1;
  }

  update(dt, field, t, speed, range) {
    if (!this.count || !field) return;
    const { min, max } = this.bounds;
    const v = this._v;
    const S = this.slots;
    const slot = this.head = (this.head + 1) % S;
    const base = slot * this.count * 2;
    const inv = 1 / Math.max(range[1] - range[0], 1e-12);
    const pos = this.p;
    for (let i = 0; i < this.count; i++) {
      const i3 = i * 3;
      const x0 = pos[i3], y0 = pos[i3 + 1], z0 = pos[i3 + 2];
      this.sample(field, x0, y0, z0, t, v);
      const hx = x0 + v[0] * speed * dt * 0.5, hy = y0 + v[1] * speed * dt * 0.5, hz = z0 + v[2] * speed * dt * 0.5;
      this.sample(field, hx, hy, hz, t + dt * 0.5, v);
      let x = x0 + v[0] * speed * dt, y = y0 + v[1] * speed * dt, z = z0 + v[2] * speed * dt;
      this.age[i] += dt;
      let reborn = false;
      if (x > max[0] || x < min[0] - 0.01 || y < min[1] || y > max[1] || z < min[2] || z > max[2] ||
          this.age[i] > this.maxAge || this.isSolid(field, x, y, z)) {
        this.spawn(i, false);
        x = pos[i3]; y = pos[i3 + 1]; z = pos[i3 + 2];
        reborn = true;
      } else {
        pos[i3] = x; pos[i3 + 1] = y; pos[i3 + 2] = z;
      }
      const o = (base + i * 2) * 3;
      const pa = this.posArr;
      if (reborn) { pa[o] = x; pa[o + 1] = y; pa[o + 2] = z; } else { pa[o] = x0; pa[o + 1] = y0; pa[o + 2] = z0; }
      pa[o + 3] = x; pa[o + 4] = y; pa[o + 5] = z;
      const val = (v[3] - range[0]) * inv;
      this.valArr[base + i * 2] = val;
      this.valArr[base + i * 2 + 1] = val;
    }
    this.posAttr.clearUpdateRanges();
    this.posAttr.addUpdateRange(base * 3, this.count * 2 * 3);
    this.posAttr.needsUpdate = true;
    this.valAttr.clearUpdateRanges();
    this.valAttr.addUpdateRange(base, this.count * 2);
    this.valAttr.needsUpdate = true;
    this.material.uniforms.uHead.value = slot;
  }
}
