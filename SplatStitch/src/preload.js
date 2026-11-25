const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('stitch', {
  getBootstrap: () => ipcRenderer.invoke('get-bootstrap'),
  pickPly: () => ipcRenderer.invoke('pick-ply'),
  previewUrl: (filePath) => ipcRenderer.invoke('preview-url', filePath),
  prepareSource: (payload) => ipcRenderer.invoke('prepare-source', payload)
})
