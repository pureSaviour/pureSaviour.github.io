// 快速近似流场：三维势流（拉普拉斯方程，红黑 SOR，物面 Neumann 条件）
// + 经验尾迹模型（沿来流方向推进的扩散"阴影"，含近尾回流与周期性涡脱落摆动）。
// 计算量很小，但能给出绕流的整体形状：前缘滞止、两侧加速、后方尾迹。

export class PreviewFlow {
  constructor(grid) {
    this.g = grid; // {nx, ny, nz, min, h}
    const n = grid.nx * grid.ny * grid.nz;
    this.n = n;
    this.phi = new Float32Array(n);
    this.cnt = new Uint8Array(n);
    this.solid = new Uint8Array(n);
    this.W = new Float32Array(n);
    this.D = new Float32Array(n);
    this.data = new Float32Array(n * 5); // vx, vy, vz, 摆动强度 O, 尾迹距离 D
    this.scalar = new Float32Array(n);
    this.iters = 0;
    this.lastBuild = 0;
    this.dir = [1, 0, 0];
    this.bodyScale = 1;
  }

  setup(mask, dir, bodyScale) {
    const { nx, ny, nz, min, h } = this.g;
    this.solid.set(mask);
    this.dir = dir;
    this.bodyScale = bodyScale;
    const sx = 1, sy = nx, sz = nx * ny;
    // φ 初值 = d·x（均匀流）
    for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const idx = i + sy * j + sz * k;
      const x = min[0] + (i + 0.5) * h, y = min[1] + (j + 0.5) * h, z = min[2] + (k + 0.5) * h;
      this.phi[idx] = dir[0] * x + dir[1] * y + dir[2] * z;
    }
    this.cnt.fill(0);
    for (let k = 1; k < nz - 1; k++) for (let j = 1; j < ny - 1; j++) for (let i = 1; i < nx - 1; i++) {
      const idx = i + sy * j + sz * k;
      if (mask[idx]) continue;
      const s = this.solid;
      this.cnt[idx] = 6 - s[idx - sx] - s[idx + sx] - s[idx - sy] - s[idx + sy] - s[idx - sz] - s[idx + sz];
    }
    this.iters = 0;
    this.lastBuild = 0;
    this.computeWake();
    this.build();
  }

  /** 红黑 SOR 迭代 */
  iterate(n) {
    const { nx, ny, nz } = this.g;
    const sy = nx, sz = nx * ny;
    const phi = this.phi, s = this.solid, cnt = this.cnt;
    const w = 1.9;
    for (let it = 0; it < n; it++) {
      for (let color = 0; color < 2; color++) {
        for (let k = 1; k < nz - 1; k++) {
          for (let j = 1; j < ny - 1; j++) {
            const base = sy * j + sz * k;
            for (let i = 1 + ((j + k + color) & 1); i < nx - 1; i += 2) {
              const idx = base + i;
              const c = cnt[idx];
              if (c === 0) continue;
              let sum = 0;
              if (!s[idx - 1]) sum += phi[idx - 1];
              if (!s[idx + 1]) sum += phi[idx + 1];
              if (!s[idx - sy]) sum += phi[idx - sy];
              if (!s[idx + sy]) sum += phi[idx + sy];
              if (!s[idx - sz]) sum += phi[idx - sz];
              if (!s[idx + sz]) sum += phi[idx + sz];
              phi[idx] += w * (sum / c - phi[idx]);
            }
          }
        }
      }
    }
    this.iters += n;
  }

  /** 沿来流方向逐 x 切片推进尾迹"阴影"，并做横向扩散 */
  computeWake() {
    const { nx, ny, nz, h } = this.g;
    const d = this.dir;
    const dx = Math.max(d[0], 0.25);
    const shy = d[1] / dx, shz = d[2] / dx, stepLen = h / dx;
    const sl = ny * nz;
    let Wp = new Float32Array(sl), WDp = new Float32Array(sl);
    let Wc = new Float32Array(sl), WDc = new Float32Array(sl);
    const tmpW = new Float32Array(sl), tmpWD = new Float32Array(sl);
    const beta = 0.1;
    for (let i = 0; i < nx; i++) {
      for (let k = 0; k < nz; k++) {
        for (let j = 0; j < ny; j++) {
          const id = j + ny * k;
          const idx = i + nx * (j + ny * k);
          if (this.solid[idx]) { Wc[id] = 1; WDc[id] = 0; continue; }
          // 双线性采样上一切片
          const fy = j - shy, fz = k - shz;
          const j0 = Math.floor(fy), k0 = Math.floor(fz);
          const ty = fy - j0, tz = fz - k0;
          let w = 0, wd = 0;
          for (let b = 0; b < 2; b++) for (let a = 0; a < 2; a++) {
            const jj = j0 + a, kk = k0 + b;
            if (jj < 0 || kk < 0 || jj >= ny || kk >= nz) continue;
            const wt = (a ? ty : 1 - ty) * (b ? tz : 1 - tz);
            const sid = jj + ny * kk;
            w += wt * Wp[sid];
            wd += wt * WDp[sid];
          }
          Wc[id] = w;
          WDc[id] = wd + w * stepLen;
        }
      }
      // 横向扩散
      for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) {
        const id = j + ny * k;
        const idx = i + nx * id;
        if (this.solid[idx]) { tmpW[id] = 1; tmpWD[id] = 0; continue; }
        const l = j > 0 ? id - 1 : id, r = j < ny - 1 ? id + 1 : id;
        const dn = k > 0 ? id - ny : id, up = k < nz - 1 ? id + ny : id;
        tmpW[id] = Wc[id] * (1 - 4 * beta) + beta * (Wc[l] + Wc[r] + Wc[dn] + Wc[up]);
        tmpWD[id] = WDc[id] * (1 - 4 * beta) + beta * (WDc[l] + WDc[r] + WDc[dn] + WDc[up]);
      }
      for (let id = 0; id < sl; id++) {
        const idx = i + nx * id;
        this.W[idx] = Math.min(1, tmpW[id]);
        this.D[idx] = tmpW[id] > 1e-5 ? tmpWD[id] / tmpW[id] : 1e3;
        Wc[id] = tmpW[id]; WDc[id] = tmpWD[id];
      }
      [Wp, Wc] = [Wc, Wp];
      [WDp, WDc] = [WDc, WDp];
    }
  }

  /** 由 φ 求速度并与尾迹模型融合，写入 data / scalar */
  build() {
    const { nx, ny, nz, h } = this.g;
    const sy = nx, sz = nx * ny;
    const phi = this.phi, s = this.solid, out = this.data;
    const d = this.dir, Lb = this.bodyScale;
    const grad = (idx, i, st, n) => {
      const lo = i > 0 && !s[idx - st], hi = i < n - 1 && !s[idx + st];
      if (lo && hi) return (phi[idx + st] - phi[idx - st]) / (2 * h);
      if (hi) return (phi[idx + st] - phi[idx]) / h;
      if (lo) return (phi[idx] - phi[idx - st]) / h;
      return 0;
    };
    for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const idx = i + sy * j + sz * k;
      const o = idx * 5;
      if (s[idx]) { out[o] = out[o + 1] = out[o + 2] = out[o + 3] = 0; out[o + 4] = 0; this.scalar[idx] = 0; continue; }
      let vx = grad(idx, i, 1, nx), vy = grad(idx, j, sy, ny), vz = grad(idx, k, sz, nz);
      const W = this.W[idx], D = this.D[idx];
      if (W > 1e-4) {
        const def = W * (0.9 * Math.exp(-D / (0.5 * Lb)) + 0.45 / (1 + D / Lb));
        const b = Math.min(1, W * 1.6);
        vx = (1 - b) * vx + b * d[0] * (1 - def);
        vy = (1 - b) * vy + b * d[1] * (1 - def);
        vz = (1 - b) * vz + b * d[2] * (1 - def);
      }
      const ramp = Math.min(1, D / (0.35 * Lb));
      out[o] = vx; out[o + 1] = vy; out[o + 2] = vz;
      out[o + 3] = W * ramp * ramp * Math.exp(-D / (6 * Lb));
      out[o + 4] = D;
      this.scalar[idx] = Math.hypot(vx, vy, vz);
    }
  }
}
