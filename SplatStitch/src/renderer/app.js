/**
 * SplatStitch UI: loads several splat PLYs into one SuperSplat/PlayCanvas view, lets the user
 * place them (by hand, by matching points, then automatic fine-tuning) and exports one PLY.
 *
 * Coordinates: everything the app stores (scan transforms, picked points) is in "stitched"
 * PLY space — the space the exported file is written in. The view shows that space through
 * a root entity that is turned 180° about Z (3DGS PLYs are y-down), toggled by "Flip view".
 */

import { createViewer, Asset, Entity, Quat } from '/viewer/index.js'
import { createFpsWalkCamera } from '/walk/fpsWalkCamera.js'

const token = new URLSearchParams(location.hash.slice(1)).get('token') || ''
const native = window.stitchNative || null
const $ = (id) => document.getElementById(id)
const COLORS = ['#3dd6c6', '#f59e0b', '#a78bfa', '#f472b6', '#60a5fa', '#a3e635', '#f87171', '#facc15']

// ---------------------------------------------------------------------------------------------
// small math

const v3 = {
  add: (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]],
  sub: (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]],
  scale: (a, s) => [a[0] * s, a[1] * s, a[2] * s],
  dot: (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2],
  cross: (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]],
  len: (a) => Math.hypot(a[0], a[1], a[2]),
  norm: (a) => {
    const l = Math.hypot(a[0], a[1], a[2]) || 1
    return [a[0] / l, a[1] / l, a[2] / l]
  }
}

function qmul(a, b) {
  const [ax, ay, az, aw] = a
  const [bx, by, bz, bw] = b
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz
  ]
}
function qnorm(q) {
  const l = Math.hypot(...q) || 1
  return q.map((v) => v / l)
}
function qrot(q, v) {
  const [x, y, z, w] = q
  const u = [x, y, z]
  const t = v3.scale(v3.cross(u, v), 2)
  return v3.add(v3.add(v, v3.scale(t, w)), v3.cross(u, t))
}
function qAxisAngle(axis, angle) {
  const a = v3.norm(axis)
  const s = Math.sin(angle / 2)
  return [a[0] * s, a[1] * s, a[2] * s, Math.cos(angle / 2)]
}
const apply = (t, p) => v3.add(t.position, qrot(t.rotation, v3.scale(p, t.scale)))
const identity = () => ({ position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: 1 })
const cloneT = (t) => ({ position: [...t.position], rotation: [...t.rotation], scale: t.scale })

function eulerFromQuat(q) {
  const e = new Quat(q[0], q[1], q[2], q[3]).getEulerAngles()
  return [e.x, e.y, e.z]
}
function quatFromEuler(e) {
  const q = new Quat().setFromEulerAngles(e[0], e[1], e[2])
  return [q.x, q.y, q.z, q.w]
}

// ---------------------------------------------------------------------------------------------
// state

const S = {
  scans: [],
  selectedId: null,
  flip: true,
  busy: false,
  pick: null, // { step: 0 | 1, pending: { local } | null, savedVis: Map }
  clean: { tool: null, op: 'set', brush: 30, shape: null, hover: null, busy: false, keep: [], hideGroup: null }, // keep: pins in the scan's local coords
  sceneSize: 5
}

// First-person walk camera — same feel as the Mac sample app (fpsWalkCamera.js is the
// project's port of MetalKitSceneRenderer's walk). Poses are in view space.
const cam = { fov: 65, speed: 3.5 }
const MAC_DEFAULT_NAV = { startPosition: [0, 0, 1.54], yawDegrees: 0, pitchDegrees: 0 }
let walker = null
let walkerNavFrom = null
let walkerBlocked = false
let wasWalking = false // scan id whose nav.txt drives the start pose
let viewer = null
let app = null
let root = null
let camEntity = null
let dirtyUntil = 0

const selected = () => S.scans.find((s) => s.id === S.selectedId) || null
const toView = (p) => (S.flip ? [-p[0], -p[1], p[2]] : [p[0], p[1], p[2]])
const fromView = toView // the flip is its own inverse

function markDirty(ms = 900) {
  dirtyUntil = Math.max(dirtyUntil, performance.now() + ms)
}

// ---------------------------------------------------------------------------------------------
// server API

async function api(path, body) {
  const res = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'x-stitch-token': token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  const data = await res.json().catch(() => ({ error: `Bad response (${res.status})` }))
  if (!res.ok) throw new Error(data.error || res.statusText)
  return data
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function runJob(path, body, label) {
  const { jobId } = await api(path, body)
  setBusy(label, 0)
  try {
    for (;;) {
      await sleep(150)
      const j = await api('/api/jobs/' + jobId)
      let text = j.info?.stage || label
      if (j.info && typeof j.info.rms === 'number') text = `${label} — gap ${fmtLen(j.info.rms)}`
      setBusy(text, j.progress)
      if (j.status === 'done') return j.result
      if (j.status === 'error') throw new Error(j.error)
    }
  } finally {
    setBusy(null)
  }
}

function setBusy(label, p = 0) {
  S.busy = !!label
  $('busy').hidden = !label
  if (label) {
    $('busyText').textContent = label
    $('busyBar').style.width = `${Math.round(Math.max(0.02, p) * 100)}%`
  }
  refreshButtons()
  if (selected()) renderClean()
}

function toast(msg, kind = '') {
  const el = document.createElement('div')
  el.className = `toast ${kind}`
  el.textContent = msg
  $('toasts').appendChild(el)
  setTimeout(() => el.remove(), kind === 'error' ? 9000 : 4500)
}

function fmtLen(v) {
  if (!Number.isFinite(v)) return '—'
  const a = Math.abs(v)
  if (a < 0.01) return `${(v * 1000).toFixed(1)} mm`
  if (a < 1) return `${(v * 100).toFixed(1)} cm`
  return `${v.toFixed(2)} m`
}
const fmtCount = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : String(n))

// ---------------------------------------------------------------------------------------------
// viewer

async function initViewer() {
  viewer = await createViewer({
    container: $('viewer'),
    settings: fetch('/settings.json').then((r) => r.json()),
    contentUrl: location.origin + '/placeholder.ply',
    contentFilename: 'placeholder.ply',
    ui: false,
    noanim: true,
    renderer: 'webgl'
  })
  app = viewer.app
  await new Promise((resolve) => {
    if (viewer.state?.loaded) return resolve()
    const t = setTimeout(resolve, 20000)
    viewer.events?.on?.('loaded:changed', (v) => {
      if (v) {
        clearTimeout(t)
        resolve()
      }
    })
  })
  takeOverCamera()
  for (const c of app.root.findComponents('gsplat')) c.entity.enabled = false // the placeholder
  root = new Entity('stitch-root', app)
  app.root.addChild(root)
  applyFlip()
  const camComp = app.root.findComponents('camera')[0]
  camEntity = camComp.entity
  makeWalker(MAC_DEFAULT_NAV)
  app.on('update', onUpdate)
  app.on('prerender', applyCamera)
  markDirty(2000)
}

function makeWalker(nav) {
  walker = createFpsWalkCamera(nav, { moveSpeed: cam.speed })
  walker.setCollisionEnabled(false) // stitching needs to walk across scans freely
  markDirty()
}

/** Use the reference scan's nav.txt (start point / orientation) when it has one. */
function syncWalkerToReference() {
  const ref = S.scans[0]
  const id = ref && ref.meta.nav ? ref.id : null
  if (id === walkerNavFrom) return
  walkerNavFrom = id
  if (ref && ref.meta.nav) {
    const custom = !!(ref.meta.nav.orientationUp && ref.meta.nav.orientationForward)
    // Mac: a custom orientation replaces the 180° "common up" calibration.
    if (custom === S.flip) {
      S.flip = !custom
      applyFlip()
    }
    makeWalker(ref.meta.nav)
    toast(`Using the start point from ${baseName(ref.meta.nav.file)}.`)
  } else {
    makeWalker(MAC_DEFAULT_NAV)
  }
}

function takeOverCamera() {
  try {
    viewer.state.inputEnabled = false
    viewer.state.cameraMode = 'fly'
  } catch (_) {}
}

function applyFlip() {
  root.setLocalEulerAngles(0, 0, S.flip ? 180 : 0)
  $('flipBtn').classList.toggle('active', !S.flip)
  markDirty()
}

/**
 * tan(vertical half field of view) of the camera as the viewer actually renders it (the
 * SuperSplat viewer drives fov / horizontalFov itself, so read it rather than assume it).
 */
function tanHalfV() {
  const c = camEntity?.camera
  if (!c) return Math.tan((cam.fov * Math.PI) / 360)
  const t = Math.tan((c.fov * Math.PI) / 360)
  if (!c.horizontalFov) return t
  const { w, h } = stageSize()
  return t / (w / h)
}

function camPose() {
  const p = walker.getPose()
  const up = p.navigationUp || [0, 1, 0]
  const f = v3.norm(p.forward)
  let r = v3.cross(f, up)
  r = v3.len(r) > 1e-5 ? v3.norm(r) : v3.norm(walker.basis.right)
  const u = v3.cross(r, f)
  return { pos: p.position, f, r, u, up }
}

function applyCamera() {
  if (!camEntity) return
  if (viewer.state.inputEnabled) takeOverCamera()
  const { pos, f, up } = camPose()
  camEntity.setPosition(pos[0], pos[1], pos[2])
  camEntity.lookAt(pos[0] + f[0], pos[1] + f[1], pos[2] + f[2], up[0], up[1], up[2])
  const c = camEntity.camera
  if (c) {
    c.nearClip = 0.005
    c.farClip = Math.max(500, S.sceneSize * 20)
  }
}

function onUpdate(dt) {
  if (!walker) return
  const typing = isTyping()
  if (typing !== walkerBlocked) {
    walkerBlocked = typing
    walker.setInputBlocked(typing)
  }
  walker.update(Math.min(0.05, Math.max(0, dt)))
  const moving = walker.hasMovementInput()
  if (moving) markDirty(300)
  if (wasWalking && !moving) autosave() // remember where you stopped
  wasWalking = moving
  $('sprint').hidden = !(walker.isSprintMoving && walker.isSprintMoving())
  if (performance.now() < dirtyUntil || S.scans.some((s) => !s.loaded)) app.renderNextFrame = true
}

function loadIntoViewer(scan) {
  const fileName = scan.meta.name.toLowerCase().endsWith('.ply') ? scan.meta.name : scan.meta.name + '.ply'
  const asset = new Asset(`${scan.id}-${fileName}`, 'gsplat', { url: scan.meta.contentUrl, filename: fileName })
  scan.asset = asset
  asset.on('load', () => {
    if (!S.scans.includes(scan)) return
    const e = new Entity(scan.meta.name, app)
    e.addComponent('gsplat', { unified: true, asset })
    root.addChild(e)
    scan.entity = e
    scan.loaded = true
    pushTransform(scan)
    e.enabled = scan.visible
    renderList()
    markDirty(2000)
  })
  asset.on('progress', (received, length) => {
    const pct = length ? Math.min(99, Math.floor((received / length) * 100)) : 0
    if (pct !== scan.loadPct) {
      scan.loadPct = pct
      renderList()
    }
  })
  asset.on('error', (err) => {
    scan.loadError = String(err && err.message ? err.message : err)
    renderList()
    toast(`Viewer could not display ${scan.meta.name}: ${scan.loadError}`, 'error')
  })
  app.assets.add(asset)
  app.assets.load(asset)
}

function pushTransform(scan) {
  if (!scan.entity) return
  const t = scan.transform
  scan.entity.setLocalPosition(t.position[0], t.position[1], t.position[2])
  scan.entity.setLocalRotation(new Quat(t.rotation[0], t.rotation[1], t.rotation[2], t.rotation[3]))
  scan.entity.setLocalScale(t.scale, t.scale, t.scale)
  markDirty()
}

// ---------------------------------------------------------------------------------------------
// scans

function scanCenterLocal(scan) {
  const b = scan.meta.robustBounds
  return [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2]
}
const scanCenterWorld = (scan) => apply(scan.transform, scanCenterLocal(scan))

function updateSceneSize() {
  let size = 0
  for (const s of S.scans) {
    const b = s.meta.robustBounds
    size = Math.max(size, Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]) * s.transform.scale)
  }
  S.sceneSize = size || 5
  if (!$('trimRadius').dataset.touched) $('trimRadius').value = niceRound(S.sceneSize * 0.004)
}

function niceRound(v) {
  if (!(v > 0)) return 0.01
  const p = Math.pow(10, Math.floor(Math.log10(v)))
  return Number((Math.round(v / p) * p).toPrecision(2))
}

function addScanFromMeta(meta, transform) {
  if (S.scans.some((s) => s.id === meta.id)) return S.scans.find((s) => s.id === meta.id)
  const used = new Set(S.scans.map((s) => s.color))
  const color = COLORS.find((c) => !used.has(c)) || COLORS[S.scans.length % COLORS.length]
  const scan = {
    id: meta.id,
    meta,
    color,
    transform: transform ? cloneT(transform) : identity(),
    visible: true,
    loaded: false,
    loadPct: 0,
    entity: null,
    asset: null,
    history: [],
    pairs: []
  }
  S.scans.push(scan)
  if (!transform && S.scans.length > 1) placeBeside(scan, { record: false })
  loadIntoViewer(scan)
  syncWalkerToReference()
  return scan
}

async function addPaths(paths, transforms = null) {
  if (!paths.length) return []
  const first = S.scans.length === 0
  let result
  try {
    result = await runJob('/api/scans/add', { paths }, 'Reading scans')
  } catch (err) {
    toast(err.message, 'error')
    return []
  }
  for (const e of result.errors) toast(`${baseName(e.path)}: ${e.message}`, 'error')
  const added = result.added.map((m) => addScanFromMeta(m, transforms?.get(m.path)))
  if (added.length) {
    updateSceneSize()
    if (!S.selectedId || first) select(added[added.length - 1].id)
    if (first) walker.resetToStart() // start where the sample app starts (or at nav.txt's start)
    renderAll()
    autosave()
  }
  return added
}

const baseName = (p) => String(p).split(/[\\/]/).pop()

async function removeScan(id) {
  const scan = S.scans.find((s) => s.id === id)
  if (!scan) return
  if (S.pick) endPick()
  S.scans = S.scans.filter((s) => s !== scan)
  for (const s of S.scans) s.pairs = s.pairs.filter((p) => p.refId !== id)
  try {
    scan.entity?.destroy()
    if (scan.asset) {
      app.assets.remove(scan.asset)
      scan.asset.unload()
    }
  } catch (_) {}
  api('/api/scans/remove', { id }).catch(() => {})
  if (S.selectedId === id) S.selectedId = S.scans[1]?.id || S.scans[0]?.id || null
  syncWalkerToReference()
  updateSceneSize()
  renderAll()
  autosave()
  markDirty()
}

function select(id) {
  if (S.pick && S.selectedId !== id) endPick()
  if (S.selectedId !== id) S.clean.keep = [] // corner pins belong to the scan they were clicked on
  S.selectedId = id
  if (S.clean.tool) setCleanTool(S.clean.tool)
  renderAll()
  markDirty()
}

function setTransform(scan, t, { record = true } = {}) {
  if (record) {
    scan.history.push(cloneT(scan.transform))
    if (scan.history.length > 100) scan.history.shift()
  }
  scan.transform = { position: [...t.position], rotation: qnorm([...t.rotation]), scale: t.scale > 0 ? t.scale : 1 }
  pushTransform(scan)
  if (scan.id === S.selectedId) renderTransform()
  renderPairs()
  autosave()
}

function undo() {
  const s = selected()
  if (!s || !s.history.length) return
  setTransform(s, s.history.pop(), { record: false })
}

function moveToTop(id) {
  const i = S.scans.findIndex((s) => s.id === id)
  if (i <= 0) return
  const [s] = S.scans.splice(i, 1)
  S.scans.unshift(s)
  syncWalkerToReference()
  renderAll()
  autosave()
}

function setVisible(scan, on) {
  scan.visible = on
  if (scan.entity) scan.entity.enabled = on
  renderList()
  markDirty()
}

// ---------------------------------------------------------------------------------------------
// camera helpers

/** Step back so every visible scan is in view (keeps the walker's heading). */
function frameAll() {
  const vis = S.scans.filter((s) => s.visible)
  if (!vis.length || !walker) return
  const { min, max } = viewBounds(vis)
  const center = v3.scale(v3.add(min, max), 0.5)
  const radius = v3.len(v3.sub(max, min)) / 2
  const dist = Math.max(radius / tanHalfV(), 0.5) * 1.05
  const { f, up } = camPose()
  let fh = v3.sub(f, v3.scale(up, v3.dot(f, up)))
  fh = v3.len(fh) > 1e-4 ? v3.norm(fh) : v3.norm(walker.basis.forward)
  // from above and behind, looking down ~30°
  const dir = v3.norm(v3.add(v3.scale(fh, Math.cos(0.5)), v3.scale(up, -Math.sin(0.5))))
  walker.setPose(v3.sub(center, v3.scale(dir, dist)))
  walker.lookAtPoint(center)
  markDirty()
  autosave()
}

/** Bounds of scans in view space. */
function viewBounds(list) {
  const min = [Infinity, Infinity, Infinity]
  const max = [-Infinity, -Infinity, -Infinity]
  for (const s of list) {
    for (const c of boxCorners(s)) {
      const p = toView(c)
      for (let k = 0; k < 3; k++) {
        min[k] = Math.min(min[k], p[k])
        max[k] = Math.max(max[k], p[k])
      }
    }
  }
  return { min, max }
}

/**
 * Put `scan` right next to the other visible scans: beside them along the view's right axis,
 * with floors (lowest points) at the same height and centred front-to-back.
 */
function placeBeside(scan, { record = true } = {}) {
  const others = S.scans.filter((s) => s !== scan && s.visible)
  if (!others.length) return
  const ob = viewBounds(others)
  const sb = viewBounds([scan])
  const up = walker ? walker.basis.up : [0, 1, 0]
  const right = walker ? walker.basis.right : [1, 0, 0]
  const fwd = v3.cross(up, right)
  const proj = (b, axis) => {
    // extent of a box along an axis (corners of the AABB)
    let lo = Infinity
    let hi = -Infinity
    for (const x of [b.min[0], b.max[0]]) for (const y of [b.min[1], b.max[1]]) for (const z of [b.min[2], b.max[2]]) {
      const d = v3.dot([x, y, z], axis)
      lo = Math.min(lo, d)
      hi = Math.max(hi, d)
    }
    return [lo, hi]
  }
  const [oR0, oR1] = proj(ob, right)
  const [sR0] = proj(sb, right)
  const [oU0] = proj(ob, up)
  const [sU0] = proj(sb, up)
  const [oF0, oF1] = proj(ob, fwd)
  const [sF0, sF1] = proj(sb, fwd)
  const gap = Math.max(0.1, (oR1 - oR0) * 0.03)
  const shiftView = v3.add(
    v3.add(v3.scale(right, oR1 + gap - sR0), v3.scale(up, oU0 - sU0)),
    v3.scale(fwd, (oF0 + oF1) / 2 - (sF0 + sF1) / 2)
  )
  const t = cloneT(scan.transform)
  t.position = v3.add(t.position, fromView(shiftView))
  if (record) setTransform(scan, t)
  else scan.transform = t
}

function boxCorners(scan) {
  const b = scan.meta.robustBounds
  const out = []
  for (const x of [b.min[0], b.max[0]]) for (const y of [b.min[1], b.max[1]]) for (const z of [b.min[2], b.max[2]]) out.push(apply(scan.transform, [x, y, z]))
  return out
}

function stageSize() {
  const r = $('stage').getBoundingClientRect()
  return { w: r.width, h: r.height, left: r.left, top: r.top }
}

/** Ray through a stage pixel, in stitched coordinates. */
function rayAt(px, py) {
  const { w, h } = stageSize()
  const { pos, f, r, u } = camPose()
  const t = tanHalfV()
  const nx = (px / w) * 2 - 1
  const ny = 1 - (py / h) * 2
  const d = v3.norm(v3.add(f, v3.add(v3.scale(r, nx * t * (w / h)), v3.scale(u, ny * t))))
  return { origin: fromView(pos), dir: fromView(d), pixelAngle: ((2 * Math.atan(tanHalfV())) / h) * 5 }
}

/** Stitched point -> stage pixel (or null if behind the camera). */
function project(p) {
  const { w, h } = stageSize()
  const { pos, f, r, u } = camPose()
  const v = v3.sub(toView(p), pos)
  const z = v3.dot(v, f)
  if (z <= 1e-6) return null
  const t = tanHalfV()
  const sx = v3.dot(v, r) / (z * t * (w / h))
  const sy = v3.dot(v, u) / (z * t)
  return [((sx + 1) / 2) * w, ((1 - sy) / 2) * h]
}

async function pickAt(px, py, scanList) {
  const ray = rayAt(px, py)
  const list = scanList.map((s) => ({ id: s.id, transform: s.transform }))
  if (!list.length) return null
  const { hit } = await api('/api/pick', { ...ray, scans: list })
  return hit
}

async function focusAt(px, py) {
  const hit = await pickAt(px, py, S.scans.filter((s) => s.visible && s.loaded))
  if (!hit) return
  walker.lookAtPoint(toView(hit.world))
  markDirty()
  autosave()
}

// ---------------------------------------------------------------------------------------------
// mouse / keyboard on the stage

let drag = null
let pickQueue = Promise.resolve()

const WALK_KEYS = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyE', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'ShiftLeft', 'ShiftRight'])
const NUDGE_KEYS = {
  KeyI: 'fwd',
  KeyK: 'back',
  KeyJ: 'left',
  KeyL: 'right',
  KeyO: 'up',
  KeyU: 'down',
  BracketLeft: 'yL',
  BracketRight: 'yR',
  Semicolon: 'xL',
  Quote: 'xR',
  Comma: 'zL',
  Period: 'zR',
  Minus: 'smaller',
  NumpadSubtract: 'smaller',
  Equal: 'bigger',
  NumpadAdd: 'bigger'
}

function initInput() {
  const stage = $('stage')
  stage.addEventListener('contextmenu', (e) => e.preventDefault())

  stage.addEventListener(
    'pointerdown',
    (e) => {
      if (e.target.closest('.toolbar, .banner, .busy, .toasts')) return
      e.preventDefault()
      e.stopPropagation()
      if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur()
      const { left, top } = stageSize()
      const sel = selected()
      let mode = 'look'
      if (e.altKey && sel) mode = e.shiftKey || e.button === 2 ? 'turn' : 'move'
      else if (S.clean.tool && S.clean.tool !== 'keep' && e.button === 0 && sel && !S.clean.busy) {
        mode = 'clean'
        const x = e.clientX - left
        const y = e.clientY - top
        const op = e.shiftKey ? 'add' : e.metaKey || e.ctrlKey ? 'remove' : S.clean.op
        S.clean.shape =
          S.clean.tool === 'rect' ? { type: 'rect', x0: x, y0: y, x1: x, y1: y, op } : { type: S.clean.tool === 'lasso' ? 'poly' : 'brush', pts: [[x, y]], op }
      }
      drag = { id: e.pointerId, mode, x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY, sx: e.clientX - left, sy: e.clientY - top, moved: false, recorded: false }
      try {
        stage.setPointerCapture(e.pointerId)
      } catch (_) {}
    },
    true
  )

  stage.addEventListener(
    'pointermove',
    (e) => {
      if (S.clean.tool) {
        const { left, top } = stageSize()
        S.clean.hover = [e.clientX - left, e.clientY - top]
      }
      if (!drag || e.pointerId !== drag.id) return
      e.stopPropagation()
      if (drag.mode === 'clean') {
        const sh = S.clean.shape
        const [x, y] = S.clean.hover
        if (sh.type === 'rect') {
          sh.x1 = x
          sh.y1 = y
        } else {
          const lastPt = sh.pts[sh.pts.length - 1]
          const minGap = sh.type === 'brush' ? Math.max(2, S.clean.brush * 0.3) : 3
          if (Math.hypot(x - lastPt[0], y - lastPt[1]) >= minGap) sh.pts.push([x, y])
        }
        return
      }
      const dx = e.clientX - drag.x
      const dy = e.clientY - drag.y
      drag.x = e.clientX
      drag.y = e.clientY
      if (!drag.moved && Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) > 4) drag.moved = true
      if (!drag.moved) return
      const { h } = stageSize()
      const { r, u } = camPose()
      if (drag.mode === 'look') {
        walker.applyLookDeltaPixels(dx, dy)
      } else {
        const scan = selected()
        if (!scan) return
        if (!drag.recorded) {
          scan.history.push(cloneT(scan.transform))
          drag.recorded = true
        }
        const t = cloneT(scan.transform)
        if (drag.mode === 'move') {
          const { pos, f } = camPose()
          const depth = Math.max(v3.dot(v3.sub(toView(scanCenterWorld(scan)), pos), f), 0.3)
          const k = (depth * 2 * tanHalfV()) / h
          const dView = v3.add(v3.scale(r, dx * k), v3.scale(u, -dy * k))
          t.position = v3.add(t.position, fromView(dView))
          setTransform(scan, t, { record: false })
        } else {
          if (dx) turnAboutCenter(scan, dx * 0.008, false, 'y')
          if (dy) turnAboutCenter(scan, dy * 0.008, false, 'x')
        }
      }
      markDirty()
    },
    true
  )

  const end = (e) => {
    if (!drag || e.pointerId !== drag.id) return
    e.stopPropagation()
    const wasClick = !drag.moved
    const { sx, sy, mode } = drag
    if (drag.moved && mode === 'look') autosave()
    drag = null
    if (mode === 'clean') {
      const sh = S.clean.shape
      S.clean.shape = null
      try {
        $('stage').releasePointerCapture(e.pointerId)
      } catch (_) {}
      if (sh) void submitSelection(sh)
      return
    }
    try {
      $('stage').releasePointerCapture(e.pointerId)
    } catch (_) {}
    // Picks run one after another, so quick clicks can't overtake each other.
    if (wasClick && S.pick && e.button === 0) pickQueue = pickQueue.then(() => handlePick(sx, sy))
    else if (wasClick && S.clean.tool === 'keep' && e.button === 0) pickQueue = pickQueue.then(() => addKeepPoint(sx, sy))
  }
  stage.addEventListener('pointerleave', () => (S.clean.hover = null))
  stage.addEventListener('pointerup', end, true)
  stage.addEventListener('pointercancel', end, true)

  stage.addEventListener(
    'dblclick',
    (e) => {
      if (S.pick) return
      const { left, top } = stageSize()
      void focusAt(e.clientX - left, e.clientY - top)
    },
    true
  )

  // Scroll = step forward / back along the view (handy for big jumps without holding W).
  stage.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault()
      e.stopPropagation()
      const { pos, f } = camPose()
      const step = -e.deltaY * (e.ctrlKey ? 0.02 : 0.004) * Math.max(0.25, cam.speed / 3.5)
      walker.setPose(v3.add(pos, v3.scale(f, step)))
      markDirty()
      autosave()
    },
    { passive: false, capture: true }
  )

  window.addEventListener(
    'keydown',
    (e) => {
      if (isTyping()) return
      if ((e.metaKey || e.ctrlKey) && e.code === 'KeyZ') {
        e.preventDefault()
        undo()
        return
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return
      if (e.code === 'Escape' && S.pick) {
        endPick()
        return
      }
      if (e.code === 'Escape' && S.clean.tool) {
        setCleanTool(null)
        return
      }
      if (S.clean.tool === 'keep') {
        if (e.code === 'Backspace' || e.code === 'Delete') {
          e.preventDefault()
          return undoKeepPoint()
        }
        if (e.code === 'Enter') {
          e.preventDefault()
          return void cutKeepArea()
        }
      }
      if (e.code === 'KeyK' && selected()) return setCleanTool(S.clean.tool === 'keep' ? null : 'keep')
      if ((e.code === 'Delete' || e.code === 'Backspace') && selected()?.meta.selected) {
        e.preventDefault()
        void deleteSelected()
        return
      }
      if (e.code === 'KeyB') return setCleanTool(S.clean.tool === 'rect' ? null : 'rect')
      if (e.code === 'KeyP') return setCleanTool(S.clean.tool === 'brush' ? null : 'brush')
      if (e.code === 'KeyF') return frameAll()
      if (e.code === 'KeyR') {
        walker.resetToStart()
        markDirty()
        return
      }
      if (WALK_KEYS.has(e.code)) {
        walker.setKey(e.code, true)
        markDirty()
        e.preventDefault()
        e.stopPropagation()
        return
      }
      const action = NUDGE_KEYS[e.code]
      if (action && selected()) {
        e.preventDefault()
        nudge(action, e.shiftKey ? 3 : 1, !e.repeat)
      }
    },
    true
  )
  window.addEventListener(
    'keyup',
    (e) => {
      if (WALK_KEYS.has(e.code)) walker?.setKey(e.code, false)
    },
    true
  )
  window.addEventListener('blur', () => {
    for (const k of WALK_KEYS) walker?.setKey(k, false)
  })

  // On-screen nudge pad: click to step, hold to repeat.
  for (const btn of document.querySelectorAll('.pad button[data-n], .rot button[data-n]')) {
    let timer = null
    const stop = () => {
      clearTimeout(timer)
      clearInterval(timer)
      timer = null
    }
    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault()
      nudge(btn.dataset.n, e.shiftKey ? 3 : 1, true)
      stop()
      timer = setTimeout(() => {
        timer = setInterval(() => nudge(btn.dataset.n, 1, false), 60)
      }, 350)
    })
    btn.addEventListener('pointerup', stop)
    btn.addEventListener('pointerleave', stop)
    btn.addEventListener('pointercancel', stop)
  }

  // drag & drop files
  let dragDepth = 0
  document.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer?.types?.includes('Files')) return
    dragDepth++
    $('drop').hidden = false
  })
  document.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1)
    if (!dragDepth) $('drop').hidden = true
  })
  document.addEventListener('dragover', (e) => e.preventDefault())
  document.addEventListener('drop', (e) => {
    e.preventDefault()
    dragDepth = 0
    $('drop').hidden = true
    const files = [...(e.dataTransfer?.files || [])]
    const paths = files.map((f) => native?.pathForFile(f)).filter((p) => p && /\.ply$/i.test(p))
    if (!paths.length) {
      toast(native ? 'Only .ply files can be added.' : 'Drag & drop needs the desktop app.', 'error')
      return
    }
    void addPaths(paths)
  })
}

// ---------------------------------------------------------------------------------------------
// moving / turning / resizing the selected scan (always around the scan's own middle)

const STEPS = [
  { move: 0.01, turn: 0.5, size: 0.01 },
  { move: 0.05, turn: 2, size: 0.03 },
  { move: 0.25, turn: 10, size: 0.1 }
]

function nudge(action, mult = 1, record = true) {
  const scan = selected()
  if (!scan) return
  const st = STEPS[Number($('stepSelect').value)] || STEPS[1]
  const { f, r, up } = camPose()
  let fh = v3.sub(f, v3.scale(up, v3.dot(f, up)))
  fh = v3.len(fh) > 1e-4 ? v3.norm(fh) : v3.norm(walker.basis.forward)
  const m = st.move * mult
  const dirs = { fwd: fh, back: v3.scale(fh, -1), right: r, left: v3.scale(r, -1), up, down: v3.scale(up, -1) }
  if (dirs[action]) {
    const t = cloneT(scan.transform)
    t.position = v3.add(t.position, fromView(v3.scale(dirs[action], m)))
    setTransform(scan, t, { record })
  } else if (/^[xyz][LR]$/.test(action)) {
    const ang = ((action[1] === 'R' ? -1 : 1) * st.turn * mult * Math.PI) / 180
    turnAboutCenter(scan, ang, record, action[0])
  } else if (action === 'smaller' || action === 'bigger') {
    const k = Math.pow(1 + st.size, action === 'bigger' ? mult : -mult)
    scaleAboutCenter(scan, scan.transform.scale * k, record)
  }
}

/**
 * Rotate around an axis through the scan's middle. Axes are the scene's walk axes:
 * Y = up (turn on the spot), X = left–right (tilt), Z = front–back (roll).
 */
function axisView(axis) {
  const b = walker ? walker.basis : { up: [0, 1, 0], right: [1, 0, 0], forward: [0, 0, -1] }
  if (axis === 'x') return b.right
  if (axis === 'z') return v3.scale(b.forward, -1)
  return b.up
}

function turnAboutCenter(scan, angle, record, axis = 'y') {
  const dq = qAxisAngle(fromView(axisView(axis)), angle)
  const c = scanCenterWorld(scan)
  const t = cloneT(scan.transform)
  t.rotation = qnorm(qmul(dq, t.rotation))
  t.position = v3.add(c, qrot(dq, v3.sub(t.position, c)))
  setTransform(scan, t, { record })
}

/** Change size keeping the scan's middle where it is. */
function scaleAboutCenter(scan, newScale, record) {
  const s = Math.max(0.001, Math.min(1000, newScale))
  const cl = scanCenterLocal(scan)
  const w = scanCenterWorld(scan)
  const t = cloneT(scan.transform)
  t.scale = s
  t.position = v3.sub(w, qrot(t.rotation, v3.scale(cl, s)))
  setTransform(scan, t, { record })
}

/** Set rotation keeping the scan's middle where it is. */
function rotateToAboutCenter(scan, rotation, record) {
  const cl = scanCenterLocal(scan)
  const w = scanCenterWorld(scan)
  const t = cloneT(scan.transform)
  t.rotation = qnorm(rotation)
  t.position = v3.sub(w, qrot(t.rotation, v3.scale(cl, t.scale)))
  setTransform(scan, t, { record })
}

function isTyping() {
  const a = document.activeElement
  if (!a) return false
  if (a.tagName === 'INPUT') return !['range', 'checkbox', 'radio', 'button'].includes(a.type)
  return a.tagName === 'TEXTAREA'
}

// ---------------------------------------------------------------------------------------------
// point pairs

function startPick() {
  const scan = selected()
  if (!scan) return
  if (!S.scans.some((s) => s !== scan)) {
    toast('Add a second scan to match against.', 'error')
    return
  }
  setCleanTool(null)
  S.pick = { step: 0, pending: null, savedVis: new Map(S.scans.map((s) => [s.id, s.visible])) }
  showPickStep()
}

function showPickStep() {
  const scan = selected()
  if (!S.pick || !scan) return
  // Show only the scan being clicked, so the other one can't get in the way.
  for (const s of S.scans) {
    const on = S.pick.step === 0 ? s === scan : s !== scan && S.pick.savedVis.get(s.id) !== false
    if (s.entity) s.entity.enabled = on
  }
  markDirty()
  const n = scan.pairs.length + 1
  $('bannerText').innerHTML =
    S.pick.step === 0
      ? `Pair ${n}: click a recognisable spot on <b style="color:${scan.color}">${esc(scan.meta.name)}</b>`
      : `Pair ${n}: now click the <b>same spot</b> on the other scan`
  $('banner').hidden = false
  $('pickBtn').classList.add('active')
  $('pickBtn').textContent = 'Picking… (Esc to stop)'
}

function endPick() {
  if (!S.pick) return
  for (const s of S.scans) {
    s.visible = S.pick.savedVis.has(s.id) ? S.pick.savedVis.get(s.id) : s.visible
    if (s.entity) s.entity.enabled = s.visible
  }
  S.pick = null
  $('banner').hidden = true
  $('pickBtn').classList.remove('active')
  $('pickBtn').textContent = 'Pick matching points'
  renderList()
  renderPairs()
  markDirty()
}

async function handlePick(px, py) {
  const scan = selected()
  if (!scan || !S.pick) return
  try {
    if (S.pick.step === 0) {
      const hit = await pickAt(px, py, [scan])
      if (!hit) return toast(`Missed — click directly on ${scan.meta.name}.`)
      S.pick.pending = { local: hit.local }
      S.pick.step = 1
    } else {
      const others = S.scans.filter((s) => s !== scan && S.pick.savedVis.get(s.id) !== false && s.loaded)
      const hit = await pickAt(px, py, others)
      if (!hit) return toast('Missed — click directly on the other scan.')
      scan.pairs.push({ local: S.pick.pending.local, refId: hit.scanId, refLocal: hit.local })
      S.pick.pending = null
      S.pick.step = 0
      renderPairs()
      autosave()
    }
    showPickStep()
  } catch (err) {
    toast(err.message, 'error')
  }
}

function pairWorld(pair) {
  const ref = S.scans.find((s) => s.id === pair.refId)
  return ref ? apply(ref.transform, pair.refLocal) : null
}

async function alignFromPairs() {
  const scan = selected()
  if (!scan) return
  const pairs = scan.pairs.map((p) => ({ local: p.local, world: pairWorld(p) })).filter((p) => p.world)
  try {
    const r = await api('/api/align/pairs', { pairs, allowScale: $('allowScale').checked })
    if (S.pick) endPick()
    setTransform(scan, r.transform)
    const worst = Math.max(...r.residuals)
    toast(`Aligned from ${pairs.length} pairs — average mismatch ${fmtLen(r.rms)}. Now try Fine-tune.`, 'ok')
    if (worst > 3 * r.rms && pairs.length > 3) toast('One pair looks off (highlighted) — consider deleting it.', '')
    scan.lastResiduals = r.residuals
    renderPairs()
  } catch (err) {
    toast(err.message, 'error')
  }
}

// ---------------------------------------------------------------------------------------------
// ICP + export

async function fineTune() {
  const scan = selected()
  if (!scan) return
  if (S.pick) endPick()
  const ref = $('refSelect').value
  const targets = S.scans
    .filter((s) => s !== scan && (ref === 'all' ? s.visible : s.id === ref))
    .map((s) => ({ id: s.id, transform: s.transform }))
  if (!targets.length) return toast('Nothing to line up with — show or add another scan.', 'error')
  try {
    const r = await runJob(
      '/api/align/icp',
      { movingId: scan.id, transform: scan.transform, targets, startFraction: Number($('tolSelect').value) },
      'Fine-tuning'
    )
    setTransform(scan, r.transform)
    const overlap = Math.round(r.inlierFraction * 100)
    $('icpResult').textContent = `Done. Average gap ${fmtLen(r.rms)} over ${overlap}% of the scan.` +
      (overlap < 10 ? ' Very little overlap was found — check the result by eye.' : '')
    toast('Fine-tune finished.', 'ok')
  } catch (err) {
    $('icpResult').textContent = ''
    toast(err.message, 'error')
  }
}

async function exportPly() {
  const vis = S.scans.filter((s) => s.visible)
  if (!vis.length) return
  const name = vis.length === 1 ? vis[0].meta.name.replace(/\.ply$/i, '') + '_aligned.ply' : 'stitched.ply'
  let outPath = native ? await native.savePly(name) : prompt('Save stitched PLY to (full path):', '/tmp/' + name)
  if (!outPath) return
  const trim = $('trimCheck').checked ? Number($('trimRadius').value) : 0
  const resEl = $('exportResult')
  try {
    const r = await runJob(
      '/api/export',
      { outPath, trimRadius: trim, scans: vis.map((s) => ({ id: s.id, transform: s.transform })) },
      'Exporting'
    )
    resEl.className = 'result'
    resEl.hidden = false
    const per = r.perScan
      .map((p) => `${esc(p.name)}: ${fmtCount(p.kept)}${p.kept !== p.input ? ` of ${fmtCount(p.input)}` : ''}`)
      .join('<br>')
    resEl.innerHTML =
      `<b>Saved ${fmtCount(r.count)} splats</b> (${(r.bytes / 1048576).toFixed(1)} MB, SH degree ${r.shDegree})<br>` +
      `<span class="muted">${per}</span><br>${esc(r.outPath)}` +
      (native ? '<br><button type="button" class="link" id="revealBtn">Show in folder</button>' : '')
    const btn = $('revealBtn')
    if (btn) btn.onclick = () => native.showInFolder(r.outPath)
    toast('Export finished.', 'ok')
  } catch (err) {
    resEl.className = 'result error'
    resEl.hidden = false
    resEl.textContent = err.message
  }
}

// ---------------------------------------------------------------------------------------------
// clean up (SuperSplat-style box / lasso / brush selection + delete)

function setCleanTool(tool) {
  if (tool && S.pick) endPick()
  if (tool !== 'keep') S.clean.keep = []
  S.clean.tool = tool
  S.clean.shape = null
  for (const b of document.querySelectorAll('[data-tool]')) b.classList.toggle('active', b.dataset.tool === tool)
  $('brushRow').hidden = tool !== 'brush'
  $('keepRow').hidden = tool !== 'keep'
  $('stage').style.cursor = tool ? (tool === 'brush' ? 'none' : 'crosshair') : ''
  if (tool === 'keep') {
    renderKeep()
  } else if (tool) {
    const names = { rect: 'Box select: drag a box', lasso: 'Lasso: draw around the area', brush: 'Brush: paint over the splats' }
    $('bannerText').innerHTML = `${names[tool]} on <b style="color:${selected()?.color}">${esc(selected()?.meta.name || '')}</b> · Shift adds · ⌘/Ctrl removes · right-drag looks · <kbd>Del</kbd> deletes`
    $('banner').hidden = false
  } else if (!S.pick) {
    $('banner').hidden = true
  }
  markDirty()
}

function camSnapshot() {
  const { w, h } = stageSize()
  const { pos, f, r, u } = camPose()
  return { pos, f, r, u, tanHalf: tanHalfV(), aspect: w / h, w, h }
}

async function submitSelection(sh) {
  const scan = selected()
  if (!scan) return
  let shape
  if (sh.type === 'rect') {
    if (Math.abs(sh.x1 - sh.x0) < 3 || Math.abs(sh.y1 - sh.y0) < 3) {
      if (sh.op === 'set') return cleanSelect(scan, 'clear')
      return
    }
    shape = { type: 'rect', x0: sh.x0, y0: sh.y0, x1: sh.x1, y1: sh.y1 }
  } else if (sh.type === 'poly') {
    if (sh.pts.length < 3) return
    shape = { type: 'poly', pts: sh.pts }
  } else {
    shape = { type: 'brush', pts: sh.pts, radius: S.clean.brush / 2 }
  }
  await cleanSelect(scan, sh.op, shape)
}

async function cleanSelect(scan, op, shape = { type: 'all' }) {
  if (S.clean.busy) return
  S.clean.busy = true
  try {
    const r = await runJob(
      '/api/clean/select',
      { id: scan.id, op, shape, transform: scan.transform, flip: S.flip, cam: camSnapshot() },
      'Selecting'
    )
    scan.meta = { ...scan.meta, selected: r.count }
    scan.highlight = Float32Array.from(r.highlight)
  } catch (err) {
    toast(err.message, 'error')
  } finally {
    S.clean.busy = false
    renderClean()
  }
}

async function cleanAction(endpoint, label, scan = selected(), body = {}) {
  if (!scan || S.clean.busy) return null
  S.clean.busy = true
  try {
    const r = await runJob(endpoint, { id: scan.id, ...body }, label)
    scan.highlight = null
    await reloadScan(scan, r.meta)
    await cacheDeleted(scan)
    autosave()
    return r
  } catch (err) {
    toast(err.message, 'error')
    return null
  } finally {
    S.clean.busy = false
    renderClean()
  }
}

async function deleteSelected() {
  const r = await cleanAction('/api/clean/delete', 'Deleting')
  if (r) toast(`Deleted ${fmtCount(r.removed)} splats. Undo delete brings them back.`, 'ok')
}

/**
 * Hide under: with a scan selected, remove the parts of the other scans that sit under / inside
 * the space it fills, so where they overlap only the selected scan shows. Undo delete (with the
 * same scan selected) brings them all back.
 */
async function hideUnder() {
  const cover = selected()
  if (!cover || S.clean.busy) return
  const others = S.scans.filter((s) => s !== cover)
  if (!others.length) return toast('Add another scan to hide under this one.')
  const radius = Math.max(0.005, Number($('hideRadius').value) || 0.1)
  S.clean.busy = true
  try {
    const res = await runJob(
      '/api/clean/hideUnder',
      { id: cover.id, transform: cover.transform, radius, targets: others.map((s) => ({ id: s.id, transform: s.transform })) },
      `Hiding under ${cover.meta.name}`
    )
    const touched = []
    let removed = 0
    for (const item of res.results) {
      const scan = S.scans.find((s) => s.id === item.id)
      if (!scan) continue
      if (item.removed) {
        removed += item.removed
        touched.push(scan.id)
        scan.highlight = null
        reloadScan(scan, item.meta)
        await cacheDeleted(scan)
      } else scan.meta = item.meta
    }
    if (touched.length) S.clean.hideGroup = { coverId: cover.id, ids: touched }
    toast(
      removed
        ? `Hid ${fmtCount(removed)} splats of the other scan${others.length > 1 ? 's' : ''} under ${cover.meta.name}. Undo delete brings them back.`
        : `Nothing of the other scan${others.length > 1 ? 's' : ''} is under ${cover.meta.name}.`,
      removed ? 'ok' : ''
    )
    autosave()
  } catch (err) {
    toast(err.message, 'error')
  } finally {
    S.clean.busy = false
    renderClean()
  }
}

async function undoHideUnder() {
  const g = S.clean.hideGroup
  if (!g || S.clean.busy) return
  S.clean.hideGroup = null
  S.clean.busy = true
  let restored = 0
  try {
    for (const id of g.ids) {
      const scan = S.scans.find((s) => s.id === id)
      if (!scan) continue
      const r = await runJob('/api/clean/undo', { id }, `Restoring ${scan.meta.name}`)
      restored += r.restored
      reloadScan(scan, r.meta)
      await cacheDeleted(scan)
    }
    toast(`Brought back ${fmtCount(restored)} splats.`, 'ok')
    autosave()
  } catch (err) {
    toast(err.message, 'error')
  } finally {
    S.clean.busy = false
    renderClean()
  }
}

/** Show the cleaned copy: swap the viewer asset, keep placement and visibility. */
function reloadScan(scan, meta) {
  scan.meta = meta
  try {
    scan.entity?.destroy()
    if (scan.asset) {
      app.assets.remove(scan.asset)
      scan.asset.unload()
    }
  } catch (_) {}
  scan.entity = null
  scan.asset = null
  scan.loaded = false
  scan.loadPct = 0
  loadIntoViewer(scan)
  renderList()
}

async function cacheDeleted(scan) {
  try {
    const r = await api('/api/clean/get', { id: scan.id })
    scan.deletedIdx = r.deleted.length ? r : null
  } catch (_) {}
}

// ---- keep area: mark the outer corners, cut everything outside (Windows app damage-marking style)

async function addKeepPoint(px, py) {
  const scan = selected()
  if (!scan || S.clean.tool !== 'keep' || S.clean.busy) return
  const pins = S.clean.keep
  // Clicking the first pin again with 3+ points closes the outline and cuts.
  if (pins.length >= 3) {
    const first = project(apply(scan.transform, pins[0]))
    if (first && Math.hypot(first[0] - px, first[1] - py) < 16) return cutKeepArea()
  }
  try {
    const hit = await pickAt(px, py, [scan])
    if (!hit) return toast(`Missed — click on ${scan.meta.name} itself.`)
    pins.push(hit.local)
    renderKeep()
  } catch (err) {
    toast(err.message, 'error')
  }
}

function undoKeepPoint() {
  S.clean.keep.pop()
  renderKeep()
}

function renderKeep() {
  const n = S.clean.keep.length
  $('keepCutBtn').disabled = n < 3 || S.clean.busy || S.busy
  $('keepUndoBtn').disabled = !n
  $('keepClearBtn').disabled = !n
  const scan = selected()
  const name = scan ? `<b style="color:${scan.color}">${esc(scan.meta.name)}</b>` : ''
  $('bannerText').innerHTML =
    n < 3
      ? `Keep area on ${name}: click the outer corners (${n}/3 or more) · <kbd>Backspace</kbd> undoes a point · drag to look`
      : `${n} corners marked · click the first point or press <b>Cut</b> (<kbd>Enter</kbd>) to keep only this area`
  $('banner').hidden = false
  $('keepCutBtn').textContent = n < 3 ? `Cut — keep only the marked area (${n}/3)` : `Cut — keep only the area inside ${n} points`
}

async function cutKeepArea() {
  const scan = selected()
  const pins = S.clean.keep
  if (!scan || pins.length < 3 || S.clean.busy) return
  const up = v3.norm(walker ? walker.basis.up : [0, 1, 0])
  const e1 = v3.norm(v3.cross(up, Math.abs(up[0]) < 0.9 ? [1, 0, 0] : [0, 0, 1]))
  const e2 = v3.cross(up, e1)
  const pts = pins.map((l) => {
    const p = toView(apply(scan.transform, l))
    return [v3.dot(p, e1), v3.dot(p, e2)]
  })
  const margin = Math.max(0, Number($('keepMargin').value) || 0)
  await cleanSelect(scan, 'set', { type: 'prism', pts, e1, e2, margin, outside: true })
  if (!scan.meta.selected) {
    toast('Everything is already inside the marked area — nothing to cut.')
    return
  }
  const r = await cleanAction('/api/clean/delete', 'Cutting')
  if (r) {
    S.clean.keep = []
    renderKeep()
    toast(`Kept the marked area — cut away ${fmtCount(r.removed)} splats. Undo delete brings them back.`, 'ok')
  }
}

function renderClean() {
  const scan = selected()
  $('cleanPanel').hidden = !scan
  if (!scan) return
  $('cleanName').textContent = scan.meta.name
  $('cleanName').style.color = scan.color
  const sel = scan.meta.selected || 0
  const del = scan.meta.deleted || 0
  $('deleteBtn').disabled = !sel || S.clean.busy || S.busy
  $('deleteBtn').textContent = sel ? `Delete ${fmtCount(sel)} selected splats` : 'Delete selected'
  const hideUndo = S.clean.hideGroup && S.clean.hideGroup.coverId === scan.id
  $('undoDelBtn').disabled = !(scan.meta.canUndoDelete || hideUndo) || S.busy
  const others = S.scans.filter((s) => s !== scan)
  $('hideUnderBtn').disabled = !others.length || S.clean.busy || S.busy
  $('hideUnderBtn').textContent = `Hide under ${scan.meta.name}`
  $('hideUnderHint').textContent = others.length
    ? `Removes whatever ${others.map((s) => s.meta.name).join(', ')} ${others.length === 1 ? 'has' : 'have'} under ${scan.meta.name}, so only ${scan.meta.name} shows where they overlap.`
    : 'Add another scan to hide it under this one.'
  $('restoreAllBtn').disabled = !del || S.busy
  for (const id of ['selAllBtn', 'invertBtn', 'clearSelBtn']) $(id).disabled = S.busy || S.clean.busy
  if (S.clean.tool === 'keep') renderKeep()
  $('cleanStatus').textContent =
    `${fmtCount(scan.meta.count - del)} splats` +
    (del ? ` · ${fmtCount(del)} deleted (left out of the export)` : '') +
    (sel ? ` · ${fmtCount(sel)} selected` : '')
}

// ---------------------------------------------------------------------------------------------
// projects (save / restore alignment)

function projectJson() {
  return JSON.stringify(
    {
      app: 'SplatStitch',
      version: 1,
      flip: S.flip,
      view: currentView(),
      scans: S.scans.map((s) => ({
        path: s.meta.path,
        transform: s.transform,
        visible: s.visible,
        deleted: s.deletedIdx || undefined,
        pairs: s.pairs.map((p) => ({ local: p.local, refPath: S.scans.find((r) => r.id === p.refId)?.meta.path, refLocal: p.refLocal }))
      }))
    },
    null,
    2
  )
}

/** Where you are standing and looking (view space), saved with the alignment. */
function currentView() {
  if (!walker) return undefined
  const p = walker.getPose()
  return { position: p.position, yaw: p.yaw, pitch: p.pitch, speed: cam.speed }
}

function restoreView(view) {
  if (!walker || !view || !Array.isArray(view.position) || view.position.length < 3) return false
  if (!view.position.every(Number.isFinite)) return false
  if (Number(view.speed) > 0) {
    cam.speed = Number(view.speed)
    walker.setMoveSpeed(cam.speed)
    const opt = [...$('speedSelect').options].find((o) => Number(o.value) === cam.speed)
    if (opt) $('speedSelect').value = opt.value
  }
  walker.setPose(view.position, Number(view.yaw) || 0, Number(view.pitch) || 0)
  markDirty()
  return true
}

let autosaveTimer = null
function autosave() {
  if (!native) return
  clearTimeout(autosaveTimer)
  autosaveTimer = setTimeout(() => native.autosave(projectJson()), 800)
}

async function loadProject(text) {
  let proj
  try {
    proj = JSON.parse(text)
    if (!Array.isArray(proj.scans)) throw new Error()
  } catch {
    return toast('That is not a SplatStitch alignment file.', 'error')
  }
  if (typeof proj.flip === 'boolean' && proj.flip !== S.flip) {
    S.flip = proj.flip
    applyFlip()
  }
  const byPath = new Map(proj.scans.map((s) => [s.path, s.transform]))
  // Already-loaded scans just take the saved placement.
  for (const s of S.scans) if (byPath.has(s.meta.path)) setTransform(s, byPath.get(s.meta.path))
  const missing = proj.scans.map((s) => s.path).filter((p) => !S.scans.some((s) => s.meta.path === p))
  await addPaths(missing, byPath)
  for (const saved of proj.scans) {
    const scan = S.scans.find((s) => s.meta.path === saved.path)
    if (!scan) continue
    setVisible(scan, saved.visible !== false)
    if (saved.deleted?.deleted?.length && !(scan.meta.deleted > 0)) {
      await cleanAction('/api/clean/set', 'Restoring clean-up', scan, { count: saved.deleted.count, deleted: saved.deleted.deleted })
    }
    scan.pairs = (saved.pairs || [])
      .map((p) => ({ local: p.local, refLocal: p.refLocal, refId: S.scans.find((r) => r.meta.path === p.refPath)?.id }))
      .filter((p) => p.refId)
  }
  // keep the saved order
  S.scans.sort((a, b) => proj.scans.findIndex((s) => s.path === a.meta.path) - proj.scans.findIndex((s) => s.path === b.meta.path))
  updateSceneSize()
  // Back to where you were standing when the alignment was saved (older files: overview).
  if (!restoreView(proj.view)) frameAll()
  renderAll()
}

// ---------------------------------------------------------------------------------------------
// rendering the sidebar

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

function renderAll() {
  renderList()
  renderClean()
  renderTransform()
  renderPairs()
  renderRefSelect()
  refreshButtons()
}

function renderList() {
  const list = $('scanList')
  list.innerHTML = ''
  $('emptyHint').hidden = S.scans.length > 0
  S.scans.forEach((s, i) => {
    const li = document.createElement('li')
    li.className = `scan${s.id === S.selectedId ? ' selected' : ''}${s.visible ? '' : ' hidden-scan'}`
    const status = s.loadError ? 'viewer error' : s.loaded ? '' : ` · loading ${s.loadPct || 0}%`
    li.innerHTML = `
      <span class="dot" style="background:${s.color}"></span>
      <div class="meta">
        <div class="name" title="${esc(s.meta.path)}">${esc(s.meta.name)}${i === 0 ? '<span class="tag">reference</span>' : ''}</div>
        <div class="sub">${fmtCount(s.meta.count)} splats · ${s.meta.sizeMB} MB · SH ${s.meta.shDegree}${status}</div>
      </div>
      ${i > 0 ? '<button type="button" class="icon" data-act="top" title="Make this the reference (top of the list)">↑</button>' : ''}
      <button type="button" class="icon" data-act="eye" title="${s.visible ? 'Hide' : 'Show'}">${s.visible ? '◉' : '○'}</button>
      <button type="button" class="icon" data-act="remove" title="Remove from the scene">✕</button>`
    li.addEventListener('click', (e) => {
      const act = e.target.closest('button')?.dataset.act
      if (act === 'eye') setVisible(s, !s.visible)
      else if (act === 'remove') void removeScan(s.id)
      else if (act === 'top') moveToTop(s.id)
      else select(s.id)
      if (act) autosave()
    })
    list.appendChild(li)
  })
  refreshButtons()
}

function renderTransform() {
  const scan = selected()
  $('placePanel').hidden = !scan
  $('alignPanel').hidden = !scan || S.scans.length < 2
  if (!scan) return
  $('selName').textContent = scan.meta.name
  $('selName').style.color = scan.color
  const t = scan.transform
  const e = eulerFromQuat(t.rotation)
  const vals = { px: t.position[0], py: t.position[1], pz: t.position[2], rx: e[0], ry: e[1], rz: e[2], s: t.scale }
  if (document.activeElement !== $('sizeRange')) $('sizeRange').value = String(Math.max(-1, Math.min(1, Math.log10(t.scale))))
  for (const input of document.querySelectorAll('#placePanel input[data-k]')) {
    if (input === document.activeElement) continue
    const k = input.dataset.k
    const v = vals[k]
    input.value = k.startsWith('r') ? v.toFixed(2) : k === 's' ? v.toFixed(4) : v.toFixed(3)
  }
  $('undoBtn').disabled = !scan.history.length
}

function readTransformInputs(e) {
  const scan = selected()
  if (!scan) return
  const g = (k) => Number(document.querySelector(`input[data-k="${k}"]`).value)
  const k = e?.target?.dataset?.k || ''
  if (k === 's') {
    const v = g('s')
    if (v > 0) scaleAboutCenter(scan, v, true)
    return
  }
  if (k.startsWith('r')) {
    const eul = [g('rx'), g('ry'), g('rz')]
    if (eul.every(Number.isFinite)) rotateToAboutCenter(scan, quatFromEuler(eul), true)
    return
  }
  const pos = [g('px'), g('py'), g('pz')]
  if (!pos.every(Number.isFinite)) return
  const t = cloneT(scan.transform)
  t.position = pos
  setTransform(scan, t)
}

function renderPairs() {
  const scan = selected()
  const ol = $('pairList')
  ol.innerHTML = ''
  if (!scan) return
  scan.pairs.forEach((p, i) => {
    const w = pairWorld(p)
    const cur = w ? v3.len(v3.sub(apply(scan.transform, p.local), w)) : NaN
    const ref = S.scans.find((s) => s.id === p.refId)
    const res = scan.lastResiduals?.[i]
    const bad = res !== undefined && scan.lastResiduals.length > 3 && res > 3 * median(scan.lastResiduals)
    const li = document.createElement('li')
    if (bad) li.className = 'bad'
    li.innerHTML = `with ${esc(ref?.meta.name || '?')} · gap <span class="res">${fmtLen(cur)}</span><button type="button" class="icon" title="Delete this pair">✕</button>`
    li.querySelector('button').onclick = () => {
      scan.pairs.splice(i, 1)
      scan.lastResiduals = null
      renderPairs()
      autosave()
      markDirty()
    }
    ol.appendChild(li)
  })
  $('pairAlignBtn').disabled = S.busy || scan.pairs.length < 3
  $('pairAlignBtn').textContent = scan.pairs.length < 3 ? `Align from points (${scan.pairs.length}/3)` : `Align from ${scan.pairs.length} points`
  $('clearPairsBtn').disabled = !scan.pairs.length
}

function median(a) {
  const s = [...a].sort((x, y) => x - y)
  return s[Math.floor(s.length / 2)] || 0
}

function renderRefSelect() {
  const sel = $('refSelect')
  const scan = selected()
  const prev = sel.value
  sel.innerHTML = '<option value="all">all other visible scans</option>'
  for (const s of S.scans) {
    if (s === scan) continue
    const o = document.createElement('option')
    o.value = s.id
    o.textContent = s.meta.name
    sel.appendChild(o)
  }
  sel.value = [...sel.options].some((o) => o.value === prev) ? prev : 'all'
}

function refreshButtons() {
  const scan = selected()
  $('exportBtn').disabled = S.busy || !S.scans.some((s) => s.visible)
  $('icpBtn').disabled = S.busy || !scan || S.scans.length < 2
  $('pickBtn').disabled = S.busy || !scan || S.scans.length < 2
  $('addBtn').disabled = S.busy
  $('demoBtn').disabled = S.busy
  $('saveProjBtn').disabled = !S.scans.length || !native
  $('openProjBtn').disabled = S.busy || !native
  if (scan) $('pairAlignBtn').disabled = S.busy || scan.pairs.length < 3
}

// ---------------------------------------------------------------------------------------------
// overlay: selected scan's box and the picked point pairs

function drawOverlay() {
  const cv = $('overlay')
  const { w, h } = stageSize()
  const dpr = window.devicePixelRatio || 1
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
    cv.width = Math.round(w * dpr)
    cv.height = Math.round(h * dpr)
  }
  const ctx = cv.getContext('2d')
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, w, h)
  const scan = selected()
  if (scan && S.scans.length > 1 && scan.visible) {
    const c = boxCorners(scan)
    const edges = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]]
    const pts = c.map(project)
    ctx.strokeStyle = scan.color
    ctx.globalAlpha = 0.55
    ctx.lineWidth = 1
    ctx.setLineDash([5, 4])
    ctx.beginPath()
    for (const [a, b] of edges) {
      if (!pts[a] || !pts[b]) continue
      ctx.moveTo(pts[a][0], pts[a][1])
      ctx.lineTo(pts[b][0], pts[b][1])
    }
    ctx.stroke()
    ctx.setLineDash([])
    ctx.globalAlpha = 1
  }
  if (scan) {
    ctx.font = '600 11px -apple-system, Segoe UI, sans-serif'
    scan.pairs.forEach((p, i) => {
      const a = project(apply(scan.transform, p.local))
      const wpt = pairWorld(p)
      const b = wpt ? project(wpt) : null
      if (a && b) {
        ctx.strokeStyle = 'rgba(255,255,255,0.7)'
        ctx.setLineDash([3, 3])
        ctx.beginPath()
        ctx.moveTo(a[0], a[1])
        ctx.lineTo(b[0], b[1])
        ctx.stroke()
        ctx.setLineDash([])
      }
      if (b) marker(ctx, b, '#ffffff', String(i + 1), true)
      if (a) marker(ctx, a, scan.color, String(i + 1), false)
    })
    if (S.pick?.pending) {
      const a = project(apply(scan.transform, S.pick.pending.local))
      if (a) marker(ctx, a, scan.color, String(scan.pairs.length + 1), false)
    }
  }
  drawCleanOverlay(ctx, w, h)
  requestAnimationFrame(drawOverlay)
}

function drawCleanOverlay(ctx, w, h) {
  // selected splats (yellow, like SuperSplat)
  const { pos, f, r, u } = camPose()
  const t = tanHalfV()
  const kx = t * (w / h)
  for (const scan of S.scans) {
    const P = scan.highlight
    if (!P || !P.length || !scan.visible || !scan.meta.selected) continue
    const T = scan.transform
    const [qx, qy, qz, qw] = T.rotation
    const m = [
      1 - 2 * (qy * qy + qz * qz), 2 * (qx * qy - qz * qw), 2 * (qx * qz + qy * qw),
      2 * (qx * qy + qz * qw), 1 - 2 * (qx * qx + qz * qz), 2 * (qy * qz - qx * qw),
      2 * (qx * qz - qy * qw), 2 * (qy * qz + qx * qw), 1 - 2 * (qx * qx + qy * qy)
    ]
    const sgn = S.flip ? -1 : 1
    ctx.fillStyle = 'rgba(255, 214, 10, 0.85)'
    for (let i = 0; i < P.length; i += 3) {
      const lx = P[i] * T.scale
      const ly = P[i + 1] * T.scale
      const lz = P[i + 2] * T.scale
      const x = sgn * (m[0] * lx + m[1] * ly + m[2] * lz + T.position[0]) - pos[0]
      const y = sgn * (m[3] * lx + m[4] * ly + m[5] * lz + T.position[1]) - pos[1]
      const z = m[6] * lx + m[7] * ly + m[8] * lz + T.position[2] - pos[2]
      const d = x * f[0] + y * f[1] + z * f[2]
      if (d <= 0.01) continue
      const sx = ((x * r[0] + y * r[1] + z * r[2]) / (d * kx) + 1) * 0.5 * w
      const sy = (1 - (x * u[0] + y * u[1] + z * u[2]) / (d * t)) * 0.5 * h
      if (sx < 0 || sy < 0 || sx > w || sy > h) continue
      ctx.fillRect(sx - 1, sy - 1, 2, 2)
    }
  }
  // shape being drawn
  const sh = S.clean.shape
  ctx.lineWidth = 1.5
  ctx.strokeStyle = sh?.op === 'remove' ? '#f87171' : sh?.op === 'add' ? '#a3e635' : '#ffd60a'
  ctx.fillStyle = 'rgba(255, 214, 10, 0.08)'
  if (sh?.type === 'rect') {
    ctx.setLineDash([6, 4])
    ctx.strokeRect(Math.min(sh.x0, sh.x1), Math.min(sh.y0, sh.y1), Math.abs(sh.x1 - sh.x0), Math.abs(sh.y1 - sh.y0))
    ctx.fillRect(Math.min(sh.x0, sh.x1), Math.min(sh.y0, sh.y1), Math.abs(sh.x1 - sh.x0), Math.abs(sh.y1 - sh.y0))
    ctx.setLineDash([])
  } else if (sh?.type === 'poly' && sh.pts.length > 1) {
    ctx.setLineDash([6, 4])
    ctx.beginPath()
    ctx.moveTo(sh.pts[0][0], sh.pts[0][1])
    for (const [x, y] of sh.pts) ctx.lineTo(x, y)
    ctx.closePath()
    ctx.fill()
    ctx.stroke()
    ctx.setLineDash([])
  } else if (sh?.type === 'brush') {
    ctx.fillStyle = sh.op === 'remove' ? 'rgba(248,113,113,0.25)' : 'rgba(255,214,10,0.25)'
    const rad = S.clean.brush / 2
    for (const [x, y] of sh.pts) {
      ctx.beginPath()
      ctx.arc(x, y, rad, 0, Math.PI * 2)
      ctx.fill()
    }
  }
  const ks = selected()
  if (S.clean.tool === 'keep' && ks && S.clean.keep.length) {
    const pts = S.clean.keep.map((l) => project(apply(ks.transform, l)))
    const okPts = pts.filter(Boolean)
    if (okPts.length >= 2) {
      ctx.beginPath()
      okPts.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])))
      if (okPts.length >= 3) {
        ctx.closePath()
        ctx.fillStyle = 'rgba(251, 146, 60, 0.22)'
        ctx.fill()
      }
      ctx.strokeStyle = 'rgba(251, 146, 60, 0.98)'
      ctx.lineWidth = 3
      ctx.lineJoin = 'round'
      ctx.stroke()
    }
    pts.forEach((p, i) => {
      if (!p) return
      ctx.beginPath()
      ctx.arc(p[0], p[1], i === 0 ? 7 : 5, 0, Math.PI * 2)
      ctx.fillStyle = i === 0 ? 'rgb(249,115,22)' : 'rgb(251,146,60)'
      ctx.fill()
      ctx.strokeStyle = '#fff'
      ctx.lineWidth = 2
      ctx.stroke()
    })
  }
  if (S.clean.tool === 'brush' && S.clean.hover) {
    ctx.strokeStyle = '#ffd60a'
    ctx.beginPath()
    ctx.arc(S.clean.hover[0], S.clean.hover[1], S.clean.brush / 2, 0, Math.PI * 2)
    ctx.stroke()
  }
}

function marker(ctx, p, color, label, ring) {
  ctx.beginPath()
  ctx.arc(p[0], p[1], 6, 0, Math.PI * 2)
  if (ring) {
    ctx.lineWidth = 2
    ctx.strokeStyle = color
    ctx.stroke()
  } else {
    ctx.fillStyle = color
    ctx.fill()
    ctx.lineWidth = 1.5
    ctx.strokeStyle = '#000'
    ctx.stroke()
  }
  ctx.fillStyle = '#000'
  ctx.strokeStyle = '#000'
  ctx.lineWidth = 3
  ctx.strokeText(label, p[0] + 9, p[1] - 8)
  ctx.fillStyle = '#fff'
  ctx.fillText(label, p[0] + 9, p[1] - 8)
}

// ---------------------------------------------------------------------------------------------
// wiring

function wire() {
  $('addBtn').onclick = async () => {
    let paths
    if (native) paths = await native.openPlys()
    else {
      const t = prompt('Full paths of PLY files (comma separated):')
      paths = t ? t.split(',').map((s) => s.trim()).filter(Boolean) : []
    }
    if (paths?.length) await addPaths(paths)
  }
  $('demoBtn').onclick = async () => {
    try {
      const r = await runJob('/api/demo', {}, 'Building demo scans')
      const added = r.added.map((m) => addScanFromMeta(m))
      updateSceneSize()
      if (added.length) select(added[added.length - 1].id)
      frameAll()
      renderAll()
      autosave()
      toast('Two demo scans of one room. Scan B is out of place — pick 3+ matching points, then fine-tune.', 'ok')
    } catch (err) {
      toast(err.message, 'error')
    }
  }
  $('restoreBtn').onclick = async () => {
    const text = await native.lastSession()
    if (text) await loadProject(text)
  }
  $('saveProjBtn').onclick = async () => {
    const p = await native.saveProject(projectJson())
    if (p) toast(`Alignment saved to ${baseName(p)}`, 'ok')
  }
  $('openProjBtn').onclick = async () => {
    const text = await native.openProject()
    if (text) await loadProject(text)
  }
  for (const input of document.querySelectorAll('#placePanel input[data-k]')) {
    input.addEventListener('change', readTransformInputs)
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') input.blur()
    })
  }
  $('undoBtn').onclick = undo
  $('resetBtn').onclick = () => {
    const s = selected()
    if (s) setTransform(s, identity())
  }
  $('toViewBtn').onclick = () => {
    const sc = selected()
    if (!sc) return
    const { pos, f, up } = camPose()
    let fh = v3.sub(f, v3.scale(up, v3.dot(f, up)))
    fh = v3.len(fh) > 1e-4 ? v3.norm(fh) : v3.norm(walker.basis.forward)
    const b = sc.meta.robustBounds
    const size = Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]) * sc.transform.scale
    const targetView = v3.add(pos, v3.scale(fh, Math.max(1.5, size * 0.6)))
    const t = cloneT(sc.transform)
    t.position = v3.add(t.position, v3.sub(fromView(targetView), scanCenterWorld(sc)))
    setTransform(sc, t)
  }
  $('besideBtn').onclick = () => {
    const sc = selected()
    if (!sc) return
    if (S.scans.filter((x) => x !== sc && x.visible).length === 0) return toast('Show or add another scan first.')
    placeBeside(sc)
  }
  let sizeDragRecorded = false
  $('sizeRange').addEventListener('pointerdown', () => (sizeDragRecorded = false))
  $('sizeRange').addEventListener('input', () => {
    const sc = selected()
    if (!sc) return
    scaleAboutCenter(sc, Math.pow(10, Number($('sizeRange').value)), !sizeDragRecorded)
    sizeDragRecorded = true
  })
  $('sizeRange').addEventListener('change', () => {
    sizeDragRecorded = false
    $('sizeRange').blur()
  })
  for (const sel of document.querySelectorAll('select')) sel.addEventListener('change', () => sel.blur())
  $('speedSelect').onchange = () => {
    cam.speed = Number($('speedSelect').value)
    walker?.setMoveSpeed(cam.speed)
    $('speedSelect').blur()
  }
  $('startBtn').onclick = () => {
    walker?.resetToStart()
    markDirty()
  }
  for (const b of document.querySelectorAll('#cleanPanel [data-tool]')) {
    b.onclick = () => setCleanTool(S.clean.tool === b.dataset.tool ? null : b.dataset.tool)
  }
  $('keepUndoBtn').onclick = undoKeepPoint
  $('keepClearBtn').onclick = () => {
    S.clean.keep = []
    renderKeep()
  }
  $('keepCutBtn').onclick = () => void cutKeepArea()
  for (const b of document.querySelectorAll('#opSeg button')) {
    b.onclick = () => {
      S.clean.op = b.dataset.op
      for (const x of document.querySelectorAll('#opSeg button')) x.classList.toggle('active', x === b)
    }
  }
  $('brushSize').oninput = () => {
    S.clean.brush = Number($('brushSize').value)
    $('brushVal').textContent = `${S.clean.brush} px`
  }
  $('selAllBtn').onclick = () => selected() && cleanSelect(selected(), 'add', { type: 'all' })
  $('invertBtn').onclick = () => selected() && cleanSelect(selected(), 'invert', { type: 'all' })
  $('clearSelBtn').onclick = () => selected() && cleanSelect(selected(), 'clear')
  $('deleteBtn').onclick = () => void deleteSelected()
  $('hideUnderBtn').onclick = () => void hideUnder()
  $('undoDelBtn').onclick = async () => {
    if (S.clean.hideGroup && S.clean.hideGroup.coverId === selected()?.id) return undoHideUnder()
    const r = await cleanAction('/api/clean/undo', 'Restoring')
    if (r) toast(`Brought back ${fmtCount(r.restored)} splats.`, 'ok')
  }
  $('restoreAllBtn').onclick = () => void cleanAction('/api/clean/restoreAll', 'Restoring')
  $('pickBtn').onclick = () => (S.pick ? endPick() : startPick())
  $('bannerCancel').onclick = endPick
  $('clearPairsBtn').onclick = () => {
    const s = selected()
    if (!s) return
    s.pairs = []
    s.lastResiduals = null
    renderPairs()
    autosave()
  }
  $('pairAlignBtn').onclick = alignFromPairs
  $('icpBtn').onclick = fineTune
  $('exportBtn').onclick = exportPly
  $('trimCheck').onchange = () => {
    $('trimRow').hidden = !$('trimCheck').checked
    $('trimHint').hidden = !$('trimCheck').checked
  }
  $('trimRadius').oninput = () => ($('trimRadius').dataset.touched = '1')
  $('frameBtn').onclick = frameAll
  $('flipBtn').onclick = () => {
    S.flip = !S.flip
    applyFlip()
    frameAll()
    autosave()
  }
}

async function main() {
  wire()
  try {
    await initViewer()
  } catch (err) {
    $('boot').classList.add('error')
    $('boot').textContent = 'The 3D viewer could not start:\n' + (err && err.message ? err.message : err)
    return
  }
  $('boot').hidden = true
  initInput()
  drawOverlay()
  try {
    const boot = await api('/api/bootstrap')
    for (const m of boot.scans) addScanFromMeta(m)
    if (boot.scans.length) {
      updateSceneSize()
      select(S.scans[S.scans.length - 1].id)
      frameAll()
    }
  } catch (err) {
    toast(err.message, 'error')
  }
  if (native && !S.scans.length) {
    try {
      const last = JSON.parse((await native.lastSession()) || 'null')
      if (last?.scans?.length) $('restoreWrap').hidden = false
    } catch (_) {}
  }
  renderAll()
}

// expose a little for automated checks / debugging
window.__stitch = { projectJson, loadProject, hideUnder, setTransform, select, setVisible, camInfo: () => { const c = camEntity.camera; return { h: c.horizontalFov, fov: c.fov, aspect: c.aspectRatio } }, S, cam, cutKeepArea, setCleanTool, cleanSelect, deleteSelected, frameAll, addPaths, project, rayAt, get walker() { return walker }, nudge, placeBeside }

void main()
