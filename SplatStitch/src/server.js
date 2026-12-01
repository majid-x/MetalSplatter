/**
 * Local server for SplatStitch: serves the app page, the SuperSplat/PlayCanvas viewer bundle,
 * the loaded PLY files, and a small JSON API for loading, picking, aligning and exporting.
 * Binds to 127.0.0.1 only, and every API / content request must carry the session token.
 */

const http = require('http')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { Worker } = require('worker_threads')
const { pickRay } = require('./lib/stitch')
const { fitTransform, normalizeTransform, applyTransform } = require('./lib/math3')
const { headerText } = require('./lib/ply')
const { findNavBeside, loadNavFile } = require('./lib/navParser')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.ply': 'application/octet-stream',
  '.png': 'image/png',
  '.svg': 'image/svg+xml'
}

const WORKER = path.join(__dirname, 'lib', 'worker.js')

function runWorker(job, onProgress) {
  return new Promise((resolve, reject) => {
    const w = new Worker(WORKER, { workerData: job })
    let settled = false
    w.on('message', (msg) => {
      if (msg.type === 'progress') onProgress && onProgress(msg.progress, msg.info)
      else if (msg.type === 'done') {
        settled = true
        resolve(msg.result)
      } else if (msg.type === 'error') {
        settled = true
        reject(new Error(msg.message))
      }
    })
    w.on('error', (err) => {
      if (!settled) reject(err)
      settled = true
    })
    w.on('exit', (code) => {
      if (!settled) reject(new Error(`Worker stopped (code ${code}). The file may be too large for memory.`))
    })
  })
}

function viewerSettings() {
  return {
    version: 2,
    tonemapping: 'linear',
    highPrecisionRendering: false,
    background: { color: [0.05, 0.06, 0.08] },
    postEffectSettings: {
      sharpness: { enabled: false, amount: 0 },
      bloom: { enabled: false, intensity: 0.1, blurLevel: 2 },
      grading: { enabled: false, brightness: 1, contrast: 1, saturation: 1, tint: [1, 1, 1] },
      vignette: { enabled: false, intensity: 0.5, inner: 0.3, outer: 0.75, curvature: 1 },
      fringing: { enabled: false, intensity: 0.5 }
    },
    animTracks: [],
    cameras: [{ initial: { position: [0, 0, 4], target: [0, 0, 0], fov: 60 } }],
    annotations: [],
    startMode: 'default'
  }
}

/** A single invisible splat: lets the viewer start before any scan is loaded. */
function placeholderPly() {
  const names = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3']
  const v = new Float32Array([0, 0, 0, 0, 0, 0, -20, -10, -10, -10, 1, 0, 0, 0])
  return Buffer.concat([Buffer.from(headerText(names, 1), 'latin1'), Buffer.from(v.buffer)])
}

function startServer(opts) {
  const token = crypto.randomBytes(16).toString('hex')
  const rendererDir = opts.rendererDir || path.join(__dirname, 'renderer')
  const publicDir = opts.publicDir
  const workDir = opts.workDir || path.join(require('os').tmpdir(), 'splatstitch')

  /** @type {Map<string, any>} */
  const scans = new Map()
  /** @type {Map<string, any>} */
  const jobs = new Map()
  let nextScan = 1
  let nextJob = 1
  let viewerBundle = null
  const placeholder = placeholderPly()

  function scanMeta(s) {
    const k = s.header.shRestPerChannel
    return {
      id: s.id,
      name: s.name,
      path: s.path,
      count: s.header.count,
      sizeMB: Math.round((s.header.fileSize / 1048576) * 10) / 10,
      shDegree: k >= 15 ? 3 : k >= 8 ? 2 : k >= 3 ? 1 : 0,
      bounds: s.bounds,
      robustBounds: s.robustBounds,
      nav: s.nav,
      deleted: s.deletedCount || 0,
      selected: s.selCount || 0,
      canUndoDelete: !!(s.undo && s.undo.length),
      contentUrl: `/content/${s.id}/v${s.version || 0}/${encodeURIComponent(s.name.toLowerCase().endsWith('.ply') ? s.name : s.name + '.ply')}?token=${token}`
    }
  }

  function startJob(fn) {
    const id = String(nextJob++)
    const job = { id, status: 'running', progress: 0, info: null, result: null, error: null }
    jobs.set(id, job)
    const report = (p, info) => {
      job.progress = p
      if (info) job.info = info
    }
    Promise.resolve()
      .then(() => fn(report))
      .then((result) => {
        job.status = 'done'
        job.progress = 1
        job.result = result
      })
      .catch((err) => {
        job.status = 'error'
        job.error = err && err.message ? err.message : String(err)
      })
    const t = setTimeout(() => jobs.delete(id), 10 * 60 * 1000)
    if (t.unref) t.unref()
    return { jobId: id }
  }

  /** Start pose / orientation from a nav.txt next to the PLY (Mac / Windows app format). */
  function readNav(plyPath) {
    try {
      const navPath = findNavBeside(plyPath)
      if (!navPath) return null
      const info = loadNavFile(navPath)
      if (!info.hasNav) return null
      const n = info.nav
      return {
        file: navPath,
        startPosition: n.startPosition,
        yawDegrees: n.yawDegrees,
        pitchDegrees: n.pitchDegrees,
        orientationUp: n.orientationUp,
        orientationForward: n.orientationForward
      }
    } catch (_) {
      return null
    }
  }

  async function addScan(filePath, report) {
    const abs = path.resolve(filePath)
    for (const s of scans.values()) {
      if (s.path === abs) return { meta: scanMeta(s), duplicate: true }
    }
    const r = await runWorker({ kind: 'sample', path: abs }, report)
    const id = String(nextScan++)
    const scan = {
      id,
      path: abs,
      name: path.basename(abs),
      header: r.header,
      samples: r.samples,
      samplesAll: r.samples,
      sampleIdx: r.sampleIdx,
      bounds: r.bounds,
      robustBounds: r.robustBounds,
      nav: readNav(abs)
    }
    scans.set(id, scan)
    return { meta: scanMeta(scan) }
  }

  async function addMany(paths, report) {
    const added = []
    const errors = []
    for (let i = 0; i < paths.length; i++) {
      try {
        const r = await addScan(paths[i], (p) => report((i + p) / paths.length, { stage: `Reading ${path.basename(paths[i])}` }))
        added.push(r.meta)
      } catch (err) {
        errors.push({ path: paths[i], message: err.message })
      }
    }
    return { added, errors }
  }

  function httpError(code, message) {
    const e = new Error(message)
    e.status = code
    return e
  }

  function getScan(id) {
    const s = scans.get(String(id))
    if (!s) throw httpError(404, 'That scan is no longer loaded.')
    return s
  }

  // ---- clean-up state per scan: sel / del masks (1 byte per splat), undo stack, filtered copy
  function cleanState(scan) {
    if (!scan.del) {
      scan.del = new Uint8Array(scan.header.count)
      scan.sel = new Uint8Array(scan.header.count)
      scan.undo = []
      scan.version = 0
      scan.deletedCount = 0
      scan.selCount = 0
    }
    return scan
  }

  function refreshSamples(scan) {
    const keep = []
    const all = scan.samplesAll
    for (let i = 0; i < scan.sampleIdx.length; i++) {
      if (!scan.del[scan.sampleIdx[i]]) keep.push(all[i * 3], all[i * 3 + 1], all[i * 3 + 2])
    }
    scan.samples = Float32Array.from(keep)
  }

  /** Move the selection into the deleted set (one undo step) and refresh the view copy. */
  async function deleteSelection(scan, report) {
    const idx = []
    for (let i = 0; i < scan.sel.length; i++) {
      if (scan.sel[i] && !scan.del[i]) {
        scan.del[i] = 1
        idx.push(i)
      }
      scan.sel[i] = 0
    }
    scan.undo.push(Uint32Array.from(idx))
    if (scan.undo.length > 30) scan.undo.shift()
    scan.deletedCount += idx.length
    scan.selCount = 0
    await rebuildDisplay(scan, report)
    return idx.length
  }

  async function rebuildDisplay(scan, report) {
    scan.version = (scan.version || 0) + 1
    if (scan.deletedCount === 0) {
      scan.displayPath = null
    } else {
      const out = path.join(workDir, 'cleaned', `scan${scan.id}_v${scan.version}.ply`)
      report && report(0.5, { stage: 'Updating the view' })
      await runWorker({ kind: 'filter', args: { path: scan.path, del: scan.del, outPath: out } })
      const old = scan.displayPath
      scan.displayPath = out
      if (old) fs.promises.unlink(old).catch(() => {})
    }
    refreshSamples(scan)
  }

  const api = {
    'GET /api/bootstrap': () => ({
      scans: [...scans.values()].map(scanMeta),
      platform: process.platform,
      defaultDir: opts.defaultDir || null
    }),

    'POST /api/scans/add': (body) => {
      const paths = (body.paths || []).filter((p) => typeof p === 'string' && p)
      if (!paths.length) throw httpError(400, 'No files given.')
      return startJob((report) => addMany(paths, report))
    },

    'POST /api/scans/remove': (body) => {
      scans.delete(String(body.id))
      return { ok: true }
    },

    'POST /api/demo': () =>
      startJob(async (report) => {
        const dir = path.join(workDir, 'demo')
        report(0.05, { stage: 'Building demo scans' })
        const { paths } = await runWorker({ kind: 'demo', dir })
        return addMany(paths, (p, info) => report(0.3 + 0.7 * p, info))
      }),

    'POST /api/pick': (body) => {
      const list = (body.scans || []).map((s) => ({ ...getScan(s.id), transform: s.transform }))
      return { hit: pickRay(list, body.origin, body.dir, body.pixelAngle || 0.004) }
    },

    'POST /api/align/pairs': (body) => {
      const pairs = body.pairs || []
      if (pairs.length < 3) throw httpError(400, 'Pick at least 3 matching point pairs.')
      const src = []
      const dst = []
      for (const p of pairs) {
        src.push(...p.local)
        dst.push(...p.world)
      }
      const fit = fitTransform(src, dst, { allowScale: !!body.allowScale })
      const residuals = pairs.map((p) => {
        const q = applyTransform(fit.transform, p.local)
        return Math.hypot(q[0] - p.world[0], q[1] - p.world[1], q[2] - p.world[2])
      })
      return { transform: fit.transform, rms: fit.rms, residuals }
    },

    'POST /api/align/icp': (body) => {
      const moving = getScan(body.movingId)
      const targets = (body.targets || []).map((t) => ({ samples: getScan(t.id).samples, transform: normalizeTransform(t.transform) }))
      if (!targets.length) throw httpError(400, 'Choose at least one reference scan.')
      return startJob((report) =>
        runWorker(
          {
            kind: 'icp',
            args: {
              moving: { samples: moving.samples, transform: normalizeTransform(body.transform) },
              targets,
              startFraction: Number(body.startFraction) || 0.04
            }
          },
          report
        )
      )
    },

    'POST /api/clean/select': (body) => {
      const scan = cleanState(getScan(body.id))
      if (scan.busy) throw httpError(409, 'Still working on the last selection.')
      if (body.op === 'clear') {
        scan.sel.fill(0)
        scan.selCount = 0
        return startJob(async () => ({ count: 0, highlight: [], meta: scanMeta(scan) }))
      }
      scan.busy = true
      return startJob(async (report) => {
        try {
          const r = await runWorker(
            {
              kind: 'select',
              args: {
                path: scan.path,
                transform: normalizeTransform(body.transform),
                flip: !!body.flip,
                cam: body.cam,
                shape: body.shape || { type: 'all' },
                op: body.op || 'set',
                sel: scan.sel,
                del: scan.del
              }
            },
            report
          )
          scan.sel = r.sel
          scan.selCount = r.count
          return { count: r.count, highlight: Array.from(r.highlight), meta: scanMeta(scan) }
        } finally {
          scan.busy = false
        }
      })
    },

    'POST /api/clean/delete': (body) => {
      const scan = cleanState(getScan(body.id))
      if (!scan.selCount) throw httpError(400, 'Nothing is selected.')
      scan.busy = true
      return startJob(async (report) => {
        try {
          const removed = await deleteSelection(scan, report)
          return { removed, meta: scanMeta(scan) }
        } finally {
          scan.busy = false
        }
      })
    },

    /** Remove the parts of other scans that sit inside the space `id` already fills. */
    'POST /api/clean/hideUnder': (body) => {
      const cover = cleanState(getScan(body.id))
      const targets = (body.targets || []).map((t) => ({ scan: cleanState(getScan(t.id)), transform: normalizeTransform(t.transform) }))
      if (!targets.length) throw httpError(400, 'Show another scan to hide under this one.')
      const radius = Math.max(0.001, Number(body.radius) || 0.1)
      return startJob(async (report) => {
        const r = await runWorker(
          {
            kind: 'overlap',
            args: {
              source: { path: cover.path, transform: normalizeTransform(body.transform), del: cover.del },
              targets: targets.map((t) => ({ path: t.scan.path, transform: t.transform, del: t.scan.del })),
              radius
            }
          },
          (p) => report(p * 0.7, { stage: 'Finding the overlap' })
        )
        const results = []
        for (let k = 0; k < targets.length; k++) {
          const scan = targets[k].scan
          let removed = 0
          if (r.counts[k] > 0) {
            scan.sel = r.masks[k]
            scan.selCount = r.counts[k]
            removed = await deleteSelection(scan, (p, info) => report(0.7 + (0.3 * (k + p)) / targets.length, info))
          }
          results.push({ id: scan.id, removed, meta: scanMeta(scan) })
        }
        return { results }
      })
    },

    'POST /api/clean/undo': (body) => {
      const scan = cleanState(getScan(body.id))
      const last = scan.undo.pop()
      if (!last) throw httpError(400, 'Nothing to undo.')
      scan.busy = true
      return startJob(async (report) => {
        try {
          for (const i of last) scan.del[i] = 0
          scan.deletedCount -= last.length
          await rebuildDisplay(scan, report)
          return { restored: last.length, meta: scanMeta(scan) }
        } finally {
          scan.busy = false
        }
      })
    },

    'POST /api/clean/restoreAll': (body) => {
      const scan = cleanState(getScan(body.id))
      return startJob(async (report) => {
        scan.del.fill(0)
        scan.sel.fill(0)
        scan.undo = []
        scan.deletedCount = 0
        scan.selCount = 0
        await rebuildDisplay(scan, report)
        return { meta: scanMeta(scan) }
      })
    },

    /** Deleted splat indices, for saving with an alignment. */
    'POST /api/clean/get': (body) => {
      const scan = getScan(body.id)
      const idx = []
      if (scan.del) for (let i = 0; i < scan.del.length; i++) if (scan.del[i]) idx.push(i)
      return { count: scan.header.count, deleted: idx }
    },

    'POST /api/clean/set': (body) => {
      const scan = cleanState(getScan(body.id))
      if (Number(body.count) !== scan.header.count) throw httpError(400, 'Saved clean-up does not match this file (it has changed).')
      return startJob(async (report) => {
        scan.del.fill(0)
        scan.sel.fill(0)
        let n = 0
        for (const i of body.deleted || []) {
          if (i >= 0 && i < scan.del.length && !scan.del[i]) {
            scan.del[i] = 1
            n++
          }
        }
        scan.deletedCount = n
        scan.selCount = 0
        scan.undo = []
        await rebuildDisplay(scan, report)
        return { meta: scanMeta(scan) }
      })
    },

    'POST /api/export': (body) => {
      if (!body.outPath) throw httpError(400, 'No output file chosen.')
      const list = (body.scans || []).map((s) => {
        const scan = getScan(s.id)
        return { path: scan.path, name: scan.name, transform: normalizeTransform(s.transform), deleted: scan.deletedCount ? scan.del : null }
      })
      if (!list.length) throw httpError(400, 'Nothing to export — turn on at least one scan.')
      const out = path.resolve(body.outPath)
      if (list.some((s) => s.path === out)) throw httpError(400, 'Choose a new file name — that would overwrite one of the inputs.')
      return startJob((report) =>
        runWorker({ kind: 'export', args: { scans: list, outPath: out, trimRadius: Number(body.trimRadius) || 0 } }, report)
      )
    }
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0
      const chunks = []
      req.on('data', (c) => {
        size += c.length
        if (size > 5 * 1024 * 1024) reject(httpError(413, 'Request too large'))
        else chunks.push(c)
      })
      req.on('end', () => {
        if (!chunks.length) return resolve({})
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        } catch {
          reject(httpError(400, 'Bad JSON'))
        }
      })
      req.on('error', reject)
    })
  }

  function sendJson(res, code, obj) {
    const body = JSON.stringify(obj)
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    res.end(body)
  }

  function sendFile(res, filePath, req) {
    let info
    try {
      info = fs.statSync(filePath)
      if (!info.isFile()) throw new Error()
    } catch {
      res.writeHead(404).end('Not found')
      return
    }
    const mime = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream'
    res.writeHead(200, { 'Content-Type': mime, 'Content-Length': info.size, 'Cache-Control': 'no-store' })
    if (req.method === 'HEAD') return res.end()
    fs.createReadStream(filePath).pipe(res)
  }

  function getViewerBundle() {
    if (!viewerBundle) {
      const src = fs.readFileSync(path.join(publicDir, 'index.js'), 'utf8')
      const marker = 'export { createViewer };'
      if (!src.includes(marker)) throw new Error('Unexpected SuperSplat viewer build — cannot expose engine classes.')
      viewerBundle = Buffer.from(
        src.replace(marker, 'export { createViewer, Asset, Entity, Quat, Vec3 };').replace(/\/\/# sourceMappingURL=.*$/m, ''),
        'utf8'
      )
    }
    return viewerBundle
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      const p = url.pathname

      if (p.startsWith('/api/')) {
        if (req.headers['x-stitch-token'] !== token) return sendJson(res, 403, { error: 'Forbidden' })
        if (req.method === 'GET' && p.startsWith('/api/jobs/')) {
          const job = jobs.get(p.slice('/api/jobs/'.length))
          if (!job) return sendJson(res, 404, { error: 'Job not found' })
          return sendJson(res, 200, job)
        }
        const handler = api[`${req.method} ${p}`]
        if (!handler) return sendJson(res, 404, { error: 'Unknown endpoint' })
        try {
          const body = req.method === 'POST' ? await readBody(req) : {}
          return sendJson(res, 200, await handler(body))
        } catch (err) {
          return sendJson(res, err.status || 500, { error: err.message })
        }
      }

      if (p.startsWith('/content/')) {
        if (url.searchParams.get('token') !== token) return res.writeHead(403).end('Forbidden')
        const scan = scans.get(p.split('/')[2])
        if (!scan) return res.writeHead(404).end('Scan not loaded')
        return sendFile(res, scan.displayPath || scan.path, req)
      }

      if (p === '/placeholder.ply') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': placeholder.length })
        return res.end(placeholder)
      }

      if (p === '/settings.json') return sendJson(res, 200, viewerSettings())

      if (p === '/walk/fpsWalkCamera.js') {
        return sendFile(res, path.join(__dirname, 'viewer', 'fpsWalkCamera.js'), req)
      }

      if (p === '/viewer/index.js') {
        const b = getViewerBundle()
        res.writeHead(200, { 'Content-Type': MIME['.js'], 'Content-Length': b.length, 'Cache-Control': 'no-store' })
        return res.end(b)
      }

      if (p.startsWith('/viewer/')) {
        const rel = path.normalize(decodeURIComponent(p.slice('/viewer/'.length))).replace(/^(\.\.(\/|\\|$))+/, '')
        return sendFile(res, path.join(publicDir, rel), req)
      }

      if (p === '/' || p === '/app' || p === '/app/') {
        res.writeHead(302, { Location: '/app/index.html' })
        return res.end()
      }

      if (p.startsWith('/app/')) {
        const rel = path.normalize(decodeURIComponent(p.slice('/app/'.length))).replace(/^(\.\.(\/|\\|$))+/, '')
        return sendFile(res, path.join(rendererDir, rel), req)
      }

      res.writeHead(404).end('Not found')
    } catch (err) {
      try {
        res.writeHead(500).end(String(err && err.message ? err.message : err))
      } catch (_) {}
    }
  })

  return new Promise((resolve, reject) => {
    server.on('error', reject)
    server.listen(opts.port || 0, '127.0.0.1', () => {
      const origin = `http://127.0.0.1:${server.address().port}`
      resolve({
        origin,
        token,
        appUrl: `${origin}/app/index.html#token=${token}`,
        server,
        close: () => new Promise((r) => server.close(() => r()))
      })
    })
  })
}

module.exports = { startServer }

// Standalone mode (for testing in a normal browser): node src/server.js
if (require.main === module) {
  startServer({
    publicDir: path.join(__dirname, '..', 'node_modules', '@playcanvas', 'supersplat-viewer', 'public'),
    port: Number(process.env.PORT) || 0
  }).then((s) => console.log('SplatStitch running at', s.appUrl))
}
