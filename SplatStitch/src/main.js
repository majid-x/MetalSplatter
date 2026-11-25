const { app, BrowserWindow, ipcMain } = require('electron')
const path = require('path')
const {
  prepareDummyWorkspace,
  prepareWorkspaceFromPly,
  findVroomkSplatPlys
} = require('./lib/plyBinary')
const { startServer } = require('./server')

let media = null
/** @type {ReturnType<typeof prepareDummyWorkspace> | null} */
let workspace = null

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: 'SplatStitch',
    backgroundColor: '#07090c',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  })
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'))
}

function urlsFor(ws) {
  if (!media || !ws) return null
  // Halves live in a workspace folder — still use the source scene's nav.txt for eye pose.
  const navBeside = ws.sourcePath || ws.full
  return {
    full: media.buildViewerUrl(ws.full, { navBeside }),
    left: media.buildViewerUrl(ws.left, { navBeside }),
    right: media.buildViewerUrl(ws.right, { navBeside }),
    joined: media.buildViewerUrl(ws.joined, { navBeside })
  }
}

app.whenReady().then(async () => {
  const publicDir = path.join(
    __dirname,
    '..',
    'node_modules',
    '@playcanvas',
    'supersplat-viewer',
    'public'
  )
  media = await startServer({ publicDir })
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => {
  void media?.close?.()
})

ipcMain.handle('get-bootstrap', async () => {
  if (!media) throw new Error('App not ready')
  const sources = findVroomkSplatPlys(app.getPath('appData'))
  const defaultSource = sources[0]?.path || null
  return {
    origin: media.origin,
    sources,
    defaultSource,
    // Full view can open the real file immediately (before split finishes).
    previewUrl: defaultSource ? media.buildViewerUrl(defaultSource) : null
  }
})

ipcMain.handle('preview-url', async (_e, filePath) => {
  if (!media) throw new Error('App not ready')
  if (!filePath) return null
  return media.buildViewerUrl(filePath)
})

ipcMain.handle('prepare-source', async (_e, payload) => {
  if (!media) throw new Error('App not ready')
  const mode = payload?.mode || 'vroomk'
  const workRoot = path.join(app.getPath('userData'), 'workspaces')

  if (mode === 'dummy') {
    workspace = prepareDummyWorkspace(path.join(workRoot, 'dummy'))
  } else {
    const sourcePath = payload?.path
    if (!sourcePath) throw new Error('No PLY path')
    // Stable folder per source so re-open is faster if already split.
    const id = Buffer.from(sourcePath.toLowerCase()).toString('base64url').slice(0, 24)
    workspace = prepareWorkspaceFromPly(sourcePath, path.join(workRoot, id))
  }

  return {
    workspace,
    urls: urlsFor(workspace)
  }
})
