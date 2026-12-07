export const PHOTO_EXPORT_CHANNELS = {
  exportPdf: 'avgs:photos:export-pdf'
} as const

export type PhotoExportImage = {
  filename: string
  dataUrl: string
}
