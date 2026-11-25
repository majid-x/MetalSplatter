const statusEl = document.getElementById('status')
const sourceEl = document.getElementById('source')
const tabs = document.getElementById('tabs')
const iframe = document.getElementById('viewer')
const overlay = document.getElementById('overlay')

/** @type {null | { urls: Record<string,string>, workspace: any }} */
let prepared = null
let previewUrl = null
let preparing = false

function halfButtonsEnabled(on) {
  for (const btn of tabs.querySelectorAll('button')) {
    if (btn.dataset.view === 'full') continue
    btn.disabled = !on
  }
}

function setActive(view) {
  for (const btn of tabs.querySelectorAll('button')) {
    btn.classList.toggle('active', btn.dataset.view === view)
  }
}

function show(view) {
  const url =
    view === 'full'
      ? prepared?.urls?.full || previewUrl
      : prepared?.urls?.[view]
  if (!url) {
    overlay.classList.remove('hidden')
    overlay.textContent =
      view === 'full' ? 'No PLY selected' : 'Still splitting — wait a moment…'
    return
  }
  setActive(view)
  overlay.classList.remove('hidden')
  overlay.textContent = 'Loading viewer…'
  iframe.src = url

  if (prepared?.workspace) {
    const c = prepared.workspace.counts
    const label = prepared.workspace.sourceLabel || 'splat'
    statusEl.textContent =
      view === 'full'
        ? `${label} · full · ${c.full.toLocaleString()} splats`
        : view === 'left'
          ? `${label} · left · ${c.left.toLocaleString()} splats`
          : view === 'right'
            ? `${label} · right · ${c.right.toLocaleString()} splats`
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
    // Keep a soft status if halves are still cooking.
    if (!preparing) overlay.classList.add('hidden')
    else overlay.classList.add('hidden')
    return
  }
  if (data.type === 'error') {
    overlay.classList.remove('hidden')
    overlay.textContent = data.message || 'Viewer error'
  }
})

async function prepareSelected() {
  if (preparing) return
  preparing = true
  halfButtonsEnabled(false)
  prepared = null

  const value = sourceEl.value
  try {
    if (value === '__dummy__') {
      statusEl.textContent = 'Building dummy room…'
      overlay.classList.remove('hidden')
      overlay.textContent = 'Building dummy room…'
      const result = await window.stitch.prepareSource({ mode: 'dummy' })
      prepared = result
      previewUrl = result.urls.full
      halfButtonsEnabled(true)
      statusEl.textContent = `Dummy room · cut x=${result.workspace.cut.toFixed(2)}`
      show('full')
      return
    }

    // 1) Show full WindowsApp PLY immediately
    previewUrl = await window.stitch.previewUrl(value)
    statusEl.textContent = 'Showing your WindowsApp splat — splitting halves…'
    show('full')

    // 2) Split + join in background (can take a while for ~200MB)
    const result = await window.stitch.prepareSource({ mode: 'vroomk', path: value })
    prepared = result
    previewUrl = result.urls.full
    halfButtonsEnabled(true)
    statusEl.textContent = `${result.workspace.sourceLabel} · halves ready (cut x=${result.workspace.cut.toFixed(2)})`
  } catch (err) {
    statusEl.textContent = err instanceof Error ? err.message : String(err)
    overlay.classList.remove('hidden')
    overlay.textContent = statusEl.textContent
  } finally {
    preparing = false
  }
}

sourceEl.addEventListener('change', () => {
  void prepareSelected()
})

async function init() {
  try {
    const boot = await window.stitch.getBootstrap()
    sourceEl.innerHTML = ''

    if (boot.sources.length === 0) {
      const opt = document.createElement('option')
      opt.value = '__dummy__'
      opt.textContent = 'Dummy room (no WindowsApp cache found)'
      sourceEl.appendChild(opt)
      statusEl.textContent = 'No Vroomk cache PLYs — using dummy'
    } else {
      for (const src of boot.sources) {
        const opt = document.createElement('option')
        opt.value = src.path
        opt.textContent = `${src.label} (${src.mb} MB)`
        sourceEl.appendChild(opt)
      }
      const dummy = document.createElement('option')
      dummy.value = '__dummy__'
      dummy.textContent = 'Dummy room (synthetic)'
      sourceEl.appendChild(dummy)

      if (boot.defaultSource) sourceEl.value = boot.defaultSource
    }

    await prepareSelected()
  } catch (err) {
    statusEl.textContent = err instanceof Error ? err.message : String(err)
    overlay.textContent = 'Failed to start'
  }
}

void init()
