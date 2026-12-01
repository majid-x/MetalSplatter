const { contextBridge, ipcRenderer, webUtils } = require('electron')

contextBridge.exposeInMainWorld('stitchNative', {
  openPlys: () => ipcRenderer.invoke('open-plys'),
  savePly: (name) => ipcRenderer.invoke('save-ply', name),
  saveProject: (json) => ipcRenderer.invoke('save-project', json),
  openProject: () => ipcRenderer.invoke('open-project'),
  autosave: (json) => ipcRenderer.invoke('autosave', json),
  lastSession: () => ipcRenderer.invoke('last-session'),
  showInFolder: (p) => ipcRenderer.invoke('show-in-folder', p),
  /** Real path of a file dropped onto the window. */
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file)
    } catch (_) {
      return null
    }
  }
})
