// 模型：预设"奶娃"（按参考图程序化建模）、圆球，以及 glb/gltf/obj/stl 导入
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';

const std = (color, rough = 0.55) => new THREE.MeshStandardMaterial({ color, roughness: rough, metalness: 0.0 });

function placeBetween(mesh, a, b) {
  const dir = new THREE.Vector3().subVectors(b, a);
  mesh.position.copy(a).addScaledVector(dir, 0.5);
  mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
}

function capsule(r, a, b, mat) {
  const len = a.distanceTo(b);
  const m = new THREE.Mesh(new THREE.CapsuleGeometry(r, len, 8, 20), mat);
  placeBetween(m, a, b);
  return m;
}

/**
 * 奶娃：黄色梨形身体（头身一体）、奶白色大肚皮、绿色圆眼、小喙、
 * 自然下垂且微弯的手臂、深灰色小手、两条粗短腿。正面朝 +Z，高度约 1。
 */
export function createNaiwa() {
  const g = new THREE.Group();
  g.name = '奶娃';
  const yellow = std(0xf6cf2a, 0.5);
  const cream = std(0xf1e4c3, 0.6);
  const grey = std(0x6b6858, 0.7);

  // 身体轮廓（r, y），自下而上，用样条平滑后车削
  const prof = [
    [0.0, 0.17], [0.13, 0.18], [0.23, 0.215], [0.295, 0.27], [0.33, 0.34], [0.34, 0.42],
    [0.325, 0.5], [0.29, 0.575], [0.24, 0.65], [0.2, 0.72], [0.175, 0.79], [0.163, 0.85],
    [0.15, 0.9], [0.125, 0.945], [0.085, 0.978], [0.04, 0.995], [0.0, 1.0],
  ];
  const curve = new THREE.SplineCurve(prof.map(([r, y]) => new THREE.Vector2(r, y)));
  const pts = curve.getPoints(64);
  pts[0].x = 0; pts[pts.length - 1].x = 0;
  const body = new THREE.Mesh(new THREE.LatheGeometry(pts, 64), yellow);
  body.scale.set(1, 1, 0.93);
  g.add(body);

  // 肚皮
  const belly = new THREE.Mesh(new THREE.SphereGeometry(1, 48, 32), cream);
  belly.scale.set(0.27, 0.225, 0.095);
  belly.position.set(0, 0.425, 0.232);
  g.add(belly);

  // 眼睛（绿色虹膜 + 黑瞳孔）
  const green = std(0x35c443, 0.3);
  const black = std(0x0a0a0a, 0.2);
  for (const s of [-1, 1]) {
    const ang = THREE.MathUtils.degToRad(33) * s;
    const n = new THREE.Vector3(Math.sin(ang), 0.12, Math.cos(ang)).normalize();
    const c = new THREE.Vector3(0, 0.875, 0).addScaledVector(n, 0.145);
    const iris = new THREE.Mesh(new THREE.SphereGeometry(0.042, 24, 16), green);
    iris.position.copy(c);
    iris.scale.set(1, 1, 0.75);
    iris.lookAt(c.clone().add(n));
    g.add(iris);
    const pupil = new THREE.Mesh(new THREE.SphereGeometry(0.026, 20, 12), black);
    pupil.position.copy(c).addScaledVector(n, 0.024);
    g.add(pupil);
  }

  // 小喙
  const beak = new THREE.Mesh(new THREE.ConeGeometry(0.03, 0.09, 20), yellow);
  beak.rotation.x = Math.PI / 2;
  beak.scale.set(1.25, 1, 0.55);
  beak.position.set(0, 0.79, 0.175);
  g.add(beak);

  // 手臂（上臂 + 前臂）与深灰小手
  for (const s of [-1, 1]) {
    const sh = new THREE.Vector3(0.245 * s, 0.625, 0.0);
    const el = new THREE.Vector3(0.325 * s, 0.47, -0.02);
    const wr = new THREE.Vector3(0.33 * s, 0.33, 0.07 + (s > 0 ? 0.04 : 0));
    g.add(capsule(0.056, sh, el, yellow));
    g.add(capsule(0.05, el, wr, yellow));
    const hand = new THREE.Mesh(new THREE.SphereGeometry(1, 24, 16), grey);
    hand.scale.set(0.045, 0.06, 0.05);
    hand.position.copy(wr).add(new THREE.Vector3(0.004 * s, -0.04, 0.005));
    g.add(hand);
  }

  // 粗短腿
  for (const s of [-1, 1]) {
    g.add(capsule(0.088, new THREE.Vector3(0.115 * s, 0.07, 0.01), new THREE.Vector3(0.12 * s, 0.27, 0), yellow));
  }
  return g;
}

export function createSphere() {
  const g = new THREE.Group();
  g.name = '圆球';
  g.add(new THREE.Mesh(new THREE.SphereGeometry(0.5, 64, 48), std(0xd9dde6, 0.35)));
  return g;
}

function defaultMaterial(obj) {
  obj.traverse((o) => {
    if (o.isMesh) {
      if (!o.material || o.material.isMeshBasicMaterial || !o.material.isMaterial) o.material = std(0xc9ced8, 0.45);
      o.material.side = THREE.DoubleSide;
    }
  });
}

export async function loadModelFile(file) {
  const name = file.name;
  const ext = name.split('.').pop().toLowerCase();
  const buf = await file.arrayBuffer();
  let obj;
  if (ext === 'glb' || ext === 'gltf') {
    const gltf = await new Promise((res, rej) => new GLTFLoader().parse(buf, '', res, rej));
    obj = gltf.scene;
  } else if (ext === 'obj') {
    obj = new OBJLoader().parse(new TextDecoder().decode(buf));
    obj.traverse((o) => { if (o.isMesh) o.material = std(0xc9ced8, 0.45); });
  } else if (ext === 'stl') {
    const geo = new STLLoader().parse(buf);
    geo.computeVertexNormals();
    obj = new THREE.Group();
    obj.add(new THREE.Mesh(geo, std(0xc9ced8, 0.45)));
  } else {
    throw new Error('不支持的格式：' + ext + '（支持 glb / gltf / obj / stl）');
  }
  defaultMaterial(obj);
  obj.name = name;
  return obj;
}

/**
 * 把原始对象包装成 "单位模型"：底面中心在原点、高度为 1（沿 +Y）。
 * 返回 { root, tris }，tris 为单位空间中的三角形（Float32Array，9 个一组），
 * 每个网格按有向体积统一朝外，以便体素化时用绕数判断内外。
 */
export function normalizeModel(obj, zUp = false) {
  const root = new THREE.Group();
  const inner = new THREE.Group();
  inner.add(obj);
  if (zUp) inner.rotation.x = -Math.PI / 2;
  root.add(inner);
  root.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(inner, true);
  const size = box.getSize(new THREE.Vector3());
  const h = size.y > 1e-9 ? size.y : Math.max(size.x, size.z, 1e-6);
  const s = 1 / h;
  inner.scale.setScalar(s);
  const c = box.getCenter(new THREE.Vector3());
  inner.position.set(-c.x * s, -box.min.y * s, -c.z * s);
  root.updateMatrixWorld(true);

  // 收集三角形
  const chunks = [];
  let total = 0;
  const v = new THREE.Vector3();
  root.traverse((o) => {
    if (!o.isMesh || !o.geometry) return;
    const geo = o.geometry;
    const pos = geo.attributes.position;
    if (!pos) return;
    const idx = geo.index;
    const n = idx ? idx.count : pos.count;
    const arr = new Float32Array(Math.floor(n / 3) * 9);
    for (let i = 0; i < arr.length / 3; i++) {
      const vi = idx ? idx.getX(i) : i;
      v.fromBufferAttribute(pos, vi).applyMatrix4(o.matrixWorld);
      arr[i * 3] = v.x; arr[i * 3 + 1] = v.y; arr[i * 3 + 2] = v.z;
    }
    // 有向体积 → 统一朝外
    let vol = 0;
    for (let t = 0; t < arr.length; t += 9) {
      const ax = arr[t], ay = arr[t + 1], az = arr[t + 2];
      const bx = arr[t + 3], by = arr[t + 4], bz = arr[t + 5];
      const cx = arr[t + 6], cy = arr[t + 7], cz = arr[t + 8];
      vol += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
    }
    if (vol < 0) {
      for (let t = 0; t < arr.length; t += 9) {
        for (let k = 0; k < 3; k++) { const tmp = arr[t + 3 + k]; arr[t + 3 + k] = arr[t + 6 + k]; arr[t + 6 + k] = tmp; }
      }
    }
    chunks.push(arr);
    total += arr.length;
  });
  const tris = new Float32Array(total);
  let off = 0;
  for (const c2 of chunks) { tris.set(c2, off); off += c2.length; }
  const sizeN = new THREE.Box3().setFromObject(root, true).getSize(new THREE.Vector3());
  return { root, tris, triCount: total / 9, size: sizeN };
}
