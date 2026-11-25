/**
 * Binary little-endian 3DGS PLY helpers + dummy room generator.
 */

const fs = require('fs')
const path = require('path')
const { Buffer } = require('buffer')

const FLOAT_BYTES = 4

function readPlyInfo(filePath) {
  const fd = fs.openSync(filePath, 'r')
  try {
    const probe = Buffer.alloc(65536)
    const n = fs.readSync(fd, probe, 0, probe.length, 0)
    const text = probe.subarray(0, n).toString('ascii')
    const marker = 'end_header'
    const idx = text.indexOf(marker)
    if (idx < 0) throw new Error('Not a PLY file (missing end_header).')
    const headerText = text.slice(0, idx + marker.length) + '\n'
    const headerBytes = Buffer.byteLength(headerText, 'ascii')

    if (!/format\s+binary_little_endian/i.test(headerText)) {
      throw new Error('Only binary_little_endian PLY is supported.')
    }

    const vertexMatch = /element\s+vertex\s+(\d+)/i.exec(headerText)
    if (!vertexMatch) throw new Error('Missing element vertex count.')
    const vertexCount = Number(vertexMatch[1])

    const properties = []
    for (const line of headerText.split(/\r?\n/)) {
      const m = /^\s*property\s+(\w+)\s+(\w+)\s*$/i.exec(line)
      if (m) properties.push(m[2].toLowerCase())
    }
    if (properties.length === 0) throw new Error('No vertex properties found.')

    const floatProps = [...headerText.matchAll(/^\s*property\s+float\s+(\w+)/gim)].map((m) =>
      m[1].toLowerCase()
    )
    if (floatProps.length !== properties.length) {
      throw new Error('Only float vertex properties are supported.')
    }

    const xIndex = properties.indexOf('x')
    const yIndex = properties.indexOf('y')
    const zIndex = properties.indexOf('z')
    if (xIndex < 0 || yIndex < 0 || zIndex < 0) {
      throw new Error('PLY must have float x, y, z properties.')
    }

    const floatsPerVertex = properties.length
    const bytesPerVertex = floatsPerVertex * FLOAT_BYTES
    const expected = headerBytes + vertexCount * bytesPerVertex
    const actual = fs.fstatSync(fd).size
    if (actual < expected) {
      throw new Error(`File truncated: expected ≥ ${expected} bytes, got ${actual}.`)
    }

    return {
      headerText,
      headerBytes,
      vertexCount,
      floatsPerVertex,
      bytesPerVertex,
      xIndex,
      yIndex,
      zIndex,
      properties
    }
  } finally {
    fs.closeSync(fd)
  }
}

function loadPly(filePath, info = readPlyInfo(filePath)) {
  const buf = fs.readFileSync(filePath)
  const body = buf.subarray(info.headerBytes, info.headerBytes + info.vertexCount * info.bytesPerVertex)
  const aligned = Buffer.allocUnsafe(body.length)
  body.copy(aligned)
  const vertices = new Float32Array(
    aligned.buffer,
    aligned.byteOffset,
    info.vertexCount * info.floatsPerVertex
  )
  return { info, vertices }
}

function writePly(outPath, info, vertices) {
  const count = Math.floor(vertices.length / info.floatsPerVertex)
  if (count * info.floatsPerVertex !== vertices.length) {
    throw new Error('Vertex buffer length is not a multiple of floatsPerVertex.')
  }
  const header = info.headerText.replace(
    /element\s+vertex\s+\d+/i,
    `element vertex ${count}`
  )
  const headerBuf = Buffer.from(header, 'ascii')
  const body = Buffer.from(vertices.buffer, vertices.byteOffset, vertices.byteLength)
  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  fs.writeFileSync(outPath, Buffer.concat([headerBuf, body]))
  return { path: outPath, vertexCount: count, bytes: headerBuf.length + body.length }
}

function median(values) {
  if (values.length === 0) return 0
  const copy = Float32Array.from(values)
  copy.sort()
  const mid = Math.floor(copy.length / 2)
  return copy.length % 2 ? copy[mid] : 0.5 * (copy[mid - 1] + copy[mid])
}

function splitPlyInHalf(inputPath, opts = {}) {
  const axis = (opts.axis || 'x').toLowerCase()
  const { info, vertices } = loadPly(inputPath)
  const axisIndex = axis === 'y' ? info.yIndex : axis === 'z' ? info.zIndex : info.xIndex
  const fpv = info.floatsPerVertex
  const n = info.vertexCount

  const axisValues = new Float32Array(n)
  for (let i = 0; i < n; i++) axisValues[i] = vertices[i * fpv + axisIndex]
  const cut = median(axisValues)

  let leftCount = 0
  for (let i = 0; i < n; i++) {
    if (axisValues[i] <= cut) leftCount++
  }
  const rightCount = n - leftCount
  const left = new Float32Array(leftCount * fpv)
  const right = new Float32Array(rightCount * fpv)
  let li = 0
  let ri = 0
  for (let i = 0; i < n; i++) {
    const src = i * fpv
    if (axisValues[i] <= cut) {
      left.set(vertices.subarray(src, src + fpv), li)
      li += fpv
    } else {
      right.set(vertices.subarray(src, src + fpv), ri)
      ri += fpv
    }
  }

  const base = path.basename(inputPath, path.extname(inputPath))
  const outDir = opts.outDir || path.join(path.dirname(inputPath), 'out')
  const leftPath = path.join(outDir, opts.leftName || `${base}_half_left.ply`)
  const rightPath = path.join(outDir, opts.rightName || `${base}_half_right.ply`)

  return {
    axis,
    cut,
    source: inputPath,
    left: writePly(leftPath, info, left),
    right: writePly(rightPath, info, right),
    total: n
  }
}

function mergePlys(pathA, pathB, outPath, opts = {}) {
  const a = loadPly(pathA)
  const b = loadPly(pathB)

  if (a.info.floatsPerVertex !== b.info.floatsPerVertex) {
    throw new Error(
      `Schema mismatch: A has ${a.info.floatsPerVertex} floats/vertex, B has ${b.info.floatsPerVertex}.`
    )
  }
  if (a.info.properties.join(',') !== b.info.properties.join(',')) {
    throw new Error('Property lists differ — both halves must use the same PLY schema.')
  }

  const fpv = a.info.floatsPerVertex
  const tx = opts.translateB?.[0] ?? 0
  const ty = opts.translateB?.[1] ?? 0
  const tz = opts.translateB?.[2] ?? 0

  if (tx || ty || tz) {
    const { xIndex, yIndex, zIndex } = b.info
    const v = b.vertices
    for (let i = 0; i < b.info.vertexCount; i++) {
      const o = i * fpv
      v[o + xIndex] += tx
      v[o + yIndex] += ty
      v[o + zIndex] += tz
    }
  }

  const merged = new Float32Array(a.vertices.length + b.vertices.length)
  merged.set(a.vertices, 0)
  merged.set(b.vertices, a.vertices.length)
  return {
    out: writePly(outPath, a.info, merged),
    countA: a.info.vertexCount,
    countB: b.info.vertexCount,
    translateB: [tx, ty, tz]
  }
}

function buildHeader(count, props) {
  return (
    'ply\n' +
    'format binary_little_endian 1.0\n' +
    `element vertex ${count}\n` +
    props.map((p) => `property float ${p}`).join('\n') +
    '\nend_header\n'
  )
}

/**
 * Dummy “room” splat — dense enough to see in SuperSplat.
 * half: 'full' | 'left' (x<=0) | 'right' (x>0)
 */
function writeSyntheticPly(outPath, opts = {}) {
  const half = opts.half || 'full'
  const step = opts.step ?? 0.08
  const props = [
    'x', 'y', 'z', 'nx', 'ny', 'nz',
    'f_dc_0', 'f_dc_1', 'f_dc_2',
    ...Array.from({ length: 45 }, (_, i) => `f_rest_${i}`),
    'opacity', 'scale_0', 'scale_1', 'scale_2',
    'rot_0', 'rot_1', 'rot_2', 'rot_3'
  ]
  const fpv = props.length
  const xi = 0
  const yi = 1
  const zi = 2
  const f0 = props.indexOf('f_dc_0')
  const opacityi = props.indexOf('opacity')
  const s0 = props.indexOf('scale_0')
  const r0 = props.indexOf('rot_0')

  /** @type {number[]} */
  const pts = []

  function addPoint(x, y, z, r, g, b) {
    if (half === 'left' && x > 0.001) return
    if (half === 'right' && x <= 0.001) return
    pts.push(x, y, z, r, g, b)
  }

  // Floor + ceiling + 4 walls of a small room (x,z in [-2,2], y up [0,2.2])
  for (let x = -2; x <= 2 + 1e-6; x += step) {
    for (let z = -2; z <= 2 + 1e-6; z += step) {
      addPoint(x, 0, z, 0.35, 0.32, 0.28) // floor
      addPoint(x, 2.2, z, 0.55, 0.55, 0.6) // ceiling
    }
  }
  for (let y = 0; y <= 2.2 + 1e-6; y += step) {
    for (let z = -2; z <= 2 + 1e-6; z += step) {
      addPoint(-2, y, z, 0.45, 0.5, 0.7) // -X wall (blueish)
      addPoint(2, y, z, 0.7, 0.45, 0.4) // +X wall (warm)
    }
    for (let x = -2; x <= 2 + 1e-6; x += step) {
      addPoint(x, y, -2, 0.4, 0.55, 0.45) // -Z
      addPoint(x, y, 2, 0.5, 0.4, 0.55) // +Z
    }
  }
  // Center pillar so join seam is obvious when halves are apart
  for (let y = 0; y <= 1.6 + 1e-6; y += step) {
    for (let a = -0.15; a <= 0.15 + 1e-6; a += step) {
      for (let b = -0.15; b <= 0.15 + 1e-6; b += step) {
        addPoint(a, y, b, 0.85, 0.75, 0.2)
      }
    }
  }

  const count = pts.length / 6
  const vertices = new Float32Array(count * fpv)
  for (let i = 0; i < count; i++) {
    const o = i * fpv
    const p = i * 6
    vertices[o + xi] = pts[p]
    vertices[o + yi] = pts[p + 1]
    vertices[o + zi] = pts[p + 2]
    vertices[o + 3] = 0
    vertices[o + 4] = 1
    vertices[o + 5] = 0
    // 3DGS SH0: f_dc ≈ (rgb - 0.5) / C0
    const C0 = 0.28209479177387814
    vertices[o + f0] = (pts[p + 3] - 0.5) / C0
    vertices[o + f0 + 1] = (pts[p + 4] - 0.5) / C0
    vertices[o + f0 + 2] = (pts[p + 5] - 0.5) / C0
    // Larger, brighter gaussians so SuperSplat clearly shows the dummy room.
    vertices[o + opacityi] = 6
    vertices[o + s0] = -1.4
    vertices[o + s0 + 1] = -1.4
    vertices[o + s0 + 2] = -1.4
    vertices[o + r0] = 1
  }

  const header = buildHeader(count, props)
  const info = {
    headerText: header,
    headerBytes: Buffer.byteLength(header, 'ascii'),
    vertexCount: count,
    floatsPerVertex: fpv,
    bytesPerVertex: fpv * FLOAT_BYTES,
    xIndex: xi,
    yIndex: yi,
    zIndex: zi,
    properties: props
  }
  return writePly(outPath, info, vertices)
}

/**
 * Prepare dummy workspace: full room, split halves, joined copy.
 */
function prepareDummyWorkspace(rootDir) {
  fs.mkdirSync(rootDir, { recursive: true })
  const full = path.join(rootDir, 'dummy_full.ply')
  const left = path.join(rootDir, 'dummy_half_left.ply')
  const right = path.join(rootDir, 'dummy_half_right.ply')
  const joined = path.join(rootDir, 'dummy_joined.ply')

  writeSyntheticPly(full, { half: 'full', step: 0.1 })
  const split = splitPlyInHalf(full, {
    axis: 'x',
    outDir: rootDir,
    leftName: 'dummy_half_left.ply',
    rightName: 'dummy_half_right.ply'
  })
  mergePlys(left, right, joined)

  return {
    sourceLabel: 'Dummy room',
    sourcePath: full,
    dir: rootDir,
    full,
    left,
    right,
    joined,
    cut: split.cut,
    counts: {
      full: readPlyInfo(full).vertexCount,
      left: split.left.vertexCount,
      right: split.right.vertexCount,
      joined: readPlyInfo(joined).vertexCount
    }
  }
}

/**
 * Find splat PLYs cached by WindowsApp (Vroomk) under %AppData%/vroomk-windows/PrivateProjects.
 * Prefers scene/splat.ply over package.ply; newest first.
 * @param {string} [appDataRoaming] e.g. app.getPath('appData')
 */
function findVroomkSplatPlys(appDataRoaming) {
  const root = path.join(appDataRoaming || process.env.APPDATA || '', 'vroomk-windows', 'PrivateProjects')
  if (!fs.existsSync(root)) return []

  /** @type {{ path: string, label: string, mb: number, mtime: number, preferred: boolean }[]} */
  const found = []

  function walk(dir) {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === '__MACOSX') continue
        walk(full)
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.ply')) {
        try {
          const st = fs.statSync(full)
          if (st.size < 1024) continue
          const rel = path.relative(root, full)
          const preferred =
            /[/\\]scene[/\\]/i.test(full) || /^splat\.ply$/i.test(entry.name)
          found.push({
            path: full,
            label: rel,
            mb: Math.round((st.size / (1024 * 1024)) * 10) / 10,
            mtime: st.mtimeMs,
            preferred
          })
        } catch {
          // skip
        }
      }
    }
  }

  walk(root)
  found.sort((a, b) => {
    if (a.preferred !== b.preferred) return a.preferred ? -1 : 1
    return b.mtime - a.mtime
  })
  return found
}

/**
 * Split + join a real WindowsApp splat into a stitch workspace.
 * @param {string} sourcePly absolute path to .ply
 * @param {string} rootDir output folder
 */
function prepareWorkspaceFromPly(sourcePly, rootDir) {
  if (!fs.existsSync(sourcePly)) {
    throw new Error('PLY not found: ' + sourcePly)
  }
  fs.mkdirSync(rootDir, { recursive: true })
  const info = readPlyInfo(sourcePly)
  const left = path.join(rootDir, 'half_left.ply')
  const right = path.join(rootDir, 'half_right.ply')
  const joined = path.join(rootDir, 'joined.ply')

  const split = splitPlyInHalf(sourcePly, {
    axis: 'x',
    outDir: rootDir,
    leftName: 'half_left.ply',
    rightName: 'half_right.ply'
  })
  mergePlys(left, right, joined)

  return {
    sourceLabel: path.basename(path.dirname(sourcePly)) + '/' + path.basename(sourcePly),
    sourcePath: sourcePly,
    dir: rootDir,
    full: sourcePly,
    left,
    right,
    joined,
    cut: split.cut,
    counts: {
      full: info.vertexCount,
      left: split.left.vertexCount,
      right: split.right.vertexCount,
      joined: readPlyInfo(joined).vertexCount
    }
  }
}

/**
 * Stitch two user-provided PLYs into a workspace (A + B → joined).
 * Optional translateB shifts the second splat before merge (meters).
 * @param {string} plyA
 * @param {string} plyB
 * @param {string} rootDir
 * @param {{ translateB?: [number, number, number] }} [opts]
 */
function prepareWorkspaceFromTwoPlys(plyA, plyB, rootDir, opts = {}) {
  if (!fs.existsSync(plyA)) throw new Error('PLY A not found: ' + plyA)
  if (!fs.existsSync(plyB)) throw new Error('PLY B not found: ' + plyB)
  fs.mkdirSync(rootDir, { recursive: true })

  const infoA = readPlyInfo(plyA)
  const infoB = readPlyInfo(plyB)
  const joined = path.join(rootDir, 'joined.ply')
  const translateB = opts.translateB || [0, 0, 0]

  const merge = mergePlys(plyA, plyB, joined, { translateB })

  return {
    mode: 'stitch',
    sourceLabel: `${path.basename(plyA)} + ${path.basename(plyB)}`,
    sourcePath: plyA,
    pathA: plyA,
    pathB: plyB,
    dir: rootDir,
    // Tabs map: full unused; left=A, right=B, joined=merged
    full: joined,
    left: plyA,
    right: plyB,
    joined,
    cut: null,
    translateB: merge.translateB,
    counts: {
      full: merge.countA + merge.countB,
      left: infoA.vertexCount,
      right: infoB.vertexCount,
      joined: merge.countA + merge.countB
    }
  }
}

module.exports = {
  readPlyInfo,
  loadPly,
  writePly,
  splitPlyInHalf,
  mergePlys,
  writeSyntheticPly,
  prepareDummyWorkspace,
  prepareWorkspaceFromPly,
  prepareWorkspaceFromTwoPlys,
  findVroomkSplatPlys,
  median
}
