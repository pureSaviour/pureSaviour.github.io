// GPU 三维格子玻尔兹曼求解器：D3Q19，BGK + Smagorinsky 大涡模拟，
// 半步反弹无滑移壁面，速度入口 / 零梯度出口 + 出口海绵层，远场侧边界。
// 三维网格以 z 切片平铺成二维浮点纹理（图集），在片元着色器里逐格点完成"迁移+碰撞"。
import * as THREE from 'three';
import { makeAtlas } from './voxelize.js';

export const C = [
  [0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
  [1, 1, 0], [-1, -1, 0], [1, -1, 0], [-1, 1, 0], [1, 0, 1], [-1, 0, -1], [1, 0, -1], [-1, 0, 1],
  [0, 1, 1], [0, -1, -1], [0, 1, -1], [0, -1, 1],
];
export const W = C.map((_, i) => (i === 0 ? 1 / 3 : i <= 6 ? 1 / 18 : 1 / 36));
const OPP = C.map((_, i) => (i === 0 ? 0 : i % 2 === 1 ? i + 1 : i - 1));
const CH = 'xyzw';
const fl = (x) => (Number.isInteger(x) ? x.toFixed(1) : String(x));

const VERT = /* glsl */`
in vec3 position;
void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }`;

function header(nx, ny, nz, tx) {
  return /* glsl */`
precision highp float;
precision highp int;
precision highp sampler2D;
const int NX = ${nx};
const int NY = ${ny};
const int NZ = ${nz};
const int TX = ${tx};
ivec2 atlasUV(ivec3 q) { return ivec2(q.x + (q.z % TX) * NX, q.y + (q.z / TX) * NY); }
`;
}

function cuExpr(c, v) {
  const t = [];
  ['x', 'y', 'z'].forEach((a, k) => {
    if (c[k] === 1) t.push(`${v}.${a}`);
    else if (c[k] === -1) t.push(`-${v}.${a}`);
  });
  return t.length ? `(${t.join('+')})` : '0.0';
}

/**
 * 生成迁移-碰撞着色器。
 * outputs: 要写出的槽位列表，0..4 = 分布函数纹理，5 = 宏观量 (rho, ux, uy, uz)
 */
function stepShader(dims, outputs, init) {
  const { nx, ny, nz, tx } = dims;
  let s = header(nx, ny, nz, tx);
  s += `
uniform sampler2D f0; uniform sampler2D f1; uniform sampler2D f2; uniform sampler2D f3; uniform sampler2D f4;
uniform sampler2D mask;
uniform float feqIn[19];
uniform vec3 uIn;
uniform float tau0;
uniform float cs2;
uniform float sponge;
uniform bool ground;
`;
  outputs.forEach((o, k) => { s += `layout(location = ${k}) out vec4 o${k};\n`; });
  s += `
void main() {
  ivec2 fc = ivec2(gl_FragCoord.xy);
  int tx = fc.x / NX; int ty = fc.y / NY;
  ivec3 p = ivec3(fc.x - tx * NX, fc.y - ty * NY, ty * TX + tx);
  float g[19];
  float rho = 1.0; vec3 u = vec3(0.0);
  bool solid = texelFetch(mask, fc, 0).r > 0.5;
`;
  if (init) {
    s += `  u = solid ? vec3(0.0) : uIn;\n  float usq = 1.5 * dot(u, u);\n`;
    for (let i = 0; i < 19; i++) {
      s += `  { float cu = ${cuExpr(C[i], 'u')}; g[${i}] = ${fl(W[i])} * (1.0 + 3.0 * cu + 4.5 * cu * cu - usq); }\n`;
    }
  } else {
    s += `  if (p.z >= NZ || solid) {\n`;
    for (let i = 0; i < 19; i++) s += `    g[${i}] = ${fl(W[i])};\n`;
    s += `  } else {
    vec4 s0 = texelFetch(f0, fc, 0); vec4 s1 = texelFetch(f1, fc, 0); vec4 s2 = texelFetch(f2, fc, 0);
    vec4 s3 = texelFetch(f3, fc, 0); vec4 s4 = texelFetch(f4, fc, 0);
    float f[19];
    f[0] = s0.x;
`;
    for (let i = 1; i < 19; i++) {
      const c = C[i];
      const o = OPP[i];
      const self = `s${o >> 2}.${CH[o & 3]}`;
      s += `    { ivec3 q = p - ivec3(${c[0]}, ${c[1]}, ${c[2]});
      if (q.x < 0) f[${i}] = feqIn[${i}];
      else if (q.y < 0) f[${i}] = ground ? ${self} : feqIn[${i}];
      else if (q.y >= NY || q.z < 0 || q.z >= NZ) f[${i}] = feqIn[${i}];
      else { q.x = min(q.x, NX - 1); ivec2 uv = atlasUV(q);
        f[${i}] = texelFetch(mask, uv, 0).r > 0.5 ? ${self} : texelFetch(f${i >> 2}, uv, 0).${CH[i & 3]}; } }
`;
    }
    // 宏观量
    s += `    rho = 0.0;\n`;
    for (let i = 0; i < 19; i++) s += `    rho += f[${i}];\n`;
    const mom = ['x', 'y', 'z'].map((a, k) => {
      const t = [];
      for (let i = 1; i < 19; i++) if (C[i][k] !== 0) t.push(`${C[i][k] > 0 ? '+' : '-'}f[${i}]`);
      return t.join('');
    });
    s += `    vec3 m = vec3(${mom.join(', ')});
    bool bad = !(rho > 0.2 && rho < 4.0);
    if (bad) { rho = 1.0; m = uIn;\n`;
    for (let i = 0; i < 19; i++) s += `      f[${i}] = feqIn[${i}];\n`;
    s += `    }
    u = m / rho;
    float un = length(u);
    vec3 ue = un > 0.35 ? u * (0.35 / un) : u;
    float usq = 1.5 * dot(ue, ue);
    float fe[19];
`;
    for (let i = 0; i < 19; i++) {
      s += `    { float cu = ${cuExpr(C[i], 'ue')}; fe[${i}] = ${fl(W[i])} * rho * (1.0 + 3.0 * cu + 4.5 * cu * cu - usq); }\n`;
    }
    // 非平衡应力张量
    const comps = { xx: [0, 0], yy: [1, 1], zz: [2, 2], xy: [0, 1], xz: [0, 2], yz: [1, 2] };
    s += `    float d[19];\n`;
    for (let i = 0; i < 19; i++) s += `    d[${i}] = f[${i}] - fe[${i}];\n`;
    for (const [nm, [a, b]] of Object.entries(comps)) {
      const t = [];
      for (let i = 1; i < 19; i++) {
        const v = C[i][a] * C[i][b];
        if (v !== 0) t.push(`${v > 0 ? '+' : '-'}d[${i}]`);
      }
      s += `    float p${nm} = ${t.join('')};\n`;
    }
    s += `    float Q = pxx * pxx + pyy * pyy + pzz * pzz + 2.0 * (pxy * pxy + pxz * pxz + pyz * pyz);
    float tb = tau0 + sponge * smoothstep(float(NX) * 0.8, float(NX), float(p.x));
    float tau = 0.5 * (tb + sqrt(tb * tb + 25.4558441 * cs2 * sqrt(Q) / rho));
    float om = 1.0 / tau;
`;
    for (let i = 0; i < 19; i++) s += `    g[${i}] = f[${i}] - om * d[${i}];\n`;
    s += `  }\n`;
  }
  // 输出
  outputs.forEach((slot, k) => {
    if (slot < 4) s += `  o${k} = vec4(g[${slot * 4}], g[${slot * 4 + 1}], g[${slot * 4 + 2}], g[${slot * 4 + 3}]);\n`;
    else if (slot === 4) s += `  o${k} = vec4(g[16], g[17], g[18], 0.0);\n`;
    else s += `  o${k} = (solid || p.z >= NZ) ? vec4(1.0, 0.0, 0.0, 0.0) : vec4(rho, u);\n`;
  });
  s += `}\n`;
  return s;
}

function derivedShader(dims) {
  const { nx, ny, nz, tx } = dims;
  return header(nx, ny, nz, tx) + /* glsl */`
uniform sampler2D macro;
uniform sampler2D mask;
layout(location = 0) out vec4 o0;
vec3 U(ivec3 q) { q = clamp(q, ivec3(0), ivec3(NX - 1, NY - 1, NZ - 1)); return texelFetch(macro, atlasUV(q), 0).yzw; }
void main() {
  ivec2 fc = ivec2(gl_FragCoord.xy);
  int tx = fc.x / NX; int ty = fc.y / NY;
  ivec3 p = ivec3(fc.x - tx * NX, fc.y - ty * NY, ty * TX + tx);
  if (p.z >= NZ || texelFetch(mask, fc, 0).r > 0.5) { o0 = vec4(0.0); return; }
  float hx = (p.x == 0 || p.x == NX - 1) ? 1.0 : 0.5;
  float hy = (p.y == 0 || p.y == NY - 1) ? 1.0 : 0.5;
  float hz = (p.z == 0 || p.z == NZ - 1) ? 1.0 : 0.5;
  vec3 dx = (U(p + ivec3(1, 0, 0)) - U(p - ivec3(1, 0, 0))) * hx;
  vec3 dy = (U(p + ivec3(0, 1, 0)) - U(p - ivec3(0, 1, 0))) * hy;
  vec3 dz = (U(p + ivec3(0, 0, 1)) - U(p - ivec3(0, 0, 1))) * hz;
  // G[a][b] = du_a/dx_b ; dx = (dux/dx, duy/dx, duz/dx)
  vec3 w = vec3(dy.z - dz.y, dz.x - dx.z, dx.y - dy.x);
  float q = -0.5 * (dx.x * dx.x + dy.y * dy.y + dz.z * dz.z + 2.0 * (dy.x * dx.y + dz.x * dx.z + dz.y * dy.z));
  o0 = vec4(w, q);
}`;
}

function downsampleShader(dims, dst) {
  const { nx, ny, nz, tx } = dims;
  return header(nx, ny, nz, tx) + /* glsl */`
uniform sampler2D macro;
uniform vec3 scale;   // 目标格子→源格子坐标比例
layout(location = 0) out vec4 o0;
const int DNX = ${dst.nx}; const int DNY = ${dst.ny}; const int DNZ = ${dst.nz}; const int DTX = ${dst.tilesX};
vec4 M(ivec3 q) { q = clamp(q, ivec3(0), ivec3(NX - 1, NY - 1, NZ - 1)); return texelFetch(macro, atlasUV(q), 0); }
void main() {
  ivec2 fc = ivec2(gl_FragCoord.xy);
  int tx = fc.x / DNX; int ty = fc.y / DNY;
  ivec3 p = ivec3(fc.x - tx * DNX, fc.y - ty * DNY, ty * DTX + tx);
  if (p.z >= DNZ) { o0 = vec4(0.0); return; }
  vec3 g = (vec3(p) + 0.5) * scale - 0.5;
  ivec3 i0 = ivec3(floor(g)); vec3 t = g - vec3(i0);
  vec4 a = mix(mix(M(i0), M(i0 + ivec3(1, 0, 0)), t.x), mix(M(i0 + ivec3(0, 1, 0)), M(i0 + ivec3(1, 1, 0)), t.x), t.y);
  vec4 b = mix(mix(M(i0 + ivec3(0, 0, 1)), M(i0 + ivec3(1, 0, 1)), t.x), mix(M(i0 + ivec3(0, 1, 1)), M(i0 + ivec3(1, 1, 1)), t.x), t.y);
  o0 = mix(a, b, t.z).yzwx; // 输出 (ux, uy, uz, rho)
}`;
}

export class LBMSolver {
  constructor(renderer, nx, ny, nz) {
    this.renderer = renderer;
    this.nx = nx; this.ny = ny; this.nz = nz;
    this.atlas = makeAtlas(nx, ny, nz);
    const { width: AW, height: AH, tilesX } = this.atlas;
    this.dims = { nx, ny, nz, tx: tilesX };
    const gl = renderer.getContext();
    if (!renderer.extensions.has('EXT_color_buffer_float')) throw new Error('当前浏览器/显卡不支持渲染到浮点纹理 (EXT_color_buffer_float)，无法运行 GPU 求解器。');
    const maxDB = Math.min(gl.getParameter(gl.MAX_DRAW_BUFFERS), gl.getParameter(gl.MAX_COLOR_ATTACHMENTS));
    this.single = maxDB >= 6;
    this.floatLinear = renderer.extensions.has('OES_texture_float_linear');
    const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    if (AW > maxTex || AH > maxTex) throw new Error(`网格图集 ${AW}×${AH} 超过显卡最大纹理尺寸 ${maxTex}`);

    const opts = {
      type: THREE.FloatType, format: THREE.RGBAFormat, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
      depthBuffer: false, stencilBuffer: false, generateMipmaps: false,
    };
    const linearize = (t) => { if (this.floatLinear) { t.minFilter = THREE.LinearFilter; t.magFilter = THREE.LinearFilter; } };
    if (this.single) {
      this.rt = [0, 1].map(() => new THREE.WebGLRenderTarget(AW, AH, { ...opts, count: 6 }));
      this.rt.forEach((r) => linearize(r.textures[5]));
    } else {
      this.rtA = [0, 1].map(() => new THREE.WebGLRenderTarget(AW, AH, { ...opts, count: 4 }));
      this.rtB = [0, 1].map(() => new THREE.WebGLRenderTarget(AW, AH, { ...opts, count: 2 }));
      this.rtB.forEach((r) => linearize(r.textures[1]));
    }
    this.rtDerived = new THREE.WebGLRenderTarget(AW, AH, { ...opts, count: 1 });
    linearize(this.rtDerived.texture);

    this.maskData = new Uint8Array(AW * AH);
    this.maskTex = new THREE.DataTexture(this.maskData, AW, AH, THREE.RedFormat, THREE.UnsignedByteType);
    this.maskTex.minFilter = this.maskTex.magFilter = THREE.NearestFilter;
    this.maskTex.unpackAlignment = 1;
    this.maskTex.needsUpdate = true;

    this.uniforms = {
      f0: { value: null }, f1: { value: null }, f2: { value: null }, f3: { value: null }, f4: { value: null },
      mask: { value: this.maskTex },
      feqIn: { value: new Float32Array(19) },
      uIn: { value: new THREE.Vector3(0.08, 0, 0) },
      tau0: { value: 0.52 },
      cs2: { value: 0.16 * 0.16 },
      sponge: { value: 0.8 },
      ground: { value: false },
    };
    const mk = (frag) => new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3, vertexShader: VERT, fragmentShader: frag, uniforms: this.uniforms,
      depthTest: false, depthWrite: false,
    });
    if (this.single) {
      this.matStep = [mk(stepShader(this.dims, [0, 1, 2, 3, 4, 5], false))];
      this.matInit = [mk(stepShader(this.dims, [0, 1, 2, 3, 4, 5], true))];
    } else {
      this.matStep = [mk(stepShader(this.dims, [0, 1, 2, 3], false)), mk(stepShader(this.dims, [4, 5], false))];
      this.matInit = [mk(stepShader(this.dims, [0, 1, 2, 3], true)), mk(stepShader(this.dims, [4, 5], true))];
    }
    this.derivedUniforms = { macro: { value: null }, mask: { value: this.maskTex } };
    this.matDerived = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3, vertexShader: VERT, fragmentShader: derivedShader(this.dims),
      uniforms: this.derivedUniforms, depthTest: false, depthWrite: false,
    });

    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.matStep[0]);
    this.quad.frustumCulled = false;
    this.scene = new THREE.Scene();
    this.scene.add(this.quad);
    this.cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.cur = 0;
    this.steps = 0;
    this.downsamplers = new Map();
  }

  fTextures(k) {
    return this.single ? this.rt[k].textures.slice(0, 5) : [...this.rtA[k].textures, this.rtB[k].textures[0]];
  }
  get macroTexture() { return this.single ? this.rt[this.cur].textures[5] : this.rtB[this.cur].textures[1]; }
  get derivedTexture() { return this.rtDerived.texture; }

  setMask(atlasBytes) {
    this.maskData.set(atlasBytes);
    this.maskTex.needsUpdate = true;
  }

  /** uIn：格子单位入口速度；tau0：分子粘性对应松弛时间；cs：Smagorinsky 常数 */
  setParams({ uIn, tau0, cs, ground }) {
    if (uIn) {
      this.uniforms.uIn.value.copy(uIn);
      const u = uIn; const usq = 1.5 * u.lengthSq();
      for (let i = 0; i < 19; i++) {
        const cu = C[i][0] * u.x + C[i][1] * u.y + C[i][2] * u.z;
        this.uniforms.feqIn.value[i] = W[i] * (1 + 3 * cu + 4.5 * cu * cu - usq);
      }
    }
    if (tau0 !== undefined) this.uniforms.tau0.value = tau0;
    if (cs !== undefined) this.uniforms.cs2.value = cs * cs;
    if (ground !== undefined) this.uniforms.ground.value = ground;
  }

  _run(mats, k) {
    const r = this.renderer;
    const tex = this.fTextures(this.cur);
    for (let i = 0; i < 5; i++) this.uniforms['f' + i].value = tex[i];
    const targets = this.single ? [this.rt[k]] : [this.rtA[k], this.rtB[k]];
    for (let j = 0; j < mats.length; j++) {
      this.quad.material = mats[j];
      r.setRenderTarget(targets[j]);
      r.render(this.scene, this.cam);
    }
  }

  _withState(fn) {
    const r = this.renderer;
    const prevRT = r.getRenderTarget();
    const prevClear = r.autoClear;
    const prevXR = r.xr.enabled;
    r.autoClear = false;
    r.xr.enabled = false;
    try { return fn(); } finally {
      r.setRenderTarget(prevRT);
      r.autoClear = prevClear;
      r.xr.enabled = prevXR;
    }
  }

  reset() {
    this._withState(() => {
      // 两个缓冲都初始化
      for (const k of [1, 0]) { this._run(this.matInit, k); }
      this.cur = 0;
    });
    this.steps = 0;
  }

  step(n = 1) {
    this._withState(() => {
      for (let s = 0; s < n; s++) {
        const nxt = 1 - this.cur;
        this._run(this.matStep, nxt);
        this.cur = nxt;
      }
    });
    this.steps += n;
  }

  computeDerived() {
    this._withState(() => {
      this.derivedUniforms.macro.value = this.macroTexture;
      this.quad.material = this.matDerived;
      this.renderer.setRenderTarget(this.rtDerived);
      this.renderer.render(this.scene, this.cam);
    });
  }

  /** 把速度/密度场重采样到另一套（较粗的）网格并读回 CPU：返回 Float32Array(nx*ny*nz*4) = (ux,uy,uz,rho) */
  readback(dst) {
    const key = `${dst.nx}x${dst.ny}x${dst.nz}`;
    let ds = this.downsamplers.get(key);
    if (!ds) {
      const atlas = makeAtlas(dst.nx, dst.ny, dst.nz);
      const uniforms = { macro: { value: null }, scale: { value: new THREE.Vector3(this.nx / dst.nx, this.ny / dst.ny, this.nz / dst.nz) } };
      ds = {
        atlas,
        uniforms,
        mat: new THREE.RawShaderMaterial({
          glslVersion: THREE.GLSL3, vertexShader: VERT, fragmentShader: downsampleShader(this.dims, { ...dst, tilesX: atlas.tilesX }),
          uniforms, depthTest: false, depthWrite: false,
        }),
        rt: new THREE.WebGLRenderTarget(atlas.width, atlas.height, {
          type: THREE.FloatType, format: THREE.RGBAFormat, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
          depthBuffer: false, stencilBuffer: false, generateMipmaps: false,
        }),
        buf: new Float32Array(atlas.width * atlas.height * 4),
        out: new Float32Array(dst.nx * dst.ny * dst.nz * 4),
      };
      this.downsamplers.set(key, ds);
    }
    this._withState(() => {
      ds.uniforms.macro.value = this.macroTexture;
      this.quad.material = ds.mat;
      this.renderer.setRenderTarget(ds.rt);
      this.renderer.render(this.scene, this.cam);
      this.renderer.readRenderTargetPixels(ds.rt, 0, 0, ds.atlas.width, ds.atlas.height, ds.buf);
    });
    const { nx, ny, nz } = dst;
    const A = ds.atlas;
    for (let z = 0; z < nz; z++) {
      const ox = (z % A.tilesX) * nx, oy = Math.floor(z / A.tilesX) * ny;
      for (let y = 0; y < ny; y++) {
        const srcRow = ((oy + y) * A.width + ox) * 4;
        const dstRow = (nx * (y + ny * z)) * 4;
        ds.out.set(ds.buf.subarray(srcRow, srcRow + nx * 4), dstRow);
      }
    }
    return ds.out;
  }

  dispose() {
    const rts = this.single ? this.rt : [...this.rtA, ...this.rtB];
    rts.forEach((r) => r.dispose());
    this.rtDerived.dispose();
    this.maskTex.dispose();
    [...this.matStep, ...this.matInit, this.matDerived].forEach((m) => m.dispose());
    this.downsamplers.forEach((d) => { d.rt.dispose(); d.mat.dispose(); });
    this.quad.geometry.dispose();
  }
}
