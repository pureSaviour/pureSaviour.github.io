import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { createNaiwa, createSphere, loadModelFile, normalizeModel } from './model.js';
import { voxelize, transformTris, maskToAtlas } from './voxelize.js';
import { LBMSolver } from './lbm.js';
import { PreviewFlow } from './previewFlow.js';
import { Particles } from './particles.js';
import { createLut, fillLut, drawLegend, FIELD_UNIFORMS, Slices, Volume, buildVoxelMesh } from './visual.js';

const $ = (id) => document.getElementById(id);

// ---------------- 常量 / 状态 ----------------
const DOMAIN = { min: [-2, -1, -1], size: [4, 2, 2] };
DOMAIN.max = DOMAIN.min.map((v, i) => v + DOMAIN.size[i]);
const PG = { nx: 96, ny: 48, nz: 48, min: DOMAIN.min, h: DOMAIN.size[0] / 96 }; // 预览/读回网格
const U_LAT = 0.08;
const FIELDS = {
  speed: { idx: 0, name: '速度大小 |U|', unit: 'm/s', cmap: 'turbo', kind: 'pos' },
  ux: { idx: 1, name: '速度分量 Ux', unit: 'm/s', cmap: 'turbo', kind: 'range' },
  uy: { idx: 2, name: '速度分量 Uy', unit: 'm/s', cmap: 'coolwarm', kind: 'sym' },
  uz: { idx: 3, name: '速度分量 Uz', unit: 'm/s', cmap: 'coolwarm', kind: 'sym' },
  pressure: { idx: 4, name: '压力（表压）p', unit: 'Pa', cmap: 'coolwarm', kind: 'sym' },
  density: { idx: 5, name: '密度 ρ', unit: 'kg/m³', cmap: 'coolwarm', kind: 'symRho' },
  vorticity: { idx: 6, name: '涡量大小 |ω|', unit: '1/s', cmap: 'inferno', kind: 'pos' },
  qcrit: { idx: 7, name: 'Q 准则', unit: '1/s²', cmap: 'coolwarm', kind: 'sym' },
};

const state = {
  mode: 'preview',
  unit: null,
  modelName: '',
  pgMask: null,
  solverMask: null,
  solverGrid: null,
  paused: false,
  range: [0, 1],
  rangeInit: false,
  phys: null,
  solverField: null,
  lastReadback: 0,
  simTime: 0,
  lastStepsT: performance.now(),
  lastSteps: 0,
  mlups: 0,
  residual: NaN,
  prevSpeed: null,
};

// ---------------- three 基础 ----------------
const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setClearColor(0x1c1e22, 1);
$('viewport').prepend(renderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(42, 1, 0.01, 100);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.screenSpacePanning = true;
function fitViewport() {
  const vp = $('viewport');
  const w = Math.max(vp.clientWidth, 1), h = Math.max(vp.clientHeight, 1);
  renderer.setSize(w, h);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
fitViewport();
function resetCamera() {
  camera.position.set(0.9, 1.35, 4.9);
  controls.target.set(-0.1, -0.15, 0);
  controls.update();
}
resetCamera();

scene.add(new THREE.HemisphereLight(0xffffff, 0x3a4050, 1.5));
const sun = new THREE.DirectionalLight(0xffffff, 2.2);
sun.position.set(-3, 5, 4);
scene.add(sun);
const fill = new THREE.DirectionalLight(0xbcd4ff, 0.7);
fill.position.set(4, 1, -3);
scene.add(fill);

// 计算域外框
const boxCenter = DOMAIN.min.map((v, i) => v + DOMAIN.size[i] / 2);
const domainBox = new THREE.LineSegments(
  new THREE.EdgesGeometry(new THREE.BoxGeometry(...DOMAIN.size)),
  new THREE.LineBasicMaterial({ color: 0x3d4a60 }),
);
domainBox.position.set(...boxCenter);
scene.add(domainBox);
const inletArrows = new THREE.Group();
scene.add(inletArrows);
const groundMesh = new THREE.Mesh(
  new THREE.PlaneGeometry(DOMAIN.size[0], DOMAIN.size[2]),
  new THREE.MeshStandardMaterial({ color: 0x2a3344, roughness: 0.9, transparent: true, opacity: 0.75, side: THREE.DoubleSide }),
);
groundMesh.rotation.x = -Math.PI / 2;
groundMesh.position.set(boxCenter[0], DOMAIN.min[1] - 0.002, boxCenter[2]);
scene.add(groundMesh);

const modelHolder = new THREE.Group();
scene.add(modelHolder);
let voxelMesh = null;

// 可视化
const lut = createLut();
const fieldUniforms = FIELD_UNIFORMS();
fieldUniforms.uLut.value = lut;
const slices = new Slices(fieldUniforms, DOMAIN);
slices.group.visible = false;
scene.add(slices.group);
const volume = new Volume(fieldUniforms, DOMAIN);
volume.mesh.visible = false;
scene.add(volume.mesh);
const particles = new Particles(lut);
scene.add(particles.mesh);

const preview = new PreviewFlow(PG);
let previewField = null;
let solver = null;

// ---------------- 工具 ----------------
function showError(msg) {
  const e = $('error');
  e.textContent = msg;
  e.hidden = false;
  setTimeout(() => { e.hidden = true; }, 9000);
}
function setBusy(msg) {
  $('busy').textContent = msg || '';
  $('busy').hidden = !msg;
}
function fmt(v, span) {
  if (!isFinite(v)) return '—';
  const s = Math.abs(span) > 0 ? span : Math.abs(v) || 1;
  if (Math.abs(v) >= 1e5 || (s < 1e-6 && Math.abs(v) < 1e-3)) return v.toExponential(2);
  const dec = Math.min(8, Math.max(0, 2 - Math.floor(Math.log10(s))));
  return v.toFixed(dec);
}
const num = (id) => parseFloat($(id).value);

// ---------------- 物理参数 ----------------
function computePhysics() {
  const U = Math.max(num('uInf') || 1, 1e-6);
  const rho0 = Math.max(num('rhoInf') || 1, 1e-6);
  const nu = Math.max(num('nu') || 1e-5, 1e-12);
  const c = Math.max(num('cSound') || 343, 1e-3);
  const H = Math.max(num('modelH') || 1, 1e-6);
  const res = parseInt($('resolution').value, 10);
  const ny = res / 2;
  const hW = DOMAIN.size[1] / ny;
  const sW = num('modelFrac') * DOMAIN.size[1];
  const Hlat = sW / hW;
  const Re = U * H / nu;
  const tauRaw = 3 * U_LAT * Hlat / Re + 0.5;
  const tau0 = Math.min(Math.max(tauRaw, 0.5 + 1e-5), 3.0);
  const hPhys = H / Hlat;
  const dt = hPhys * U_LAT / U;
  const p = THREE.MathUtils.degToRad(num('flowPitch') || 0), y = THREE.MathUtils.degToRad(num('flowYaw') || 0);
  const dir = [Math.cos(p) * Math.cos(y), Math.sin(p), Math.cos(p) * Math.sin(y)];
  return {
    U, rho0, nu, c, H, res, nx: res, ny, nz: ny, hW, sW, Hlat, Re, tau0, tauRaw, hPhys, dt, dir,
    mPerW: H / sW, ground: $('ground').checked, cs: Math.max(0, num('cSmag') || 0),
  };
}

function applyPhysics() {
  const ph = state.phys = computePhysics();
  const velScale = ph.U / U_LAT;
  fieldUniforms.uVel.value = velScale;
  fieldUniforms.uP.value = ph.rho0 * velScale * velScale;
  fieldUniforms.uRho0.value = ph.rho0;
  fieldUniforms.uC2inv.value = 1 / (ph.c * ph.c);
  fieldUniforms.uVort.value = velScale / ph.hPhys;
  fieldUniforms.uQ.value = (velScale / ph.hPhys) ** 2;
  if (solver) {
    solver.setParams({
      uIn: new THREE.Vector3(...ph.dir).multiplyScalar(U_LAT), tau0: ph.tau0, cs: ph.cs, ground: ph.ground,
    });
  }
  groundMesh.visible = ph.ground;
  // 入口箭头
  inletArrows.clear();
  const d = new THREE.Vector3(...ph.dir);
  for (const yy of [-0.6, 0, 0.6]) for (const zz of [-0.6, 0, 0.6]) {
    inletArrows.add(new THREE.ArrowHelper(d, new THREE.Vector3(DOMAIN.min[0] - 0.42, yy, zz), 0.32, 0x4fb3ff, 0.09, 0.06));
  }
}

// ---------------- 模型 / 体素化 ----------------
function placeModel() {
  const ph = state.phys;
  const s = ph.sW;
  modelHolder.scale.setScalar(s);
  modelHolder.rotation.set(0, THREE.MathUtils.degToRad(num('modelRot') || 0), 0);
  const x0 = DOMAIN.min[0] + DOMAIN.size[0] * 0.3;
  const yb = ph.ground ? DOMAIN.min[1] : -s / 2;
  modelHolder.position.set(x0, yb, 0);
  modelHolder.updateMatrixWorld(true);
}

function setModel(obj, zUp) {
  modelHolder.clear();
  const u = normalizeModel(obj, zUp);
  // 正面(+Z) 默认迎着来流 (-X)
  const facing = new THREE.Group();
  facing.rotation.y = -Math.PI / 2;
  facing.add(u.root);
  modelHolder.add(facing);
  facing.updateMatrixWorld(true);
  const m = new THREE.Matrix4().makeRotationY(-Math.PI / 2);
  u.tris = transformTris(u.tris, m);
  state.unit = u;
  state.modelName = obj.name || '模型';
  scheduleRebuild(0);
}

let rebuildTimer = null;
function scheduleRebuild(delay = 120) {
  clearTimeout(rebuildTimer);
  rebuildTimer = setTimeout(rebuild, delay);
}

function solverGridFor(ph) {
  return { nx: ph.nx, ny: ph.ny, nz: ph.nz, min: DOMAIN.min, h: ph.hW };
}

function rebuild() {
  if (!state.unit) return;
  applyPhysics();
  placeModel();
  const ph = state.phys;
  const t0 = performance.now();
  const worldTris = transformTris(state.unit.tris, modelHolder.matrixWorld);
  state.pgMask = voxelize(worldTris, PG);
  state.solverGrid = solverGridFor(ph);
  state.solverMask = voxelize(worldTris, state.solverGrid);
  if (solver) syncSolverGeometry();

  // 预览流场
  const box = new THREE.Box3().setFromObject(modelHolder, true);
  const sz = box.getSize(new THREE.Vector3());
  const d = new THREE.Vector3(...ph.dir);
  const perp = Math.max(Math.hypot(sz.x * d.z, sz.z * d.x), 0.3 * sz.y);
  preview.setup(state.pgMask, ph.dir, sz.y * 0.8);
  const e1 = new THREE.Vector3().crossVectors(d, new THREE.Vector3(0, 1, 0)).normalize();
  const e2 = new THREE.Vector3().crossVectors(e1, d).normalize();
  const visU = 0.55;
  const omega = 2 * Math.PI * 0.2 * visU / Math.max(perp, 0.05);
  previewField = {
    ...PG, data: preview.data, stride: 5, scalar: preview.scalar, solid: preview.solid,
    osc: { e1: e1.toArray(), e2: e2.toArray(), omega, k: omega / (0.85 * visU), amp: 0.55 },
  };
  particles.focus = {
    y0: Math.max(box.min.y - sz.y * 0.25, DOMAIN.min[1]), y1: Math.min(box.max.y + sz.y * 0.25, DOMAIN.max[1]),
    z0: Math.max(box.min.z - sz.z * 0.35, DOMAIN.min[2]), z1: Math.min(box.max.z + sz.z * 0.35, DOMAIN.max[2]),
  };
  if (state.solverField) state.solverField.solid = state.pgMask;

  // 体素显示
  if (voxelMesh) { scene.remove(voxelMesh); voxelMesh.geometry.dispose(); voxelMesh.material.dispose(); voxelMesh = null; }
  if ($('voxelOn').checked) { voxelMesh = buildVoxelMesh(state.solverMask, state.solverGrid); scene.add(voxelMesh); }

  let solidCount = 0;
  for (let i = 0; i < state.solverMask.length; i++) solidCount += state.solverMask[i];
  $('modelInfo').textContent =
    `${state.modelName} · ${state.unit.triCount.toLocaleString()} 三角形 · 固体格点 ${solidCount.toLocaleString()} · ` +
    `模型高 ≈ ${ph.Hlat.toFixed(1)} 格 · 体素化 ${(performance.now() - t0).toFixed(0)} ms`;
  state.rangeInit = false;
}

// ---------------- 求解器 ----------------
function syncSolverGeometry() {
  const g = state.solverGrid;
  if (!solver || !g || solver.nx !== g.nx) return;
  solver.setMask(maskToAtlas(state.solverMask, g, solver.atlas));
}

function ensureSolver() {
  const ph = state.phys;
  if (solver && solver.nx === ph.nx) return true;
  if (solver) { solver.dispose(); solver = null; }
  try {
    setBusy('编译 GPU 求解器着色器…');
    solver = new LBMSolver(renderer, ph.nx, ph.ny, ph.nz);
  } catch (err) {
    console.error(err);
    showError('GPU 求解器初始化失败：\n' + err.message);
    setBusy('');
    return false;
  }
  state.solverGrid = solverGridFor(ph);
  if (state.unit) {
    const worldTris = transformTris(state.unit.tris, modelHolder.matrixWorld);
    state.solverMask = voxelize(worldTris, state.solverGrid);
  }
  syncSolverGeometry();
  applyPhysics();
  solver.reset();
  state.simTime = 0;
  state.lastSteps = 0;
  state.solverField = null;
  state.prevSpeed = null;
  state.rangeInit = false;
  const A = solver.atlas;
  fieldUniforms.uMask.value = solver.maskTex;
  fieldUniforms.uN.value.set(ph.nx, ph.ny, ph.nz);
  fieldUniforms.uTX.value = A.tilesX;
  fieldUniforms.uAtlas.value.set(A.width, A.height);
  fieldUniforms.uMin.value.set(...DOMAIN.min);
  fieldUniforms.uH.value = ph.hW;
  setBusy('');
  return true;
}

/** 读回粗网格，生成粒子用的速度场与当前物理量标量场 */
function readbackField() {
  const ph = state.phys;
  const raw = solver.readback(PG);
  const n = PG.nx * PG.ny * PG.nz;
  let sf = state.solverField;
  if (!sf) {
    sf = state.solverField = {
      ...PG, data: new Float32Array(n * 4), stride: 4, scalar: new Float32Array(n), solid: state.pgMask, osc: null,
    };
  }
  const inv = 1 / U_LAT;
  const d = sf.data;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    d[o] = raw[o] * inv; d[o + 1] = raw[o + 1] * inv; d[o + 2] = raw[o + 2] * inv; d[o + 3] = raw[o + 3];
  }
  // 收敛残差：相对速度变化
  if (!state.prevSpeed) state.prevSpeed = new Float32Array(n);
  let num2 = 0, den2 = 0;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const s = Math.hypot(d[o], d[o + 1], d[o + 2]);
    num2 += (s - state.prevSpeed[i]) ** 2; den2 += s * s;
    state.prevSpeed[i] = s;
  }
  state.residual = Math.sqrt(num2 / Math.max(den2, 1e-12));
  computeScalar(sf, ph);
}

function computeScalar(sf, ph) {
  const f = FIELDS[state.mode];
  if (!f) return;
  const { nx, ny, nz } = PG;
  const d = sf.data, out = sf.scalar, solid = sf.solid;
  const U = ph.U;
  const pFac = ph.rho0 * (U / U_LAT) ** 2 / 3;
  const hc = PG.h * ph.mPerW;
  const sy = nx, sz = nx * ny;
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const idx = i + sy * j + sz * k;
    const o = idx * 4;
    let v = 0;
    switch (f.idx) {
      case 0: v = Math.hypot(d[o], d[o + 1], d[o + 2]) * U; break;
      case 1: v = d[o] * U; break;
      case 2: v = d[o + 1] * U; break;
      case 3: v = d[o + 2] * U; break;
      case 4: v = (d[o + 3] - 1) * pFac; break;
      case 5: v = ph.rho0 + (d[o + 3] - 1) * pFac / (ph.c * ph.c); break;
      default: {
        const G = (st, ii, nn, c) => {
          const lo = ii > 0 ? idx - st : idx, hi = ii < nn - 1 ? idx + st : idx;
          return (d[hi * 4 + c] - d[lo * 4 + c]) / ((hi - lo) / st) * U / hc;
        };
        const dxu = G(1, i, nx, 0), dxv = G(1, i, nx, 1), dxw = G(1, i, nx, 2);
        const dyu = G(sy, j, ny, 0), dyv = G(sy, j, ny, 1), dyw = G(sy, j, ny, 2);
        const dzu = G(sz, k, nz, 0), dzv = G(sz, k, nz, 1), dzw = G(sz, k, nz, 2);
        if (f.idx === 6) v = Math.hypot(dyw - dzv, dzu - dxw, dxv - dyu);
        else v = -0.5 * (dxu * dxu + dyv * dyv + dzw * dzw + 2 * (dyu * dxv + dzu * dxw + dzv * dyw));
      }
    }
    out[idx] = solid[idx] ? (f.kind === 'symRho' ? ph.rho0 : 0) : v;
  }
}

// ---------------- 色标 ----------------
function percentileRange(scalar, solid, kind, center) {
  const vals = [];
  for (let i = 0; i < scalar.length; i += 3) if (!solid[i]) vals.push(scalar[i]);
  if (!vals.length) return [0, 1];
  vals.sort((a, b) => a - b);
  const q = (p) => vals[Math.min(vals.length - 1, Math.max(0, Math.floor(p * (vals.length - 1))))];
  const lo = q(0.004), hi = q(0.996);
  if (kind === 'pos') return [0, Math.max(hi, 1e-12)];
  if (kind === 'range') return [lo, hi > lo ? hi : lo + 1e-9];
  if (kind === 'symRho') { const m = Math.max(Math.abs(lo - center), Math.abs(hi - center), 1e-12); return [center - m, center + m]; }
  const m = Math.max(Math.abs(lo), Math.abs(hi), 1e-12);
  return [-m, m];
}

function updateRange() {
  const ph = state.phys;
  let target;
  if (!$('autoRange').checked) {
    const a = num('rangeMin'), b = num('rangeMax');
    if (isFinite(a) && isFinite(b) && b > a) { state.range = [a, b]; return; }
  }
  if (state.mode === 'preview') {
    target = [0, 1.6 * ph.U];
  } else {
    const sf = state.solverField;
    if (!sf) return;
    const f = FIELDS[state.mode];
    target = percentileRange(sf.scalar, sf.solid, f.kind, ph.rho0);
    if (f.idx === 0) target[1] = Math.max(target[1], 1.5 * ph.U);
    if (f.idx === 6) target[1] *= 1.4;
    if (f.idx === 7) { target[0] *= 1.5; target[1] *= 1.5; }
  }
  if (!state.rangeInit) { state.range = target; state.rangeInit = true; } else {
    state.range = state.range.map((v, i) => v + (target[i] - v) * 0.35);
  }
  $('rangeMin').value = +state.range[0].toPrecision(5);
  $('rangeMax').value = +state.range[1].toPrecision(5);
}

let currentCmap = '';
function updateLegend() {
  const f = FIELDS[state.mode];
  const cm = $('colormap').value;
  if (cm !== currentCmap) { fillLut(lut, cm); drawLegend($('legendCanvas'), cm); currentCmap = cm; }
  const [a, b] = state.range;
  $('legend').hidden = false;
  $('legendTitle').textContent = f ? `${f.name}  [${f.unit}]` : '速度大小 |U|（近似模型）  [m/s]';
  const span = b - a;
  $('legendMin').textContent = fmt(a, span);
  $('legendMid').textContent = fmt((a + b) / 2, span);
  $('legendMax').textContent = fmt(b, span);
  fieldUniforms.uRange.value.set(a, b);
}

// ---------------- 模式 ----------------
function setMode(mode) {
  state.mode = mode;
  const isField = mode !== 'preview';
  document.body.classList.toggle('field', isField);
  if (isField) {
    if (!ensureSolver()) { $('viewMode').value = 'preview'; return setMode('preview'); }
    fieldUniforms.uField.value = FIELDS[mode].idx;
    $('colormap').value = FIELDS[mode].cmap;
    state.lastReadback = 0;
    $('modeHint').textContent = 'GPU 实时求解：D3Q19 格子玻尔兹曼 + Smagorinsky 大涡模拟。切片、体渲染和粒子都取自求解结果。';
  } else {
    $('colormap').value = 'turbo';
    $('modeHint').textContent = '近似模型：三维势流加经验尾迹，计算量小，用来看绕流的大致形状。选任一流场量即启动真实求解。';
  }
  state.rangeInit = false;
  if (isField && state.solverField) computeScalar(state.solverField, state.phys);
  updateRange();
  updateVisibility();
}

function updateVisibility() {
  const isField = state.mode !== 'preview';
  slices.group.visible = isField;
  slices.meshes.XY.visible = $('sliceXY').checked;
  slices.meshes.XZ.visible = $('sliceXZ').checked;
  slices.meshes.YZ.visible = $('sliceYZ').checked;
  volume.mesh.visible = isField && $('volumeOn').checked;
  particles.mesh.visible = $('particlesOn').checked;
  modelHolder.visible = $('modelOn').checked;
  domainBox.visible = $('boxOn').checked;
  inletArrows.visible = $('boxOn').checked;
}

// ---------------- 统计 ----------------
function updateStats() {
  const ph = state.phys;
  if (!ph) return;
  const lines = [];
  lines.push(`Re = ${ph.Re.toExponential(2)}  (按模型高度 H)`);
  lines.push(`网格 ${ph.nx}×${ph.ny}×${ph.nz} = ${(ph.nx * ph.ny * ph.nz).toLocaleString()}`);
  lines.push(`Δx = ${(ph.hPhys * 1000).toPrecision(3)} mm   Δt = ${(ph.dt * 1000).toPrecision(3)} ms`);
  lines.push(`U_lat = ${U_LAT}  τ₀ = ${ph.tau0.toFixed(5)}  Cs = ${ph.cs}`);
  if (solver && state.mode !== 'preview') {
    const T = solver.steps * ph.dt;
    lines.push(`步数 ${solver.steps.toLocaleString()}   物理时间 ${T.toPrecision(3)} s`);
    lines.push(`流过计算域 ${(T * ph.U / (DOMAIN.size[0] * ph.mPerW)).toFixed(2)} 次   残差 ${isFinite(state.residual) ? state.residual.toExponential(2) : '—'}`);
    lines.push(`速度 ≈ ${state.mlups.toFixed(0)} MLUPS  ${solver.single ? '单遍 MRT' : '双遍 MRT'}${solver.floatLinear ? '' : ' 无浮点插值'}`);
    lines.push(state.paused ? '状态：已暂停' : '状态：求解中');
  } else {
    lines.push(solver ? `求解器待机（已算 ${solver.steps.toLocaleString()} 步）` : '求解器未启动（查看流场时启动）');
    lines.push(`近似模型 SOR 迭代 ${preview.iters}`);
  }
  let html = lines.join('\n');
  if (ph.tauRaw < 0.5 + 1e-4) html += `\n<span class="warn">⚠ 实际 Re 远超网格可解析范围：分子粘性取下限，\n  湍流耗散由 LES 亚格子模型承担。</span>`;
  if (ph.tauRaw > 3) html += `\n<span class="warn">⚠ Re 很低，τ 已被限制为 3。</span>`;
  $('stats').innerHTML = html;
}

// ---------------- 交互 ----------------
function onPhysicsChanged() {
  applyPhysics();
  state.rangeInit = false;
}
['uInf', 'rhoInf', 'nu', 'cSound', 'cSmag'].forEach((id) => $(id).addEventListener('input', onPhysicsChanged));
['flowPitch', 'flowYaw'].forEach((id) => $(id).addEventListener('input', () => { onPhysicsChanged(); scheduleRebuild(); }));
$('fluid').addEventListener('change', () => {
  const f = $('fluid').value;
  if (f === 'air') { $('rhoInf').value = 1.204; $('nu').value = 1.516e-5; $('cSound').value = 343; }
  if (f === 'water') { $('rhoInf').value = 998.2; $('nu').value = 1.004e-6; $('cSound').value = 1482; }
  onPhysicsChanged();
});
['rhoInf', 'nu', 'cSound'].forEach((id) => $(id).addEventListener('input', () => { $('fluid').value = 'custom'; }));
$('ground').addEventListener('change', () => { onPhysicsChanged(); scheduleRebuild(0); });
$('modelH').addEventListener('input', onPhysicsChanged);
$('modelFrac').addEventListener('input', () => scheduleRebuild());
$('modelRot').addEventListener('input', () => scheduleRebuild());
$('resolution').addEventListener('change', () => {
  applyPhysics();
  if (solver) { solver.dispose(); solver = null; }
  rebuild();
  if (state.mode !== 'preview') setMode(state.mode);
});
$('viewMode').addEventListener('change', () => setMode($('viewMode').value));
['sliceXY', 'sliceXZ', 'sliceYZ', 'volumeOn', 'particlesOn', 'modelOn', 'boxOn'].forEach((id) => $(id).addEventListener('change', updateVisibility));
$('voxelOn').addEventListener('change', () => rebuild());
const slicePos = () => { slices.setPosition('XY', num('posXY')); slices.setPosition('XZ', num('posXZ')); slices.setPosition('YZ', num('posYZ')); };
['posXY', 'posXZ', 'posYZ'].forEach((id) => $(id).addEventListener('input', slicePos));
$('sliceOpacity').addEventListener('input', () => slices.setOpacity(num('sliceOpacity')));
$('volumeMode').addEventListener('change', () => { volume.mode.value = { high: 0, low: 1, both: 2 }[$('volumeMode').value]; });
$('volumeDensity').addEventListener('input', () => { volume.density.value = num('volumeDensity'); });
$('colormap').addEventListener('change', updateLegend);
$('autoRange').addEventListener('change', () => { state.rangeInit = false; updateRange(); });
['rangeMin', 'rangeMax'].forEach((id) => $(id).addEventListener('input', () => { $('autoRange').checked = false; updateRange(); }));
$('btnPause').addEventListener('click', () => {
  state.paused = !state.paused;
  $('btnPause').textContent = state.paused ? '继续' : '暂停';
});
$('btnReset').addEventListener('click', () => {
  if (!solver) return;
  solver.reset();
  state.prevSpeed = null;
  state.rangeInit = false;
  state.lastSteps = 0;
});
$('btnPreset').addEventListener('click', () => setModel(createNaiwa(), false));
$('btnSphere').addEventListener('click', () => setModel(createSphere(), false));
$('fileInput').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  setBusy('读取模型 ' + file.name + ' …');
  try {
    const obj = await loadModelFile(file);
    setModel(obj, $('zUp').checked);
  } catch (err) {
    console.error(err);
    showError('模型导入失败：' + err.message);
  } finally {
    setBusy('');
    e.target.value = '';
  }
});
$('zUp').addEventListener('change', () => { /* 对下一次导入生效 */ });
renderer.domElement.addEventListener('dblclick', resetCamera);
window.addEventListener('resize', fitViewport);

// 折叠状态记忆
document.querySelectorAll('details.group').forEach((d) => {
  const key = 'rlfd.open.' + d.dataset.key;
  const saved = localStorage.getItem(key);
  if (saved !== null) d.open = saved === '1';
  d.addEventListener('toggle', () => localStorage.setItem(key, d.open ? '1' : '0'));
});

// 滑块数值显示
document.querySelectorAll('.row input[type=range]').forEach((r) => {
  const out = document.createElement('output');
  out.className = 'val';
  const dec = (r.step.split('.')[1] || '').length;
  const show = () => { out.textContent = (+r.value).toFixed(Math.min(dec, 2)); };
  r.after(out);
  r.addEventListener('input', show);
  show();
});

// 探针
const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2();
const probeV = new Float32Array(4);
renderer.domElement.addEventListener('pointermove', (e) => {
  const probe = $('probe');
  const sf = state.solverField;
  if (state.mode === 'preview' || !sf || e.buttons) { probe.hidden = true; return; }
  const rect = renderer.domElement.getBoundingClientRect();
  pointer.set(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
  raycaster.setFromCamera(pointer, camera);
  const targets = Object.values(slices.meshes).filter((m) => m.visible);
  const hit = raycaster.intersectObjects(targets, false)[0];
  if (!hit) { probe.hidden = true; return; }
  const p = hit.point;
  particles.sample(sf, p.x, p.y, p.z, 0, probeV);
  const ph = state.phys;
  const f = FIELDS[state.mode];
  const rel = p.clone().sub(modelHolder.position).multiplyScalar(ph.mPerW);
  probe.textContent = `${f.name} = ${fmt(probeV[3], state.range[1] - state.range[0])} ${f.unit}\n` +
    (f.idx === 0 ? '' : `|U| = ${(Math.hypot(probeV[0], probeV[1], probeV[2]) * ph.U).toFixed(3)} m/s\n`) +
    `位置 (${rel.x.toFixed(2)}, ${rel.y.toFixed(2)}, ${rel.z.toFixed(2)}) m\n（粗网格插值）`;
  probe.style.left = e.clientX + 14 + 'px';
  probe.style.top = e.clientY + 14 + 'px';
  probe.hidden = false;
});

// ---------------- 主循环 ----------------
let last = performance.now();
let lastStats = 0;
let lastRange = 0;
const fpsMeter = { frames: 0, t0: performance.now(), worst: 0 };
function frame(now) {
  requestAnimationFrame(frame);
  const rawDt = now - last;
  const dt = Math.min(rawDt / 1000, 0.05);
  last = now;
  fpsMeter.frames++;
  fpsMeter.worst = Math.max(fpsMeter.worst, rawDt);
  if (now - fpsMeter.t0 >= 500) {
    const fps = fpsMeter.frames * 1000 / (now - fpsMeter.t0);
    $('fps').textContent = `${fps.toFixed(0)} fps  ${(1000 / fps).toFixed(1)} ms
最慢帧 ${fpsMeter.worst.toFixed(0)} ms`;
    fpsMeter.frames = 0; fpsMeter.t0 = now; fpsMeter.worst = 0;
  }
  controls.update();

  // 预览模型渐进求解
  if (state.unit && preview.iters < 300) {
    const tb = performance.now();
    while (preview.iters < 300 && performance.now() - tb < 7) preview.iterate(1);
    if (preview.iters - (preview.lastBuild || 0) >= 30 || preview.iters >= 300) { preview.build(); preview.lastBuild = preview.iters; }
  }

  const isField = state.mode !== 'preview';
  if (isField && solver) {
    if (!state.paused) solver.step(parseInt($('stepsPerFrame').value, 10));
    const f = FIELDS[state.mode];
    if (f.idx >= 6) solver.computeDerived();
    fieldUniforms.uMacro.value = solver.macroTexture;
    fieldUniforms.uDerived.value = solver.derivedTexture;
    if (now - state.lastReadback > 250) {
      state.lastReadback = now;
      readbackField();
    }
  }

  // 粒子
  const ph = state.phys;
  const anim = num('animSpeed');
  const count = parseInt($('particleCount').value, 10);
  const trail = parseInt($('trailLen').value, 10);
  particles.configure(count, trail, { min: DOMAIN.min, max: DOMAIN.max });
  if (particles.mesh.visible && ph) {
    let field = previewField, range = [state.range[0] / ph.U, state.range[1] / ph.U];
    if (isField && state.solverField) { field = state.solverField; range = state.range; }
    else if (isField) range = [0, 1.5];
    state.simTime += dt * anim;
    particles.update(dt * anim, field, state.simTime, 0.55, range);
  }

  if (now - lastRange > 300) { lastRange = now; updateRange(); updateLegend(); }
  if (now - lastStats > 500) {
    if (solver) {
      const ds = solver.steps - state.lastSteps;
      const dts = (now - state.lastStepsT) / 1000;
      if (ds >= 0 && dts > 0) state.mlups = ds * solver.nx * solver.ny * solver.nz / dts / 1e6;
      state.lastSteps = solver.steps; state.lastStepsT = now;
    }
    lastStats = now;
    updateStats();
  }
  renderer.render(scene, camera);
}

// ---------------- 启动 ----------------
try {
  applyPhysics();
  slicePos();
  slices.setOpacity(num('sliceOpacity'));
  setModel(createNaiwa(), false);
  rebuild();
  setMode('preview');
  updateLegend();
  requestAnimationFrame(frame);
} catch (err) {
  console.error(err);
  showError('初始化失败：' + err.message);
}

// 调试句柄
window.__cfd = { get solver() { return solver; }, renderer, state, preview, camera, controls };
