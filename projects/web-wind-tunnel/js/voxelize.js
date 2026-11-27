// 三角网格 → 规则网格实体掩码（沿 x 方向射线、按三角形朝向累计绕数，重叠部件取并集）

/**
 * @param {Float32Array} worldTris  世界坐标三角形，每 9 个数一组
 * @param {{nx:number,ny:number,nz:number,min:number[],h:number}} grid
 * @returns {Uint8Array} 长度 nx*ny*nz，索引 x + nx*(y + ny*z)，1 = 固体
 */
export function voxelize(worldTris, grid) {
  const { nx, ny, nz, min, h } = grid;
  const mask = new Uint8Array(nx * ny * nz);
  const diff = new Int16Array((nx + 1) * ny * nz); // 每列的差分绕数
  const ey = 1.37e-4 * h, ez = 2.71e-4 * h; // 避免射线正好穿过顶点/边
  const inv = 1 / h;
  const nT = worldTris.length / 9;
  for (let t = 0; t < nT; t++) {
    const o = t * 9;
    const ax = worldTris[o], ay = worldTris[o + 1], az = worldTris[o + 2];
    const bx = worldTris[o + 3], by = worldTris[o + 4], bz = worldTris[o + 5];
    const cx = worldTris[o + 6], cy = worldTris[o + 7], cz = worldTris[o + 8];
    // 法向 x 分量（投影到 yz 平面的有向面积）
    const nxs = (by - ay) * (cz - az) - (bz - az) * (cy - ay);
    if (Math.abs(nxs) < 1e-14) continue;
    const sign = nxs > 0 ? -1 : 1; // 法向朝 +x → 出射(-1)，朝 -x → 入射(+1)
    const y0 = Math.min(ay, by, cy), y1 = Math.max(ay, by, cy);
    const z0 = Math.min(az, bz, cz), z1 = Math.max(az, bz, cz);
    let j0 = Math.ceil((y0 - min[1] - ey) * inv - 0.5), j1 = Math.floor((y1 - min[1] - ey) * inv - 0.5);
    let k0 = Math.ceil((z0 - min[2] - ez) * inv - 0.5), k1 = Math.floor((z1 - min[2] - ez) * inv - 0.5);
    if (j1 < 0 || k1 < 0 || j0 >= ny || k0 >= nz) continue;
    j0 = Math.max(j0, 0); k0 = Math.max(k0, 0); j1 = Math.min(j1, ny - 1); k1 = Math.min(k1, nz - 1);
    const invA = 1 / nxs;
    for (let k = k0; k <= k1; k++) {
      const pz = min[2] + (k + 0.5) * h + ez;
      for (let j = j0; j <= j1; j++) {
        const py = min[1] + (j + 0.5) * h + ey;
        // yz 平面重心坐标
        const w0 = ((by - py) * (cz - pz) - (bz - pz) * (cy - py)) * invA;
        const w1 = ((cy - py) * (az - pz) - (cz - pz) * (ay - py)) * invA;
        const w2 = 1 - w0 - w1;
        if (w0 < 0 || w1 < 0 || w2 < 0) continue;
        const px = w0 * ax + w1 * bx + w2 * cx;
        let i = Math.ceil((px - min[0]) * inv - 0.5);
        if (i >= nx) continue;
        if (i < 0) i = 0;
        diff[i + (nx + 1) * (j + ny * k)] += sign;
      }
    }
  }
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      const base = (nx + 1) * (j + ny * k);
      const mb = nx * (j + ny * k);
      let w = 0;
      for (let i = 0; i < nx; i++) {
        w += diff[base + i];
        if (w > 0) mask[mb + i] = 1;
      }
    }
  }
  return mask;
}

export function transformTris(tris, m4) {
  const e = m4.elements;
  const out = new Float32Array(tris.length);
  for (let i = 0; i < tris.length; i += 3) {
    const x = tris[i], y = tris[i + 1], z = tris[i + 2];
    out[i] = e[0] * x + e[4] * y + e[8] * z + e[12];
    out[i + 1] = e[1] * x + e[5] * y + e[9] * z + e[13];
    out[i + 2] = e[2] * x + e[6] * y + e[10] * z + e[14];
  }
  return out;
}

/** 掩码 → 二维图集纹理数据（z 切片平铺） */
export function maskToAtlas(mask, grid, atlas) {
  const { nx, ny, nz } = grid;
  const data = new Uint8Array(atlas.width * atlas.height);
  for (let z = 0; z < nz; z++) {
    const tx = (z % atlas.tilesX) * nx, ty = Math.floor(z / atlas.tilesX) * ny;
    for (let y = 0; y < ny; y++) {
      const row = (ty + y) * atlas.width + tx;
      const src = nx * (y + ny * z);
      for (let x = 0; x < nx; x++) data[row + x] = mask[src + x] ? 255 : 0;
    }
  }
  return data;
}

export function makeAtlas(nx, ny, nz) {
  // 选一个接近方形的平铺方式
  let best = null;
  for (let tx = 1; tx <= nz; tx++) {
    const ty = Math.ceil(nz / tx);
    const w = tx * nx, hgt = ty * ny;
    const score = Math.max(w, hgt);
    if (!best || score < best.score) best = { tilesX: tx, tilesY: ty, width: w, height: hgt, score };
  }
  return best;
}
