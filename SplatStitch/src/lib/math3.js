/**
 * Small 3D math kit for stitching. Quaternions are [x, y, z, w] (PlayCanvas order).
 * A scan transform is { position: [x,y,z], rotation: [x,y,z,w], scale: number } and maps
 * local PLY coordinates to stitched coordinates as  p' = position + R(rotation) * (scale * p).
 */

const IDENTITY = Object.freeze({ position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: 1 })

function quatNormalize(q) {
  const l = Math.hypot(q[0], q[1], q[2], q[3]) || 1
  return [q[0] / l, q[1] / l, q[2] / l, q[3] / l]
}

/** Hamilton product a * b (apply b first, then a). */
function quatMul(a, b) {
  const [ax, ay, az, aw] = a
  const [bx, by, bz, bw] = b
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz
  ]
}

/** Row-major 3x3 rotation matrix from quaternion. */
function quatToMat3(q) {
  const [x, y, z, w] = quatNormalize(q)
  return [
    1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w),
    2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w),
    2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)
  ]
}

function mat3MulVec(m, v) {
  return [
    m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
    m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
    m[6] * v[0] + m[7] * v[1] + m[8] * v[2]
  ]
}

function mat3Transpose(m) {
  return [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]]
}

function normalizeTransform(t) {
  const tr = t || IDENTITY
  return {
    position: [...(tr.position || [0, 0, 0])].map(Number),
    rotation: quatNormalize((tr.rotation || [0, 0, 0, 1]).map(Number)),
    scale: Number(tr.scale) > 0 ? Number(tr.scale) : 1
  }
}

function applyTransform(t, p) {
  const m = quatToMat3(t.rotation)
  const r = mat3MulVec(m, [p[0] * t.scale, p[1] * t.scale, p[2] * t.scale])
  return [r[0] + t.position[0], r[1] + t.position[1], r[2] + t.position[2]]
}

function invertApply(t, p) {
  const mt = mat3Transpose(quatToMat3(t.rotation))
  const r = mat3MulVec(mt, [p[0] - t.position[0], p[1] - t.position[1], p[2] - t.position[2]])
  return [r[0] / t.scale, r[1] / t.scale, r[2] / t.scale]
}

/** Transform a packed xyz Float32Array (returns new array). */
function transformPoints(t, pts) {
  const m = quatToMat3(t.rotation)
  const s = t.scale
  const [tx, ty, tz] = t.position
  const out = new Float32Array(pts.length)
  for (let i = 0; i < pts.length; i += 3) {
    const x = pts[i] * s
    const y = pts[i + 1] * s
    const z = pts[i + 2] * s
    out[i] = m[0] * x + m[1] * y + m[2] * z + tx
    out[i + 1] = m[3] * x + m[4] * y + m[5] * z + ty
    out[i + 2] = m[6] * x + m[7] * y + m[8] * z + tz
  }
  return out
}

/** Jacobi eigen-decomposition of a symmetric n x n matrix (array of rows). */
function jacobiEigen(Ain) {
  const n = Ain.length
  const A = Ain.map((r) => r.slice())
  const V = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)))
  for (let sweep = 0; sweep < 100; sweep++) {
    let off = 0
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) off += A[i][j] * A[i][j]
    if (off < 1e-22) break
    for (let p = 0; p < n; p++) {
      for (let q = p + 1; q < n; q++) {
        if (Math.abs(A[p][q]) < 1e-300) continue
        const theta = (A[q][q] - A[p][p]) / (2 * A[p][q])
        const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1))
        const c = 1 / Math.sqrt(t * t + 1)
        const s = t * c
        for (let k = 0; k < n; k++) {
          const akp = A[k][p]
          const akq = A[k][q]
          A[k][p] = c * akp - s * akq
          A[k][q] = s * akp + c * akq
        }
        for (let k = 0; k < n; k++) {
          const apk = A[p][k]
          const aqk = A[q][k]
          A[p][k] = c * apk - s * aqk
          A[q][k] = s * apk + c * aqk
        }
        for (let k = 0; k < n; k++) {
          const vkp = V[k][p]
          const vkq = V[k][q]
          V[k][p] = c * vkp - s * vkq
          V[k][q] = s * vkp + c * vkq
        }
      }
    }
  }
  return { values: A.map((r, i) => r[i]), vectors: V }
}

/**
 * Best-fit similarity transform mapping src[i] -> dst[i] (Horn's quaternion method).
 * src / dst are packed xyz arrays of equal length; weights optional.
 */
function fitTransform(src, dst, { allowScale = false } = {}) {
  const n = src.length / 3
  if (n < 3) throw new Error('Need at least 3 point pairs.')
  let cs = [0, 0, 0]
  let cd = [0, 0, 0]
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < 3; k++) {
      cs[k] += src[i * 3 + k]
      cd[k] += dst[i * 3 + k]
    }
  }
  cs = cs.map((v) => v / n)
  cd = cd.map((v) => v / n)
  const S = [0, 0, 0, 0, 0, 0, 0, 0, 0]
  let ss = 0
  let sd = 0
  for (let i = 0; i < n; i++) {
    const a = [src[i * 3] - cs[0], src[i * 3 + 1] - cs[1], src[i * 3 + 2] - cs[2]]
    const b = [dst[i * 3] - cd[0], dst[i * 3 + 1] - cd[1], dst[i * 3 + 2] - cd[2]]
    ss += a[0] * a[0] + a[1] * a[1] + a[2] * a[2]
    sd += b[0] * b[0] + b[1] * b[1] + b[2] * b[2]
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) S[r * 3 + c] += a[r] * b[c]
  }
  if (ss < 1e-18) throw new Error('Points are all in the same place — pick spots further apart.')
  const [Sxx, Sxy, Sxz, Syx, Syy, Syz, Szx, Szy, Szz] = S
  const N = [
    [Sxx + Syy + Szz, Syz - Szy, Szx - Sxz, Sxy - Syx],
    [Syz - Szy, Sxx - Syy - Szz, Sxy + Syx, Szx + Sxz],
    [Szx - Sxz, Sxy + Syx, -Sxx + Syy - Szz, Syz + Szy],
    [Sxy - Syx, Szx + Sxz, Syz + Szy, -Sxx - Syy + Szz]
  ]
  const { values, vectors } = jacobiEigen(N)
  let best = 0
  for (let i = 1; i < 4; i++) if (values[i] > values[best]) best = i
  // eigenvector is (w, x, y, z)
  const q = quatNormalize([vectors[1][best], vectors[2][best], vectors[3][best], vectors[0][best]])
  const R = quatToMat3(q)
  let scale = 1
  if (allowScale) {
    // Umeyama-style scale: sum(dst' . R src') / sum |src'|^2
    let num = 0
    for (let i = 0; i < n; i++) {
      const a = [src[i * 3] - cs[0], src[i * 3 + 1] - cs[1], src[i * 3 + 2] - cs[2]]
      const b = [dst[i * 3] - cd[0], dst[i * 3 + 1] - cd[1], dst[i * 3 + 2] - cd[2]]
      const ra = mat3MulVec(R, a)
      num += ra[0] * b[0] + ra[1] * b[1] + ra[2] * b[2]
    }
    scale = num / ss
    if (!(scale > 0)) scale = Math.sqrt(sd / ss)
  }
  const rc = mat3MulVec(R, cs)
  const position = [cd[0] - scale * rc[0], cd[1] - scale * rc[1], cd[2] - scale * rc[2]]
  const t = { position, rotation: q, scale }
  let err = 0
  for (let i = 0; i < n; i++) {
    const p = applyTransform(t, [src[i * 3], src[i * 3 + 1], src[i * 3 + 2]])
    err += (p[0] - dst[i * 3]) ** 2 + (p[1] - dst[i * 3 + 1]) ** 2 + (p[2] - dst[i * 3 + 2]) ** 2
  }
  return { transform: t, rms: Math.sqrt(err / n) }
}

// ---------------------------------------------------------------------------------------------
// Spherical harmonics (3DGS real-SH convention, bands 1..3)

const C1 = 0.4886025119029199
const C2 = [1.0925484305920792, -1.0925484305920792, 0.31539156525252005, -1.0925484305920792, 0.5462742152960396]
const C3 = [
  -0.5900435899266435, 2.890611442640554, -0.4570457994644658, 0.3731763325901154,
  -0.4570457994644658, 1.445305721320277, -0.5900435899266435
]

function shBand(l, d) {
  const [x, y, z] = d
  if (l === 1) return [-C1 * y, C1 * z, -C1 * x]
  const xx = x * x
  const yy = y * y
  const zz = z * z
  if (l === 2) {
    return [C2[0] * x * y, C2[1] * y * z, C2[2] * (2 * zz - xx - yy), C2[3] * x * z, C2[4] * (xx - yy)]
  }
  return [
    C3[0] * y * (3 * xx - yy),
    C3[1] * x * y * z,
    C3[2] * y * (4 * zz - xx - yy),
    C3[3] * z * (2 * zz - 3 * xx - 3 * yy),
    C3[4] * x * (4 * zz - xx - yy),
    C3[5] * z * (xx - yy),
    C3[6] * x * (xx - 3 * yy)
  ]
}

function solveLinear(A, B) {
  // Solve A X = B (A: n x n, B: n x m) by Gauss-Jordan with partial pivoting.
  const n = A.length
  const m = B[0].length
  const M = A.map((r, i) => [...r, ...B[i]])
  for (let c = 0; c < n; c++) {
    let piv = c
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r
    ;[M[c], M[piv]] = [M[piv], M[c]]
    const d = M[c][c]
    for (let k = 0; k < n + m; k++) M[c][k] /= d
    for (let r = 0; r < n; r++) {
      if (r === c) continue
      const f = M[r][c]
      if (f === 0) continue
      for (let k = 0; k < n + m; k++) M[r][k] -= f * M[c][k]
    }
  }
  return M.map((r) => r.slice(n))
}

/**
 * Per-band matrices that rotate SH coefficients: c' = M_l c for a scene rotated by R.
 * Returns [M1, M2, M3] as row-major arrays of size (2l+1)^2.
 */
function shRotationMatrices(rotationQuat) {
  const R = quatToMat3(rotationQuat)
  const Rt = mat3Transpose(R)
  const dirs = []
  const N = 64
  for (let i = 0; i < N; i++) {
    const y = 1 - (2 * (i + 0.5)) / N
    const r = Math.sqrt(1 - y * y)
    const phi = i * Math.PI * (3 - Math.sqrt(5))
    dirs.push([Math.cos(phi) * r, y, Math.sin(phi) * r])
  }
  const out = []
  for (let l = 1; l <= 3; l++) {
    const k = 2 * l + 1
    const A = dirs.map((d) => shBand(l, d))
    const B = dirs.map((d) => shBand(l, mat3MulVec(Rt, d)))
    const AtA = Array.from({ length: k }, () => new Array(k).fill(0))
    const AtB = Array.from({ length: k }, () => new Array(k).fill(0))
    for (let i = 0; i < N; i++) {
      for (let a = 0; a < k; a++) {
        for (let b = 0; b < k; b++) {
          AtA[a][b] += A[i][a] * A[i][b]
          AtB[a][b] += A[i][a] * B[i][b]
        }
      }
    }
    const M = solveLinear(AtA, AtB)
    out.push(Float64Array.from(M.flat()))
  }
  return out
}

module.exports = {
  IDENTITY,
  quatNormalize,
  quatMul,
  quatToMat3,
  mat3MulVec,
  mat3Transpose,
  normalizeTransform,
  applyTransform,
  invertApply,
  transformPoints,
  fitTransform,
  jacobiEigen,
  shBand,
  shRotationMatrices
}
