import nodemailer from 'nodemailer'
import { handle } from './ipc'
import { MAIL_CHANNELS, type ProjectShareMailPayload } from '../shared/mailChannels'

function smtpConfig(): { user: string; pass: string; from: string } | null {
  const user = (process.env.SMTP_USER || process.env.SMTP_FROM || '').trim()
  const pass = (process.env.SMTP_PASS || '').trim()
  if (!user || !pass) return null
  return {
    user,
    pass,
    from: (process.env.SMTP_FROM || user).trim()
  }
}

export async function sendProjectShareEmail(payload: ProjectShareMailPayload): Promise<void> {
  const smtp = smtpConfig()
  if (!smtp) {
    throw new Error('SMTP is not configured. Set SMTP_USER and SMTP_PASS in WindowsApp/.env')
  }

  const toEmail = payload.toEmail.trim()
  const projectName = payload.projectName.trim()
  if (!toEmail || !projectName) {
    throw new Error('toEmail and projectName are required')
  }

  const owner = (payload.ownerEmail || 'a Vroomk user').trim()
  const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: {
      user: smtp.user,
      pass: smtp.pass
    }
  })

  await transporter.sendMail({
    from: `Vroomk <${smtp.from}>`,
    to: toEmail,
    subject: `You've been given access to ${projectName}`,
    text: [
      'Hi,',
      '',
      `${owner} shared the project "${projectName}" with you on Vroomk.`,
      '',
      'Open the Vroomk app and sign in with this email to see it in your project list.',
      '',
      '— Vroomk'
    ].join('\n')
  })
}

export function registerShareMailIpc(): void {
  handle(MAIL_CHANNELS.notifyProjectShare, async (_event, payload: ProjectShareMailPayload) => {
    await sendProjectShareEmail(payload)
  })
}
