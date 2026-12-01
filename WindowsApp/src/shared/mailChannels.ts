export const MAIL_CHANNELS = {
  notifyProjectShare: 'avgs:mail:notify-project-share'
} as const

export type ProjectShareMailPayload = {
  toEmail: string
  projectName: string
  ownerEmail?: string | null
}
