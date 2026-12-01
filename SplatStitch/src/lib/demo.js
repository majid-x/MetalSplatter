/**
 * Demo data: one furnished room captured as two overlapping "scans". Scan B is saved in its
 * own coordinate frame (shifted and turned), the way two separate captures come out, so it
 * has to be aligned before stitching.
 */

const fs = require('fs')
const path = require('path')
const { headerText } = require('./ply')
const { applyTransform, quatNormalize } = require('./math3')

const PROPS = [
  'x', 'y', 'z', 'nx', 'ny', 'nz', 'f_dc_0', 'f_dc_1', 'f_dc_2',
  ...Array.from({ length: 45 }, (_, i) => `f_rest_${i}`),
  'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3'
]
const C0 = 0.28209479177387814

function rng(seed) {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Axis-aligned box surfaces as quads: [origin, edgeU, edgeV, colour]. Y is down (3DGS style). */
function boxQuads(min, max, color, { skipBottom = false, inward = false } = {}) {
  const [x0, y0, z0] = min
  const [x1, y1, z1] = max
  const q = [
    [[x0, y0, z0], [x1 - x0, 0, 0], [0, 0, z1 - z0]],
    [[x0, y0, z0], [x1 - x0, 0, 0], [0, y1 - y0, 0]],
    [[x0, y0, z1], [x1 - x0, 0, 0], [0, y1 - y0, 0]],
    [[x0, y0, z0], [0, 0, z1 - z0], [0, y1 - y0, 0]],
    [[x1, y0, z0], [0, 0, z1 - z0], [0, y1 - y0, 0]]
  ]
  if (!skipBottom) q.push([[x0, y1, z0], [x1 - x0, 0, 0], [0, 0, z1 - z0]])
  return q.map((v) => [...v, color, inward])
}

function sceneQuads() {
  // Room 7 x 2.6 x 4.5 m. Floor at y = 0, ceiling at y = -2.6 (y down).
  const quads = []
  const room = boxQuads([-3.5, -2.6, -2.25], [3.5, 0, 2.25], null, { inward: true })
  const roomColors = [
    [0.82, 0.8, 0.76], // ceiling
    [0.55, 0.62, 0.72], // back wall
    [0.72, 0.6, 0.5], // front wall
    [0.6, 0.7, 0.58], // left wall
    [0.75, 0.66, 0.5], // right wall
    [0.42, 0.33, 0.25] // floor
  ]
  // No ceiling and no front wall, so the room can be looked into from outside (dollhouse view).
  room.forEach((q, i) => {
    if (i === 0 || i === 2) return
    quads.push([q[0], q[1], q[2], roomColors[i]])
  })
  quads.push(...boxQuads([-1.0, -0.75, -0.5], [0.6, -0.72, 0.4], [0.5, 0.32, 0.2])) // table top
  quads.push(...boxQuads([-0.95, -0.72, -0.45], [-0.85, 0, -0.35], [0.3, 0.2, 0.12]))
  quads.push(...boxQuads([0.45, -0.72, 0.25], [0.55, 0, 0.35], [0.3, 0.2, 0.12]))
  quads.push(...boxQuads([2.4, -1.9, -2.2], [3.4, 0, -1.6], [0.25, 0.35, 0.55], { skipBottom: true })) // cabinet
  quads.push(...boxQuads([-3.4, -0.9, 1.2], [-2.2, 0, 2.2], [0.6, 0.18, 0.2], { skipBottom: true })) // sofa
  quads.push(...boxQuads([-0.2, -2.6, -2.2], [0.2, 0, -1.8], [0.85, 0.85, 0.82], { skipBottom: true })) // column
  quads.push(...boxQuads([1.2, -1.2, 1.6], [2.0, 0, 2.2], [0.35, 0.5, 0.35], { skipBottom: true })) // shelf
  quads.push(...boxQuads([-2.0, -1.6, -2.24], [-0.8, -0.8, -2.2], [0.9, 0.7, 0.2])) // painting
  return quads
}

function generatePoints(density, seed) {
  const rand = rng(seed)
  const pts = []
  for (const [o, u, v, color] of sceneQuads()) {
    const area = Math.hypot(
      u[1] * v[2] - u[2] * v[1],
      u[2] * v[0] - u[0] * v[2],
      u[0] * v[1] - u[1] * v[0]
    )
    const n = Math.max(1, Math.round(area * density))
    const nrm = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]].map((c) => c / (area || 1))
    for (let i = 0; i < n; i++) {
      const a = rand()
      const b = rand()
      // +1.5 on y (y is down): the origin sits at eye height above the floor, like a real capture
      const p = [o[0] + u[0] * a + v[0] * b, o[1] + u[1] * a + v[1] * b + 1.5, o[2] + u[2] * a + v[2] * b]
      // texture: stripes + noise so overlaps are visible
      const stripe = 0.08 * Math.sin((p[0] + p[2]) * 9) + 0.06 * Math.sin(p[1] * 13)
      const noise = (rand() - 0.5) * 0.08
      const c = color.map((ch) => Math.min(1, Math.max(0, ch + stripe + noise)))
      pts.push({ p, n: nrm, c })
    }
  }
  return pts
}

function writeScan(outPath, points, transform) {
  const fpv = PROPS.length
  const buf = new Float32Array(points.length * fpv)
  const idx = Object.fromEntries(PROPS.map((p, i) => [p, i]))
  const s = Math.log(0.012)
  points.forEach((pt, i) => {
    const o = i * fpv
    const p = transform ? applyTransform(transform, pt.p) : pt.p
    buf[o] = p[0]
    buf[o + 1] = p[1]
    buf[o + 2] = p[2]
    buf[o + 3] = pt.n[0]
    buf[o + 4] = pt.n[1]
    buf[o + 5] = pt.n[2]
    buf[o + idx.f_dc_0] = (pt.c[0] - 0.5) / C0
    buf[o + idx.f_dc_1] = (pt.c[1] - 0.5) / C0
    buf[o + idx.f_dc_2] = (pt.c[2] - 0.5) / C0
    buf[o + idx.opacity] = 4
    buf[o + idx.scale_0] = s
    buf[o + idx.scale_1] = s
    buf[o + idx.scale_2] = s
    buf[o + idx.rot_0] = 1
  })
  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  fs.writeFileSync(
    outPath,
    Buffer.concat([Buffer.from(headerText(PROPS, points.length), 'latin1'), Buffer.from(buf.buffer)])
  )
  return outPath
}

/** Writes demo_scan_A.ply and demo_scan_B.ply into dir; returns their paths. */
function writeDemoScans(dir, density = 2500) {
  // Separate random samples per scan, like two real captures of the same surfaces.
  const a = generatePoints(density, 7).filter((p) => p.p[0] < 1.2)
  const b = generatePoints(density, 11).filter((p) => p.p[0] > -1.2)
  // Scan B lives in its own frame: turned 25 degrees around the vertical, shifted ~1.5 m.
  const yaw = (25 * Math.PI) / 180
  const offB = {
    position: [-1.6, 0.05, 0.6],
    rotation: quatNormalize([0.02, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)]),
    scale: 1
  }
  return [
    writeScan(path.join(dir, 'demo_scan_A.ply'), a, null),
    writeScan(path.join(dir, 'demo_scan_B.ply'), b, offB)
  ]
}

module.exports = { writeDemoScans }
