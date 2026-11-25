const { app, BrowserWindow, ipcMain, dialog } = require('electron')
const path = require('path')
const {
  prepareDummyWorkspace,
  prepareWorkspaceFromTwoPlys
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
  // Prefer nav beside each source PLY; joined uses A’s nav for eye pose.
  const navA = ws.pathA || ws.sourcePath || ws.left
  const navB = ws.pathB || ws.right
  return {
    full: media.buildViewerUrl(ws.full, { navBeside: navA }),
    left: media.buildViewerUrl(ws.left, { navBeside: navA }),
    right: media.buildViewerUrl(ws.right, { navBeside: navB }),
    joined: media.buildViewerUrl(ws.joined, { navBeside: navA })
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
  return { origin: media.origin }
})

ipcMain.handle('pick-ply', async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  const result = await dialog.showOpenDialog(win || undefined, {
    title: 'Choose a Gaussian splat PLY',
    properties: ['openFile'],
    filters: [
      { name: 'Gaussian splat PLY', extensions: ['ply'] },
      { name: 'All files', extensions: ['*'] }
    ]
  })
  if (result.canceled || !result.filePaths?.[0]) return null
  const filePath = result.filePaths[0]
  return {
    path: filePath,
    name: path.basename(filePath)
  }
})

ipcMain.handle('preview-url', async (_e, filePath) => {
  if (!media) throw new Error('App not ready')
  if (!filePath) return null
  return media.buildViewerUrl(filePath)
})

ipcMain.handle('prepare-source', async (_e, payload) => {
  if (!media) throw new Error('App not ready')
  const mode = payload?.mode || 'stitch'
  const workRoot = path.join(app.getPath('userData'), 'workspaces')

  if (mode === 'dummy') {
    workspace = prepareDummyWorkspace(path.join(workRoot, 'dummy'))
  } else if (mode === 'stitch') {
    const pathA = payload?.pathA
    const pathB = payload?.pathB
    if (!pathA || !pathB) throw new Error('Choose two PLY files to stitch')
    const id = Buffer.from(`${pathA}|${pathB}`.toLowerCase())
      .toString('base64url')
      .slice(0, 28)
    const translateB = Array.isArray(payload?.translateB)
      ? [
          Number(payload.translateB[0]) || 0,
          Number(payload.translateB[1]) || 0,
          Number(payload.translateB[2]) || 0
        ]
      : [0, 0, 0]
    workspace = prepareWorkspaceFromTwoPlys(pathA, pathB, path.join(workRoot, id), {
      translateB
    })
  } else {
    throw new Error('Unknown mode: ' + mode)
  }

  return {
    workspace,
    urls: urlsFor(workspace)
  }
})
