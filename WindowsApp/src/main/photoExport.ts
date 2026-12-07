import { app, BrowserWindow, dialog, shell } from 'electron'
import { writeFile } from 'fs/promises'
import { join } from 'path'
import { handle } from './ipc'
import {
  PHOTO_EXPORT_CHANNELS,
  type PhotoExportImage
} from '../shared/photoExportChannels'

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function buildPhotosPdfHtml(images: PhotoExportImage[]): string {
  const pages = images
    .map((image, index) => {
      const title = escapeHtml(image.filename || `image ${index + 1}`)
      return `<section class="page">
  <p class="title">${title}</p>
  <div class="frame"><img src="${image.dataUrl}" alt="" /></div>
</section>`
    })
    .join('\n')

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<style>
  @page { margin: 28px; }
  html, body { margin: 0; padding: 0; background: #fff; color: #4d4d4d; font-family: Helvetica, Arial, sans-serif; }
  .page { page-break-after: always; display: flex; flex-direction: column; min-height: calc(100vh - 56px); box-sizing: border-box; }
  .page:last-child { page-break-after: auto; }
  .title { margin: 0 0 12px; font-size: 10pt; font-weight: 400; word-break: break-all; }
  .frame { flex: 1; display: flex; align-items: center; justify-content: center; min-height: 0; }
  img { max-width: 100%; max-height: calc(100vh - 90px); object-fit: contain; }
</style>
</head>
<body>
${pages}
</body>
</html>`
}

export async function exportPhotosPdf(
  parent: BrowserWindow | null,
  images: PhotoExportImage[]
): Promise<string | null> {
  const usable = images.filter(
    (image) =>
      typeof image?.dataUrl === 'string' &&
      image.dataUrl.startsWith('data:image/') &&
      image.dataUrl.includes(',')
  )
  if (usable.length === 0) {
    throw new Error('Select at least one image with preview data.')
  }

  const html = buildPhotosPdfHtml(
    usable.map((image, index) => ({
      filename: (image.filename || `image ${index + 1}`).trim() || `image ${index + 1}`,
      dataUrl: image.dataUrl
    }))
  )

  const win = new BrowserWindow({
    show: false,
    webPreferences: { sandbox: true, javascript: false, contextIsolation: true }
  })
  let pdf: Buffer
  try {
    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
    pdf = await win.webContents.printToPDF({
      printBackground: true,
      pageSize: 'A4',
      margins: { top: 0.4, bottom: 0.4, left: 0.4, right: 0.4 }
    })
  } finally {
    win.destroy()
  }

  const defaultName = `splat_images_${Math.floor(Date.now() / 1000)}.pdf`
  const options = {
    title: 'Export Photos PDF',
    defaultPath: join(app.getPath('documents'), defaultName),
    filters: [{ name: 'PDF', extensions: ['pdf'] }]
  }
  const result = parent ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options)
  if (result.canceled || !result.filePath) return null
  await writeFile(result.filePath, pdf)
  shell.showItemInFolder(result.filePath)
  return result.filePath
}

export function registerPhotoExportIpc(): void {
  handle(PHOTO_EXPORT_CHANNELS.exportPdf, async (event, images: PhotoExportImage[]) =>
    exportPhotosPdf(BrowserWindow.fromWebContents(event.sender), Array.isArray(images) ? images : [])
  )
}
