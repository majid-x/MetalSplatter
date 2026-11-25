const statusEl = document.getElementById('status')
const pickABtn = document.getElementById('pickA')
const pickBBtn = document.getElementById('pickB')
const stitchBtn = document.getElementById('stitch')
const demoBtn = document.getElementById('demo')
const tabs = document.getElementById('tabs')
const iframe = document.getElementById('viewer')
const overlay = document.getElementById('overlay')
const oxEl = document.getElementById('ox')
const oyEl = document.getElementById('oy')
const ozEl = document.getElementById('oz')

/** @type {{ path: string, name: string } | null} */
let plyA = null
/** @type {{ path: string, name: string } | null} */
let plyB = null

/** @type {null | { urls: Record<string,string>, workspace: any }} */
let prepared = null
let preparing = false

function setFileButton(btn, file, label) {
  if (file) {
    btn.textContent = file.name
    btn.classList.add('filled')
    btn.title = file.path
  } else {
    btn.textContent = label
    btn.classList.remove('filled')
    btn.title = label
  }
}

function updateStitchEnabled() {
  stitchBtn.disabled = preparing || !plyA || !plyB
}

function viewButtonsEnabled(on) {
  for (const btn of tabs.querySelectorAll('button')) {
    btn.disabled = !on
  }
}

function setActive(view) {
  for (const btn of tabs.querySelectorAll('button')) {
    btn.classList.toggle('active', btn.dataset.view === view)
  }
}

function show(view) {
  const url = prepared?.urls?.[view]
  if (!url) {
    overlay.classList.remove('hidden')
    overlay.textContent = 'Nothing to show yet — stitch two PLYs first'
    return
  }
  setActive(view)
  overlay.classList.remove('hidden')
  overlay.textContent = 'Loading viewer…'
  iframe.src = url

  if (prepared?.workspace) {
    const c = prepared.workspace.counts
    const label = prepared.workspace.sourceLabel || 'stitch'
    statusEl.textContent =
      view === 'left'
        ? `${label} · A · ${c.left.toLocaleString()} splats`
        : view === 'right'
          ? `${label} · B · ${c.right.toLocaleString()} splats`
          : `${label} · joined · ${c.joined.toLocaleString()} splats`
  }
}

tabs.addEventListener('click', (event) => {
  const btn = event.target.closest('button[data-view]')
  if (!btn || btn.disabled) return
  show(btn.dataset.view)
})

window.addEventListener('message', (event) => {
  const data = event.data
  if (data?.source !== 'splat-stitch-viewer') return
  if (data.type === 'loaded') {
    overlay.classList.add('hidden')
    return
  }
  if (data.type === 'error') {
    overlay.classList.remove('hidden')
    overlay.textContent = data.message || 'Viewer error'
  }
})

function readOffset() {
  return [
    Number(oxEl.value) || 0,
    Number(oyEl.value) || 0,
    Number(ozEl.value) || 0
  ]
}

async function runStitch() {
  if (preparing || !plyA || !plyB) return
  preparing = true
  updateStitchEnabled()
  viewButtonsEnabled(false)
  prepared = null

  try {
    statusEl.textContent = `Stitching ${plyA.name} + ${plyB.name}…`
    overlay.classList.remove('hidden')
    overlay.textContent = 'Merging PLYs — large files can take a minute…'

    const result = await window.stitch.prepareSource({
      mode: 'stitch',
      pathA: plyA.path,
      pathB: plyB.path,
      translateB: readOffset()
    })
    prepared = result
    viewButtonsEnabled(true)
    const off = result.workspace.translateB || [0, 0, 0]
    const offLabel =
      off[0] || off[1] || off[2]
        ? ` · offset B (${off[0]}, ${off[1]}, ${off[2]})`
        : ''
    statusEl.textContent = `${result.workspace.sourceLabel} · ready${offLabel}`
    show('joined')
  } catch (err) {
    statusEl.textContent = err instanceof Error ? err.message : String(err)
    overlay.classList.remove('hidden')
    overlay.textContent = statusEl.textContent
  } finally {
    preparing = false
    updateStitchEnabled()
  }
}

async function runDemo() {
  if (preparing) return
  preparing = true
  updateStitchEnabled()
  viewButtonsEnabled(false)
  prepared = null
  try {
    statusEl.textContent = 'Building dummy room…'
    overlay.classList.remove('hidden')
    overlay.textContent = 'Building dummy room…'
    const result = await window.stitch.prepareSource({ mode: 'dummy' })
    prepared = result
    viewButtonsEnabled(true)
    statusEl.textContent = `Dummy room · cut x=${result.workspace.cut.toFixed(2)}`
    show('joined')
  } catch (err) {
    statusEl.textContent = err instanceof Error ? err.message : String(err)
    overlay.classList.remove('hidden')
    overlay.textContent = statusEl.textContent
  } finally {
    preparing = false
    updateStitchEnabled()
  }
}

pickABtn.addEventListener('click', async () => {
  const file = await window.stitch.pickPly()
  if (!file) return
  plyA = file
  setFileButton(pickABtn, plyA, 'PLY A…')
  updateStitchEnabled()
  statusEl.textContent = plyB
    ? 'Both files chosen — click Stitch'
    : `A: ${plyA.name} — now choose PLY B`
})

pickBBtn.addEventListener('click', async () => {
  const file = await window.stitch.pickPly()
  if (!file) return
  plyB = file
  setFileButton(pickBBtn, plyB, 'PLY B…')
  updateStitchEnabled()
  statusEl.textContent = plyA
    ? 'Both files chosen — click Stitch'
    : `B: ${plyB.name} — now choose PLY A`
})

stitchBtn.addEventListener('click', () => {
  void runStitch()
})

demoBtn.addEventListener('click', () => {
  void runDemo()
})

async function init() {
  try {
    await window.stitch.getBootstrap()
    statusEl.textContent = 'Choose two PLY files, then Stitch'
    overlay.textContent = 'Pick PLY A and PLY B, then click Stitch'
  } catch (err) {
    statusEl.textContent = err instanceof Error ? err.message : String(err)
    overlay.textContent = 'Failed to start'
  }
}

void init()
