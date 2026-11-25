const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('stitch', {
  getBootstrap: () => ipcRenderer.invoke('get-bootstrap'),
  previewUrl: (filePath) => ipcRenderer.invoke('preview-url', filePath),
  prepareSource: (payload) => ipcRenderer.invoke('prepare-source', payload)
})
