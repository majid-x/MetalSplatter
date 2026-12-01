/**
 * Gaussian-splat PLY reading / writing for stitching.
 *
 * Reads any binary little-endian 3DGS PLY (float, double, int and uint property types),
 * streams vertices in chunks so multi-GB scans never have to sit in memory whole, and builds
 * a merged output schema when scans have different spherical-harmonic degrees.
 */

const fs = require('fs')

const TYPE_INFO = {
  char: { size: 1, read: (dv, o) => dv.getInt8(o) },
  int8: { size: 1, read: (dv, o) => dv.getInt8(o) },
  uchar: { size: 1, read: (dv, o) => dv.getUint8(o) },
  uint8: { size: 1, read: (dv, o) => dv.getUint8(o) },
  short: { size: 2, read: (dv, o) => dv.getInt16(o, true) },
  int16: { size: 2, read: (dv, o) => dv.getInt16(o, true) },
  ushort: { size: 2, read: (dv, o) => dv.getUint16(o, true) },
  uint16: { size: 2, read: (dv, o) => dv.getUint16(o, true) },
  int: { size: 4, read: (dv, o) => dv.getInt32(o, true) },
  int32: { size: 4, read: (dv, o) => dv.getInt32(o, true) },
  uint: { size: 4, read: (dv, o) => dv.getUint32(o, true) },
  uint32: { size: 4, read: (dv, o) => dv.getUint32(o, true) },
  float: { size: 4, read: (dv, o) => dv.getFloat32(o, true) },
  float32: { size: 4, read: (dv, o) => dv.getFloat32(o, true) },
  double: { size: 8, read: (dv, o) => dv.getFloat64(o, true) },
  float64: { size: 8, read: (dv, o) => dv.getFloat64(o, true) }
}

const REQUIRED = [
  'x', 'y', 'z',
  'f_dc_0', 'f_dc_1', 'f_dc_2',
  'opacity',
  'scale_0', 'scale_1', 'scale_2',
  'rot_0', 'rot_1', 'rot_2', 'rot_3'
]

class PlyError extends Error {}

/** Parse the header of a splat PLY. Throws PlyError with a readable message. */
function readHeader(filePath) {
  const fd = fs.openSync(filePath, 'r')
  try {
    const probe = Buffer.alloc(256 * 1024)
    const n = fs.readSync(fd, probe, 0, probe.length, 0)
    const text = probe.subarray(0, n).toString('latin1')
    if (!text.startsWith('ply')) throw new PlyError('Not a PLY file.')
    const m = /end_header\r?\n/.exec(text)
    if (!m) throw new PlyError('PLY header is missing end_header.')
    const headerBytes = m.index + m[0].length
    const lines = text.slice(0, m.index).split(/\r?\n/)

    let format = null
    const elements = []
    for (const raw of lines) {
      const line = raw.trim()
      if (!line || line.startsWith('comment') || line.startsWith('obj_info')) continue
      const parts = line.split(/\s+/)
      if (parts[0] === 'format') format = parts[1]
      else if (parts[0] === 'element') {
        elements.push({ name: parts[1], count: Number(parts[2]), props: [] })
      } else if (parts[0] === 'property') {
        const el = elements[elements.length - 1]
        if (!el) throw new PlyError('Property before any element in PLY header.')
        if (parts[1] === 'list') el.props.push({ name: parts[4], type: 'list' })
        else el.props.push({ name: parts[2], type: parts[1].toLowerCase() })
      }
    }

    if (format === 'ascii') throw new PlyError('ASCII PLY is not supported — export it as binary.')
    if (format !== 'binary_little_endian') {
      throw new PlyError(`Unsupported PLY format "${format}" (need binary_little_endian).`)
    }
    if (elements.some((e) => e.name === 'chunk')) {
      throw new PlyError(
        'This is a compressed SuperSplat PLY. Re-export it uncompressed (standard PLY) to stitch it.'
      )
    }
    const vIndex = elements.findIndex((e) => e.name === 'vertex')
    if (vIndex < 0) throw new PlyError('PLY has no vertex element.')

    // Byte offset of the vertex block: skip any fixed-size elements stored before it.
    let offset = headerBytes
    for (let i = 0; i < vIndex; i++) {
      const el = elements[i]
      if (el.props.some((p) => p.type === 'list' || !TYPE_INFO[p.type])) {
        throw new PlyError(`Unsupported element "${el.name}" before the splat data.`)
      }
      offset += el.count * el.props.reduce((s, p) => s + TYPE_INFO[p.type].size, 0)
    }

    const vertex = elements[vIndex]
    const props = []
    let stride = 0
    for (const p of vertex.props) {
      if (p.type === 'list') throw new PlyError('List properties on splats are not supported.')
      const t = TYPE_INFO[p.type]
      if (!t) throw new PlyError(`Unsupported property type "${p.type}".`)
      props.push({ name: p.name, type: p.type, offset: stride, size: t.size })
      stride += t.size
    }
    const names = props.map((p) => p.name)
    const missing = REQUIRED.filter((r) => !names.includes(r))
    if (missing.length) {
      throw new PlyError(
        `Not a Gaussian splat PLY (missing ${missing.slice(0, 4).join(', ')}${missing.length > 4 ? '…' : ''}).`
      )
    }

    const fileSize = fs.fstatSync(fd).size
    const needed = offset + vertex.count * stride
    if (fileSize < needed) {
      throw new PlyError(`File is truncated (expected ${needed} bytes, found ${fileSize}).`)
    }

    const restCount = names.filter((nm) => /^f_rest_\d+$/.test(nm)).length
    return {
      path: filePath,
      count: vertex.count,
      props,
      names,
      stride,
      dataOffset: offset,
      fileSize,
      allFloat: props.every((p) => p.type === 'float' || p.type === 'float32'),
      shRestPerChannel: Math.floor(restCount / 3),
      index: Object.fromEntries(names.map((nm, i) => [nm, i]))
    }
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * Iterate vertices in chunks. cb(values: Float32Array, n, firstIndex) where values holds n rows
 * of header.props.length floats (header order). The buffer is reused between calls.
 */
function forEachChunk(header, cb, chunkVerts = 65536) {
  const nProps = header.props.length
  const fd = fs.openSync(header.path, 'r')
  try {
    const raw = Buffer.allocUnsafe(chunkVerts * header.stride)
    const values = new Float32Array(chunkVerts * nProps)
    let done = 0
    while (done < header.count) {
      const n = Math.min(chunkVerts, header.count - done)
      const bytes = n * header.stride
      let got = 0
      while (got < bytes) {
        const r = fs.readSync(fd, raw, got, bytes - got, header.dataOffset + done * header.stride + got)
        if (r <= 0) throw new PlyError('Unexpected end of file while reading splats.')
        got += r
      }
      if (header.allFloat) {
        // Copy into an aligned buffer so a Float32Array view is legal.
        new Uint8Array(values.buffer, 0, bytes).set(raw.subarray(0, bytes))
      } else {
        const dv = new DataView(raw.buffer, raw.byteOffset, bytes)
        for (let i = 0; i < n; i++) {
          const base = i * header.stride
          const o = i * nProps
          for (let j = 0; j < nProps; j++) {
            const p = header.props[j]
            values[o + j] = TYPE_INFO[p.type].read(dv, base + p.offset)
          }
        }
      }
      cb(values, n, done)
      done += n
    }
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * Build the merged output schema for several headers.
 * Order: x y z [nx ny nz] f_dc_0..2 f_rest_* opacity scale_* rot_* [extras shared by all].
 */
function buildOutputSchema(headers) {
  const K = Math.max(0, ...headers.map((h) => h.shRestPerChannel))
  const hasNormals = headers.some((h) => 'nx' in h.index && 'ny' in h.index && 'nz' in h.index)
  const names = ['x', 'y', 'z']
  if (hasNormals) names.push('nx', 'ny', 'nz')
  names.push('f_dc_0', 'f_dc_1', 'f_dc_2')
  for (let i = 0; i < 3 * K; i++) names.push(`f_rest_${i}`)
  names.push('opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3')
  const standard = new Set(names)
  const isStd = (nm) => standard.has(nm) || /^f_rest_\d+$/.test(nm) || /^n[xyz]$/.test(nm)
  for (const nm of headers[0].names) {
    if (isStd(nm)) continue
    if (headers.every((h) => nm in h.index)) names.push(nm)
  }
  const index = Object.fromEntries(names.map((nm, i) => [nm, i]))
  return { names, index, K, hasNormals }
}

/** For one input header: outIndex -> inIndex (or -1 = fill with 0). */
function buildMapping(schema, header) {
  const map = new Int32Array(schema.names.length).fill(-1)
  const k = header.shRestPerChannel
  for (let o = 0; o < schema.names.length; o++) {
    const nm = schema.names[o]
    const rest = /^f_rest_(\d+)$/.exec(nm)
    if (rest) {
      const idx = Number(rest[1])
      const c = Math.floor(idx / schema.K)
      const j = idx % schema.K
      if (j < k) {
        const src = `f_rest_${c * k + j}`
        if (src in header.index) map[o] = header.index[src]
      }
    } else if (nm in header.index) {
      map[o] = header.index[nm]
    }
  }
  return map
}

function headerText(names, count) {
  return (
    'ply\n' +
    'format binary_little_endian 1.0\n' +
    'comment Stitched by SplatStitch\n' +
    `element vertex ${count}\n` +
    names.map((nm) => `property float ${nm}`).join('\n') +
    '\nend_header\n'
  )
}

module.exports = {
  PlyError,
  readHeader,
  forEachChunk,
  buildOutputSchema,
  buildMapping,
  headerText,
  TYPE_INFO
}
