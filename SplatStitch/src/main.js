const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron')
const path = require('path')
const fs = require('fs')
const { startServer } = require('./server')

let media = null

/** Where the Vroomk Windows app caches downloaded splats (used as the default open folder). */
function vroomkCacheDir() {
  const dir = path.join(app.getPath('appData'), 'vroomk-windows', 'PrivateProjects')
  return fs.existsSync(dir) ? dir : null
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1000,
    minHeight: 640,
    title: 'SplatStitch',
    backgroundColor: '#07090c',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })
  // Keep the app on its own page; open any external link in the real browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url) && !url.startsWith(media.origin)) shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(media.origin)) e.preventDefault()
  })
  win.loadURL(media.appUrl)
}

app.whenReady().then(async () => {
  media = await startServer({
    publicDir: path.join(__dirname, '..', 'node_modules', '@playcanvas', 'supersplat-viewer', 'public'),
    workDir: path.join(app.getPath('userData'), 'work'),
    defaultDir: vroomkCacheDir()
  })
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  app.quit()
})

app.on('before-quit', () => {
  void media?.close?.()
})

const lastDirFile = () => path.join(app.getPath('userData'), 'last-dir.txt')
function lastDir(fallback) {
  try {
    const d = fs.readFileSync(lastDirFile(), 'utf8').trim()
    if (d && fs.existsSync(d)) return d
  } catch (_) {}
  return fallback || vroomkCacheDir() || app.getPath('documents')
}
function rememberDir(file) {
  try {
    fs.writeFileSync(lastDirFile(), path.dirname(file))
  } catch (_) {}
}

ipcMain.handle('open-plys', async (e) => {
  const r = await dialog.showOpenDialog(BrowserWindow.fromWebContents(e.sender), {
    title: 'Add splat PLY files',
    defaultPath: lastDir(),
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Gaussian splat PLY', extensions: ['ply'] }]
  })
  if (r.canceled || !r.filePaths.length) return []
  rememberDir(r.filePaths[0])
  return r.filePaths
})

ipcMain.handle('save-ply', async (e, suggestedName) => {
  const r = await dialog.showSaveDialog(BrowserWindow.fromWebContents(e.sender), {
    title: 'Export stitched PLY',
    defaultPath: path.join(lastDir(app.getPath('documents')), suggestedName || 'stitched.ply'),
    filters: [{ name: 'PLY', extensions: ['ply'] }]
  })
  if (r.canceled || !r.filePath) return null
  rememberDir(r.filePath)
  return r.filePath.toLowerCase().endsWith('.ply') ? r.filePath : r.filePath + '.ply'
})

ipcMain.handle('save-project', async (e, json) => {
  const r = await dialog.showSaveDialog(BrowserWindow.fromWebContents(e.sender), {
    title: 'Save alignment',
    defaultPath: path.join(lastDir(app.getPath('documents')), 'alignment.splatstitch.json'),
    filters: [{ name: 'SplatStitch alignment', extensions: ['json'] }]
  })
  if (r.canceled || !r.filePath) return null
  fs.writeFileSync(r.filePath, json)
  rememberDir(r.filePath)
  return r.filePath
})

ipcMain.handle('open-project', async (e) => {
  const r = await dialog.showOpenDialog(BrowserWindow.fromWebContents(e.sender), {
    title: 'Open alignment',
    defaultPath: lastDir(app.getPath('documents')),
    properties: ['openFile'],
    filters: [{ name: 'SplatStitch alignment', extensions: ['json'] }]
  })
  if (r.canceled || !r.filePaths.length) return null
  return fs.readFileSync(r.filePaths[0], 'utf8')
})

const sessionFile = () => path.join(app.getPath('userData'), 'last-session.json')
ipcMain.handle('autosave', async (_e, json) => {
  try {
    fs.writeFileSync(sessionFile(), json)
  } catch (_) {}
})
ipcMain.handle('last-session', async () => {
  try {
    return fs.readFileSync(sessionFile(), 'utf8')
  } catch (_) {
    return null
  }
})

ipcMain.handle('show-in-folder', async (_e, filePath) => {
  if (filePath) shell.showItemInFolder(filePath)
})
