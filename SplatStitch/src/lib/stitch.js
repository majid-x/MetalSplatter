/**
 * Stitching operations: sampling a scan, picking a point, ICP refinement, and export.
 * Everything here is plain Node so it can run in a worker thread.
 */

const fs = require('fs')
const path = require('path')
const { readHeader, forEachChunk, buildOutputSchema, buildMapping, headerText } = require('./ply')
const {
  normalizeTransform,
  quatToMat3,
  quatMul,
  mat3MulVec,
  mat3Transpose,
  transformPoints,
  fitTransform,
  jacobiEigen,
  shRotationMatrices
} = require('./math3')

const sigmoid = (v) => 1 / (1 + Math.exp(-v))
const SOLID_OPACITY_LOGIT = Math.log(0.5 / 0.5) // sigmoid > 0.5
const SAMPLE_OPACITY_LOGIT = Math.log(0.2 / 0.8) // sigmoid > 0.2

// ---------------------------------------------------------------------------------------------
// Voxel hash (open addressing on integer cell coords)

class VoxelHash {
  constructor(cellSize, capacityHint = 1024) {
    this.cell = cellSize
    let cap = 1024
    while (cap < capacityHint * 2) cap *= 2
    this._alloc(cap)
    this.size = 0
  }

  _alloc(cap) {
    this.cap = cap
    this.mask = cap - 1
    this.keys = new Int32Array(cap * 3)
    this.used = new Uint8Array(cap)
    this.vals = new Int32Array(cap)
  }

  static hash(ix, iy, iz) {
    return (Math.imul(ix, 73856093) ^ Math.imul(iy, 19349663) ^ Math.imul(iz, 83492791)) >>> 0
  }

  coords(x, y, z) {
    return [Math.floor(x / this.cell), Math.floor(y / this.cell), Math.floor(z / this.cell)]
  }

  /** Slot index of the cell or -1. */
  find(ix, iy, iz) {
    let h = VoxelHash.hash(ix, iy, iz) & this.mask
    while (this.used[h]) {
      const k = h * 3
      if (this.keys[k] === ix && this.keys[k + 1] === iy && this.keys[k + 2] === iz) return h
      h = (h + 1) & this.mask
    }
    return -1
  }

  /** Insert if absent; returns slot. `isNew` is set on this.lastInsertNew. */
  insert(ix, iy, iz, val) {
    if ((this.size + 1) * 2 > this.cap) this._grow()
    let h = VoxelHash.hash(ix, iy, iz) & this.mask
    while (this.used[h]) {
      const k = h * 3
      if (this.keys[k] === ix && this.keys[k + 1] === iy && this.keys[k + 2] === iz) {
        this.lastInsertNew = false
        return h
      }
      h = (h + 1) & this.mask
    }
    this.used[h] = 1
    this.keys[h * 3] = ix
    this.keys[h * 3 + 1] = iy
    this.keys[h * 3 + 2] = iz
    this.vals[h] = val
    this.size++
    this.lastInsertNew = true
    return h
  }

  _grow() {
    const { keys, used, vals, cap } = this
    this._alloc(cap * 2)
    this.size = 0
    for (let h = 0; h < cap; h++) {
      if (!used[h]) continue
      this.insert(keys[h * 3], keys[h * 3 + 1], keys[h * 3 + 2], vals[h])
    }
  }
}

/** Nearest-neighbour grid over packed xyz points. */
class PointGrid {
  constructor(points, cellSize) {
    const n = points.length / 3
    this.points = points
    this.hash = new VoxelHash(cellSize, Math.min(n, 1 << 22))
    const cellOf = new Int32Array(n)
    let cells = 0
    for (let i = 0; i < n; i++) {
      const ix = Math.floor(points[i * 3] / cellSize)
      const iy = Math.floor(points[i * 3 + 1] / cellSize)
      const iz = Math.floor(points[i * 3 + 2] / cellSize)
      const slot = this.hash.insert(ix, iy, iz, cells)
      if (this.hash.lastInsertNew) cells++
      cellOf[i] = this.hash.vals[slot]
    }
    const start = new Int32Array(cells + 1)
    for (let i = 0; i < n; i++) start[cellOf[i] + 1]++
    for (let c = 0; c < cells; c++) start[c + 1] += start[c]
    const fill = start.slice(0, cells)
    const order = new Int32Array(n)
    for (let i = 0; i < n; i++) order[fill[cellOf[i]]++] = i
    this.start = start
    this.order = order
  }

  /** Index of the nearest point within maxDist, or -1. Returns squared distance in this.d2. */
  nearest(x, y, z, maxDist) {
    const cs = this.hash.cell
    const cx = Math.floor(x / cs)
    const cy = Math.floor(y / cs)
    const cz = Math.floor(z / cs)
    let best = -1
    let bestD2 = maxDist * maxDist
    const P = this.points
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          const slot = this.hash.find(cx + dx, cy + dy, cz + dz)
          if (slot < 0) continue
          const c = this.hash.vals[slot]
          for (let k = this.start[c]; k < this.start[c + 1]; k++) {
            const i = this.order[k] * 3
            const ex = P[i] - x
            const ey = P[i + 1] - y
            const ez = P[i + 2] - z
            const d2 = ex * ex + ey * ey + ez * ez
            if (d2 < bestD2) {
              bestD2 = d2
              best = this.order[k]
            }
          }
        }
      }
    }
    this.d2 = bestD2
    return best
  }

  /** Up to `limit` point indices within r (r <= cell size). */
  within(x, y, z, r, limit = 32) {
    const cs = this.hash.cell
    const cx = Math.floor(x / cs)
    const cy = Math.floor(y / cs)
    const cz = Math.floor(z / cs)
    const r2 = r * r
    const P = this.points
    const out = []
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          const slot = this.hash.find(cx + dx, cy + dy, cz + dz)
          if (slot < 0) continue
          const c = this.hash.vals[slot]
          for (let k = this.start[c]; k < this.start[c + 1]; k++) {
            const i = this.order[k]
            const ex = P[i * 3] - x
            const ey = P[i * 3 + 1] - y
            const ez = P[i * 3 + 2] - z
            if (ex * ex + ey * ey + ez * ez <= r2) {
              out.push(i)
              if (out.length >= limit) return out
            }
          }
        }
      }
    }
    return out
  }
}

// ---------------------------------------------------------------------------------------------
// Sampling

/**
 * Read a scan once: header, bounds, and a subsample of reasonably opaque splat centres
 * (local coordinates) used for picking and alignment.
 */
function sampleScan(filePath, { maxSamples = 400000, onProgress } = {}) {
  const header = readHeader(filePath)
  const { x: xi, y: yi, z: zi, opacity: oi } = header.index
  const nProps = header.props.length
  const stride = Math.max(1, Math.ceil(header.count / maxSamples))
  const samples = new Float32Array(Math.ceil(header.count / stride) * 3)
  const sampleIdx = new Uint32Array(Math.ceil(header.count / stride))
  let ns = 0
  const min = [Infinity, Infinity, Infinity]
  const max = [-Infinity, -Infinity, -Infinity]
  let lastReport = 0
  forEachChunk(header, (v, n, first) => {
    for (let i = 0; i < n; i++) {
      const o = i * nProps
      const x = v[o + xi]
      const y = v[o + yi]
      const z = v[o + zi]
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue
      const op = v[o + oi]
      if (op > SAMPLE_OPACITY_LOGIT) {
        if (x < min[0]) min[0] = x
        if (y < min[1]) min[1] = y
        if (z < min[2]) min[2] = z
        if (x > max[0]) max[0] = x
        if (y > max[1]) max[1] = y
        if (z > max[2]) max[2] = z
        if ((first + i) % stride === 0) {
          sampleIdx[ns / 3] = first + i
          samples[ns++] = x
          samples[ns++] = y
          samples[ns++] = z
        }
      }
    }
    if (onProgress && first - lastReport > 500000) {
      lastReport = first
      onProgress(first / header.count)
    }
  })
  const pts = samples.slice(0, ns)
  // Robust bounds: 1st..99th percentile per axis, so a few floaters don't blow up framing.
  const robust = robustBounds(pts)
  return {
    header: {
      path: header.path,
      count: header.count,
      names: header.names,
      shRestPerChannel: header.shRestPerChannel,
      fileSize: header.fileSize
    },
    samples: pts,
    sampleIdx: sampleIdx.slice(0, ns / 3),
    bounds: { min, max },
    robustBounds: robust
  }
}

function robustBounds(pts) {
  const n = pts.length / 3
  if (n === 0) return { min: [-1, -1, -1], max: [1, 1, 1] }
  const min = []
  const max = []
  const step = Math.max(1, Math.floor(n / 50000))
  for (let k = 0; k < 3; k++) {
    const arr = []
    for (let i = 0; i < n; i += step) arr.push(pts[i * 3 + k])
    arr.sort((a, b) => a - b)
    min.push(arr[Math.floor(arr.length * 0.01)])
    max.push(arr[Math.min(arr.length - 1, Math.floor(arr.length * 0.99))])
  }
  return { min, max }
}

function diag(b) {
  return Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2])
}

function subsample(pts, maxN) {
  const n = pts.length / 3
  if (n <= maxN) return pts
  const out = new Float32Array(maxN * 3)
  const step = n / maxN
  for (let i = 0; i < maxN; i++) {
    const j = Math.floor(i * step) * 3
    out[i * 3] = pts[j]
    out[i * 3 + 1] = pts[j + 1]
    out[i * 3 + 2] = pts[j + 2]
  }
  return out
}

// ---------------------------------------------------------------------------------------------
// Picking

/**
 * Find the first splat centre along a ray (stitched coords).
 * scans: [{ id, samples, transform }]. pixelAngle: angular size of a few pixels (radians).
 */
function pickRay(scans, origin, dir, pixelAngle = 0.004) {
  const dl = Math.hypot(dir[0], dir[1], dir[2]) || 1
  const d = [dir[0] / dl, dir[1] / dl, dir[2] / dl]
  let best = null
  for (const scan of scans) {
    const t = normalizeTransform(scan.transform)
    const Rt = mat3Transpose(quatToMat3(t.rotation))
    const oLocal = mat3MulVec(Rt, [origin[0] - t.position[0], origin[1] - t.position[1], origin[2] - t.position[2]])
    oLocal[0] /= t.scale
    oLocal[1] /= t.scale
    oLocal[2] /= t.scale
    const dLocal = mat3MulVec(Rt, d) // unit; local distance = world distance / scale
    const P = scan.samples
    const tan = Math.tan(pixelAngle)
    let hitT = Infinity
    const hits = []
    for (let i = 0; i < P.length; i += 3) {
      const ex = P[i] - oLocal[0]
      const ey = P[i + 1] - oLocal[1]
      const ez = P[i + 2] - oLocal[2]
      const along = ex * dLocal[0] + ey * dLocal[1] + ez * dLocal[2]
      if (along <= 0) continue
      const perp2 = ex * ex + ey * ey + ez * ez - along * along
      const tol = along * tan
      if (perp2 < tol * tol) {
        hits.push(i, along)
        if (along < hitT) hitT = along
      }
    }
    if (hitT === Infinity) continue
    // Average the hits in a thin depth window behind the first hit (rejects single floaters a bit).
    const window = hitT * (0.02 + tan * 4)
    let sx = 0
    let sy = 0
    let sz = 0
    let c = 0
    for (let k = 0; k < hits.length; k += 2) {
      if (hits[k + 1] > hitT + window) continue
      const i = hits[k]
      sx += P[i]
      sy += P[i + 1]
      sz += P[i + 2]
      c++
    }
    const local = [sx / c, sy / c, sz / c]
    const worldDist = hitT * t.scale
    if (!best || worldDist < best.distance) {
      const R = quatToMat3(t.rotation)
      const w = mat3MulVec(R, [local[0] * t.scale, local[1] * t.scale, local[2] * t.scale])
      best = {
        scanId: scan.id,
        local,
        world: [w[0] + t.position[0], w[1] + t.position[1], w[2] + t.position[2]],
        distance: worldDist
      }
    }
  }
  return best
}

// ---------------------------------------------------------------------------------------------
// ICP

/** Surface normal at target point j from its neighbours (PCA); null if too few. */
function estimateNormal(grid, j, radius) {
  const P = grid.points
  const x = P[j * 3]
  const y = P[j * 3 + 1]
  const z = P[j * 3 + 2]
  const nb = grid.within(x, y, z, radius, 32)
  if (nb.length < 6) return null
  let cx = 0
  let cy = 0
  let cz = 0
  for (const i of nb) {
    cx += P[i * 3]
    cy += P[i * 3 + 1]
    cz += P[i * 3 + 2]
  }
  cx /= nb.length
  cy /= nb.length
  cz /= nb.length
  let xx = 0, xy = 0, xz = 0, yy = 0, yz = 0, zz = 0
  for (const i of nb) {
    const a = P[i * 3] - cx
    const b = P[i * 3 + 1] - cy
    const c = P[i * 3 + 2] - cz
    xx += a * a; xy += a * b; xz += a * c; yy += b * b; yz += b * c; zz += c * c
  }
  const { values, vectors } = jacobiEigen([[xx, xy, xz], [xy, yy, yz], [xz, yz, zz]])
  let k = 0
  if (values[1] < values[k]) k = 1
  if (values[2] < values[k]) k = 2
  // Reject non-surface neighbourhoods (blobs / lines).
  const sorted = values.slice().sort((a, b) => a - b)
  if (sorted[1] < 1e-12 || sorted[0] > 0.5 * sorted[1]) return null
  return [vectors[0][k], vectors[1][k], vectors[2][k]]
}

function solve6(A, b) {
  const M = A.map((r, i) => [...r, b[i]])
  for (let c = 0; c < 6; c++) {
    let piv = c
    for (let r = c + 1; r < 6; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r
    ;[M[c], M[piv]] = [M[piv], M[c]]
    if (Math.abs(M[c][c]) < 1e-15) return null
    for (let r = c + 1; r < 6; r++) {
      const f = M[r][c] / M[c][c]
      for (let k = c; k < 7; k++) M[r][k] -= f * M[c][k]
    }
  }
  const x = new Array(6).fill(0)
  for (let r = 5; r >= 0; r--) {
    let s = M[r][6]
    for (let k = r + 1; k < 6; k++) s -= M[r][k] * x[k]
    x[r] = s / M[r][r]
  }
  return x
}

function quatFromRotVec(w) {
  const a = Math.hypot(w[0], w[1], w[2])
  if (a < 1e-12) return [0, 0, 0, 1]
  const s = Math.sin(a / 2) / a
  return [w[0] * s, w[1] * s, w[2] * s, Math.cos(a / 2)]
}

/**
 * Refine `moving` against `targets` (all in stitched coordinates) with coarse-to-fine
 * point-to-plane ICP. Rigid only — scale is set by point-pair alignment.
 * startFraction: initial search radius as a fraction of the reference's size.
 */
function icp({ moving, targets, startFraction = 0.03, onProgress }) {
  const tgtParts = targets.map((t) => transformPoints(normalizeTransform(t.transform), t.samples))
  let total = 0
  for (const p of tgtParts) total += p.length
  if (total < 90) throw new Error('The reference scans have too few points to align against.')
  const tgtAll = new Float32Array(total)
  let off = 0
  for (const p of tgtParts) {
    tgtAll.set(p, off)
    off += p.length
  }

  const sceneSize = Math.max(diag(robustBounds(tgtAll)), 1e-6)
  const startR = sceneSize * startFraction
  const endR = sceneSize * 0.0025
  const stages = 7
  const itersFor = (stage) => (stage < 3 ? 25 : 12)
  let maxIter = 0
  for (let k = 0; k < stages; k++) maxIter += itersFor(k)
  let T = normalizeTransform(moving.transform)
  let rms = Infinity
  let inliers = 0
  let iterTotal = 0

  for (let stage = 0; stage < stages; stage++) {
    const radius = startR * Math.pow(endR / startR, stage / (stages - 1))
    const coarse = stage < stages / 2
    const tgt = subsample(tgtAll, coarse ? 80000 : 400000)
    const src = subsample(moving.samples, coarse ? 8000 : 30000)
    const grid = new PointGrid(tgt, radius)
    const normals = new Float32Array((tgt.length / 3) * 3)
    const normalState = new Uint8Array(tgt.length / 3) // 0 unknown, 1 ok, 2 none
    for (let it = 0; it < itersFor(stage); it++) {
      iterTotal++
      const world = transformPoints(T, src)
      const pi = []
      const pj = []
      const d2s = []
      for (let i = 0; i < world.length; i += 3) {
        const j = grid.nearest(world[i], world[i + 1], world[i + 2], radius)
        if (j < 0) continue
        pi.push(i / 3)
        pj.push(j)
        d2s.push(grid.d2)
      }
      const nPairs = pi.length
      if (nPairs < 30) {
        if (stage === 0 && it === 0) {
          throw new Error(
            'The scans barely overlap where they are now. Drag the scan closer, or use point pairs first, or pick a larger "how far off" setting.'
          )
        }
        break
      }
      const cut = Float64Array.from(d2s).sort()[Math.floor(nPairs * 0.9)]
      inliers = nPairs / (src.length / 3)
      const prev = T

      // centroid of the paired source points (conditioning)
      let cx = 0, cy = 0, cz = 0, c = 0
      for (let k = 0; k < nPairs; k++) {
        if (d2s[k] > cut) continue
        const i = pi[k] * 3
        cx += world[i]; cy += world[i + 1]; cz += world[i + 2]; c++
      }
      cx /= c; cy /= c; cz /= c
      const A = Array.from({ length: 6 }, () => new Array(6).fill(0))
      const b = new Array(6).fill(0)
      let err = 0
      let used = 0
      for (let k = 0; k < nPairs; k++) {
        if (d2s[k] > cut) continue
        const j = pj[k]
        if (normalState[j] === 0) {
          const n = estimateNormal(grid, j, radius)
          if (n) {
            normals[j * 3] = n[0]; normals[j * 3 + 1] = n[1]; normals[j * 3 + 2] = n[2]
            normalState[j] = 1
          } else normalState[j] = 2
        }
        if (normalState[j] !== 1) continue
        const i = pi[k] * 3
        const px = world[i] - cx, py = world[i + 1] - cy, pz = world[i + 2] - cz
        const nx = normals[j * 3], ny = normals[j * 3 + 1], nz = normals[j * 3 + 2]
        const r = nx * (world[i] - tgt[j * 3]) + ny * (world[i + 1] - tgt[j * 3 + 1]) + nz * (world[i + 2] - tgt[j * 3 + 2])
        const J = [py * nz - pz * ny, pz * nx - px * nz, px * ny - py * nx, nx, ny, nz]
        for (let a = 0; a < 6; a++) {
          b[a] -= J[a] * r
          for (let q = 0; q < 6; q++) A[a][q] += J[a] * J[q]
        }
        err += r * r
        used++
      }
      if (used < 30) break
      // light damping keeps under-constrained directions (e.g. sliding along a wall) stable
      const tr = (A[0][0] + A[1][1] + A[2][2] + A[3][3] + A[4][4] + A[5][5]) / 6
      for (let a = 0; a < 6; a++) A[a][a] += tr * 1e-6
      const x = solve6(A, b)
      if (!x) break
      const dq = quatFromRotVec([x[0], x[1], x[2]])
      const dR = quatToMat3(dq)
      const tc = [T.position[0] - cx, T.position[1] - cy, T.position[2] - cz]
      const rt = mat3MulVec(dR, tc)
      T = {
        position: [rt[0] + cx + x[3], rt[1] + cy + x[4], rt[2] + cz + x[5]],
        rotation: quatMul(dq, T.rotation),
        scale: T.scale
      }
      rms = Math.sqrt(err / used)
      if (onProgress) onProgress(Math.min(0.99, iterTotal / maxIter), { rms, inliers })
      const move = Math.hypot(
        T.position[0] - prev.position[0],
        T.position[1] - prev.position[1],
        T.position[2] - prev.position[2]
      )
      const dot = Math.abs(
        T.rotation[0] * prev.rotation[0] + T.rotation[1] * prev.rotation[1] +
          T.rotation[2] * prev.rotation[2] + T.rotation[3] * prev.rotation[3]
      )
      if (move < radius * 0.005 && dot > 1 - 1e-10 && T.scale === prev.scale) break
    }
  }
  return { transform: T, rms, inlierFraction: inliers, sceneSize }
}

// ---------------------------------------------------------------------------------------------
// Export

/**
 * Write the stitched PLY. scans: [{ path, transform, name }] in priority order (first wins in
 * overlaps when trimRadius > 0).
 */
function exportStitched({ scans, outPath, trimRadius = 0, onProgress }) {
  const headers = scans.map((s) => readHeader(s.path))
  const schema = buildOutputSchema(headers)
  const maps = headers.map((h) => buildMapping(schema, h))
  const transforms = scans.map((s) => normalizeTransform(s.transform))
  const deleted = scans.map((s) => s.deleted || null)
  const totalIn = headers.reduce((s, h) => s + h.count, 0)
  const nOut = schema.names.length
  const K = schema.K

  // Pass 1 (only when trimming): decide which splats survive.
  let keepMasks = null
  let totalOut = 0
  for (let k = 0; k < headers.length; k++) {
    const d = deleted[k]
    let n = headers[k].count
    if (d) for (let i = 0; i < d.length; i++) n -= d[i]
    totalOut += n
  }
  const work = trimRadius > 0 ? totalIn * 2 : totalIn
  let processed = 0
  const report = (stage) => onProgress && onProgress(Math.min(0.999, processed / work), stage)

  if (trimRadius > 0) {
    keepMasks = []
    totalOut = 0
    const owner = new VoxelHash(trimRadius, 1 << 16)
    for (let s = 0; s < headers.length; s++) {
      const h = headers[s]
      const mask = new Uint8Array(h.count)
      const T = transforms[s]
      const R = quatToMat3(T.rotation)
      const { x: xi, y: yi, z: zi, opacity: oi } = h.index
      const np = h.props.length
      forEachChunk(h, (v, n, first) => {
        const del = deleted[s]
        for (let i = 0; i < n; i++) {
          if (del && del[first + i]) continue
          const o = i * np
          const lx = v[o + xi] * T.scale
          const ly = v[o + yi] * T.scale
          const lz = v[o + zi] * T.scale
          const x = R[0] * lx + R[1] * ly + R[2] * lz + T.position[0]
          const y = R[3] * lx + R[4] * ly + R[5] * lz + T.position[1]
          const z = R[6] * lx + R[7] * ly + R[8] * lz + T.position[2]
          const ix = Math.floor(x / trimRadius)
          const iy = Math.floor(y / trimRadius)
          const iz = Math.floor(z / trimRadius)
          const slot = owner.find(ix, iy, iz)
          if (slot >= 0 && owner.vals[slot] !== s) continue // already covered by an earlier scan
          mask[first + i] = 1
          totalOut++
          if (slot < 0 && v[o + oi] > SOLID_OPACITY_LOGIT) owner.insert(ix, iy, iz, s)
        }
        processed += n
        report('Finding overlap')
      })
      keepMasks.push(mask)
    }
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  const tmpPath = outPath + '.partial'
  const fd = fs.openSync(tmpPath, 'w')
  const kept = []
  try {
    const head = Buffer.from(headerText(schema.names, totalOut), 'latin1')
    fs.writeSync(fd, head)
    let pos = head.length
    const chunk = 65536
    const outBuf = new Float32Array(chunk * nOut)
    const outBytes = new Uint8Array(outBuf.buffer)
    const row = new Float32Array(nOut)
    const ix = schema.index

    for (let s = 0; s < headers.length; s++) {
      const h = headers[s]
      const map = maps[s]
      const T = transforms[s]
      const R = quatToMat3(T.rotation)
      const logS = Math.log(T.scale)
      const shM = K > 0 ? shRotationMatrices(T.rotation) : null
      const mask = keepMasks ? keepMasks[s] : null
      const del = deleted[s]
      const np = h.props.length
      let keptHere = 0
      const tmp = new Float64Array(7)

      forEachChunk(h, (v, n, first) => {
        let w = 0
        for (let i = 0; i < n; i++) {
          if (mask && !mask[first + i]) continue
          if (del && del[first + i]) continue
          const o = i * np
          for (let k = 0; k < nOut; k++) row[k] = map[k] >= 0 ? v[o + map[k]] : 0

          // position
          const lx = row[0] * T.scale
          const ly = row[1] * T.scale
          const lz = row[2] * T.scale
          row[0] = R[0] * lx + R[1] * ly + R[2] * lz + T.position[0]
          row[1] = R[3] * lx + R[4] * ly + R[5] * lz + T.position[1]
          row[2] = R[6] * lx + R[7] * ly + R[8] * lz + T.position[2]

          // normals
          if (schema.hasNormals) {
            const a = ix.nx
            const nx = row[a]
            const ny = row[a + 1]
            const nz = row[a + 2]
            row[a] = R[0] * nx + R[1] * ny + R[2] * nz
            row[a + 1] = R[3] * nx + R[4] * ny + R[5] * nz
            row[a + 2] = R[6] * nx + R[7] * ny + R[8] * nz
          }

          // orientation: q' = qR * q   (PLY stores w, x, y, z)
          const r0 = ix.rot_0
          const q = quatMul(T.rotation, [row[r0 + 1], row[r0 + 2], row[r0 + 3], row[r0]])
          row[r0] = q[3]
          row[r0 + 1] = q[0]
          row[r0 + 2] = q[1]
          row[r0 + 3] = q[2]

          // scale (log space)
          if (logS !== 0) {
            row[ix.scale_0] += logS
            row[ix.scale_1] += logS
            row[ix.scale_2] += logS
          }

          // view-dependent colour (SH bands 1..3, channel-major f_rest layout)
          if (shM) {
            const base = ix.f_rest_0
            for (let c = 0; c < 3; c++) {
              const cb = base + c * K
              let start = 0
              for (let l = 1; l <= 3; l++) {
                const k = 2 * l + 1
                if (start + k > K) break
                const M = shM[l - 1]
                for (let a = 0; a < k; a++) {
                  let acc = 0
                  for (let b = 0; b < k; b++) acc += M[a * k + b] * row[cb + start + b]
                  tmp[a] = acc
                }
                for (let a = 0; a < k; a++) row[cb + start + a] = tmp[a]
                start += k
              }
            }
          }

          outBuf.set(row, w * nOut)
          w++
        }
        if (w > 0) {
          const bytes = w * nOut * 4
          fs.writeSync(fd, outBytes, 0, bytes, pos)
          pos += bytes
          keptHere += w
        }
        processed += n
        report('Writing')
      })
      kept.push({ name: scans[s].name || path.basename(h.path), input: h.count, kept: keptHere })
    }
    fs.closeSync(fd)
  } catch (err) {
    try { fs.closeSync(fd) } catch (_) {}
    try { fs.unlinkSync(tmpPath) } catch (_) {}
    throw err
  }
  fs.renameSync(tmpPath, outPath)
  return {
    outPath,
    count: totalOut,
    bytes: fs.statSync(outPath).size,
    properties: schema.names.length,
    shDegree: K >= 15 ? 3 : K >= 8 ? 2 : K >= 3 ? 1 : 0,
    perScan: kept
  }
}


// ---------------------------------------------------------------------------------------------
// Clean-up: screen-space selection and filtered copies

/**
 * Screen-space splat selection on the full file (every splat, through all depths, like
 * SuperSplat's rectangle / lasso / brush).
 *  cam: { pos, f, r, u (view space), tanHalf, aspect, w, h }, flip: view = (-x, -y, z)
 *  shape: { type: 'rect', x0, y0, x1, y1 } | { type: 'poly', pts } | { type: 'brush', pts, radius } | { type: 'all' }
 *  op: 'set' | 'add' | 'remove' | 'invert'
 * Returns the new selection mask, count, and (a capped subset of) selected local positions.
 */
function selectSplats({ path: plyPath, transform, flip, cam, shape, op, sel, del, maxHighlight = 150000, onProgress }) {
  const header = readHeader(plyPath)
  const n = header.count
  const out = sel && sel.length === n ? sel : new Uint8Array(n)
  const T = normalizeTransform(transform)
  const R = quatToMat3(T.rotation)
  const { x: xi, y: yi, z: zi } = header.index
  const np = header.props.length
  const [px, py, pz] = cam.pos
  const [fx, fy, fz] = cam.f
  const [rx, ry, rz] = cam.r
  const [ux, uy, uz] = cam.u
  const kx = cam.tanHalf * cam.aspect
  const ky = cam.tanHalf
  const W = cam.w
  const H = cam.h

  // shape test
  let inside
  let prism = null
  if (shape.type === 'prism') {
    // Footprint polygon on the plane across the walk-up axis (view space): keep everything above
    // and below it. `outside: true` selects what lies outside (to be cut away).
    const P = shape.pts
    const e1 = shape.e1
    const e2 = shape.e2
    const margin = Math.max(0, Number(shape.margin) || 0)
    const m2 = margin * margin
    let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity
    for (const [x, y] of P) {
      bx0 = Math.min(bx0, x); by0 = Math.min(by0, y); bx1 = Math.max(bx1, x); by1 = Math.max(by1, y)
    }
    const inPoly = (u, v) => {
      let c = false
      for (let i = 0, j = P.length - 1; i < P.length; j = i++) {
        const [xi2, yi2] = P[i]
        const [xj, yj] = P[j]
        if (yi2 > v !== yj > v && u < ((xj - xi2) * (v - yi2)) / (yj - yi2) + xi2) c = !c
      }
      return c
    }
    const nearEdge = (u, v) => {
      for (let i = 0, j = P.length - 1; i < P.length; j = i++) {
        const [ax, ay] = P[j]
        const [bx, by] = P[i]
        const dx = bx - ax
        const dy = by - ay
        const L = dx * dx + dy * dy || 1
        const t = Math.max(0, Math.min(1, ((u - ax) * dx + (v - ay) * dy) / L))
        const ex = ax + t * dx - u
        const ey = ay + t * dy - v
        if (ex * ex + ey * ey <= m2) return true
      }
      return false
    }
    prism = (x, y, z) => {
      const u = x * e1[0] + y * e1[1] + z * e1[2]
      const v = x * e2[0] + y * e2[1] + z * e2[2]
      let isIn = false
      if (u >= bx0 - margin && u <= bx1 + margin && v >= by0 - margin && v <= by1 + margin) {
        isIn = inPoly(u, v) || (margin > 0 && nearEdge(u, v))
      }
      return shape.outside ? !isIn : isIn
    }
    inside = () => false
  } else if (shape.type === 'all') inside = () => true
  else if (shape.type === 'rect') {
    const x0 = Math.min(shape.x0, shape.x1)
    const x1 = Math.max(shape.x0, shape.x1)
    const y0 = Math.min(shape.y0, shape.y1)
    const y1 = Math.max(shape.y0, shape.y1)
    inside = (sx, sy) => sx >= x0 && sx <= x1 && sy >= y0 && sy <= y1
  } else if (shape.type === 'poly') {
    const P = shape.pts
    let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity
    for (const [x, y] of P) {
      bx0 = Math.min(bx0, x); by0 = Math.min(by0, y); bx1 = Math.max(bx1, x); by1 = Math.max(by1, y)
    }
    inside = (sx, sy) => {
      if (sx < bx0 || sx > bx1 || sy < by0 || sy > by1) return false
      let c = false
      for (let i = 0, j = P.length - 1; i < P.length; j = i++) {
        const [xi2, yi2] = P[i]
        const [xj, yj] = P[j]
        if (yi2 > sy !== yj > sy && sx < ((xj - xi2) * (sy - yi2)) / (yj - yi2) + xi2) c = !c
      }
      return c
    }
  } else if (shape.type === 'brush') {
    const r = Math.max(1, shape.radius)
    const r2 = r * r
    const grid = new Map()
    for (const [x, y] of shape.pts) {
      const key = Math.floor(x / r) + ',' + Math.floor(y / r)
      if (!grid.has(key)) grid.set(key, [])
      grid.get(key).push(x, y)
    }
    inside = (sx, sy) => {
      const cx = Math.floor(sx / r)
      const cy = Math.floor(sy / r)
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          const l = grid.get(cx + dx + ',' + (cy + dy))
          if (!l) continue
          for (let k = 0; k < l.length; k += 2) {
            const ex = l[k] - sx
            const ey = l[k + 1] - sy
            if (ex * ex + ey * ey <= r2) return true
          }
        }
      }
      return false
    }
  } else throw new Error('Unknown selection shape')

  if (op === 'set') out.fill(0)
  let hl = []
  let hlStride = 1
  let hlCounter = 0
  let count = 0
  let last = 0
  forEachChunk(header, (v, m, first) => {
    for (let i = 0; i < m; i++) {
      const idx = first + i
      if (del && del[idx]) {
        out[idx] = 0
        continue
      }
      let hit = false
      if (shape.type === 'all') hit = true
      else {
        const o = i * np
        const lx = v[o + xi] * T.scale
        const ly = v[o + yi] * T.scale
        const lz = v[o + zi] * T.scale
        let wx = R[0] * lx + R[1] * ly + R[2] * lz + T.position[0]
        let wy = R[3] * lx + R[4] * ly + R[5] * lz + T.position[1]
        const wz = R[6] * lx + R[7] * ly + R[8] * lz + T.position[2]
        if (flip) {
          wx = -wx
          wy = -wy
        }
        if (prism) {
          hit = prism(wx, wy, wz)
        } else {
        const dx = wx - px
        const dy = wy - py
        const dz = wz - pz
        const z = dx * fx + dy * fy + dz * fz
        if (z > 1e-4) {
          const sx = (((dx * rx + dy * ry + dz * rz) / (z * kx)) + 1) * 0.5 * W
          const sy = (1 - (dx * ux + dy * uy + dz * uz) / (z * ky)) * 0.5 * H
          hit = inside(sx, sy)
        }
        }
      }
      if (op === 'invert') out[idx] = out[idx] ? 0 : 1
      else if (hit) out[idx] = op === 'remove' ? 0 : 1
      if (out[idx]) {
        count++
        if (hlCounter++ % hlStride === 0) {
          const o = i * np
          hl.push(v[o + xi], v[o + yi], v[o + zi])
          if (hl.length / 3 >= maxHighlight) {
            // keep every other one and halve the rate
            const half = []
            for (let k = 0; k < hl.length; k += 6) half.push(hl[k], hl[k + 1], hl[k + 2])
            hl = half
            hlStride *= 2
          }
        }
      }
    }
    if (onProgress && first - last > 500000) {
      last = first
      onProgress(first / n)
    }
  })
  return { sel: out, count, highlight: Float32Array.from(hl) }
}

/** Write a copy of the PLY without the deleted splats (byte-exact rows). */
function writeFiltered({ path: plyPath, del, outPath }) {
  const header = readHeader(plyPath)
  const fdIn = fs.openSync(plyPath, 'r')
  let kept = 0
  for (let i = 0; i < header.count; i++) if (!del[i]) kept++
  const headBuf = Buffer.alloc(header.dataOffset)
  fs.readSync(fdIn, headBuf, 0, header.dataOffset, 0)
  // Only the vertex block is copied, so drop any element listed before it as well.
  let headText = headBuf.toString('latin1')
  const endIdx = headText.search(/end_header\r?\n/)
  headText = headText.slice(0, endIdx) + headText.slice(endIdx).replace(/^end_header\r?\n[\s\S]*$/, 'end_header\n')
  headText = headText.replace(/element\s+vertex\s+\d+/, `element vertex ${kept}`)
  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  const tmp = outPath + '.partial'
  const fdOut = fs.openSync(tmp, 'w')
  try {
    const hb = Buffer.from(headText, 'latin1')
    fs.writeSync(fdOut, hb)
    let pos = hb.length
    const chunk = 65536
    const inBuf = Buffer.allocUnsafe(chunk * header.stride)
    const outBuf = Buffer.allocUnsafe(chunk * header.stride)
    for (let done = 0; done < header.count; done += chunk) {
      const m = Math.min(chunk, header.count - done)
      fs.readSync(fdIn, inBuf, 0, m * header.stride, header.dataOffset + done * header.stride)
      let w = 0
      for (let i = 0; i < m; i++) {
        if (del[done + i]) continue
        inBuf.copy(outBuf, w * header.stride, i * header.stride, (i + 1) * header.stride)
        w++
      }
      if (w) {
        fs.writeSync(fdOut, outBuf, 0, w * header.stride, pos)
        pos += w * header.stride
      }
    }
  } finally {
    fs.closeSync(fdIn)
    fs.closeSync(fdOut)
  }
  fs.renameSync(tmp, outPath)
  return { outPath, kept }
}

/**
 * "Hide under": mark the splats of each target scan that sit inside space the source scan
 * already fills (same voxel, size = radius, in stitched coordinates). Returns one mask per target.
 */
function overlapMasks({ source, targets, radius, onProgress }) {
  const cell = Math.max(1e-4, radius)
  const occ = new VoxelHash(cell, 1 << 16)
  const toWorld = (T) => {
    const R = quatToMat3(T.rotation)
    return (x, y, z) => {
      const lx = x * T.scale
      const ly = y * T.scale
      const lz = z * T.scale
      return [
        R[0] * lx + R[1] * ly + R[2] * lz + T.position[0],
        R[3] * lx + R[4] * ly + R[5] * lz + T.position[1],
        R[6] * lx + R[7] * ly + R[8] * lz + T.position[2]
      ]
    }
  }
  const sh = readHeader(source.path)
  const total = sh.count + targets.reduce((n, t) => n + readHeader(t.path).count, 0)
  let done = 0
  let last = 0
  const tick = (n) => {
    done += n
    if (onProgress && done - last > 300000) {
      last = done
      onProgress(done / total)
    }
  }
  {
    const w = toWorld(normalizeTransform(source.transform))
    const { x: xi, y: yi, z: zi, opacity: oi } = sh.index
    const np = sh.props.length
    forEachChunk(sh, (v, n, first) => {
      for (let i = 0; i < n; i++) {
        if (source.del && source.del[first + i]) continue
        const o = i * np
        if (!(v[o + oi] > SAMPLE_OPACITY_LOGIT)) continue
        const p = w(v[o + xi], v[o + yi], v[o + zi])
        occ.insert(Math.floor(p[0] / cell), Math.floor(p[1] / cell), Math.floor(p[2] / cell), 1)
      }
      tick(n)
    })
  }
  const masks = []
  const counts = []
  for (const t of targets) {
    const h = readHeader(t.path)
    const mask = new Uint8Array(h.count)
    const w = toWorld(normalizeTransform(t.transform))
    const { x: xi, y: yi, z: zi } = h.index
    const np = h.props.length
    let c = 0
    forEachChunk(h, (v, n, first) => {
      for (let i = 0; i < n; i++) {
        if (t.del && t.del[first + i]) continue
        const o = i * np
        const p = w(v[o + xi], v[o + yi], v[o + zi])
        if (occ.find(Math.floor(p[0] / cell), Math.floor(p[1] / cell), Math.floor(p[2] / cell)) >= 0) {
          mask[first + i] = 1
          c++
        }
      }
      tick(n)
    })
    masks.push(mask)
    counts.push(c)
  }
  return { masks, counts }
}

module.exports = {
  VoxelHash,
  overlapMasks,
  selectSplats,
  writeFiltered,
  PointGrid,
  sampleScan,
  robustBounds,
  pickRay,
  icp,
  exportStitched,
  sigmoid
}
