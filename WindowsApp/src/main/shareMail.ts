import nodemailer from 'nodemailer'
import { handle } from './ipc'
import { appDownloadLinks } from '../shared/appDownloadLinks'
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

function existingUserBody(owner: string, projectName: string): string {
  return [
    'Hi,',
    '',
    `${owner} shared the project "${projectName}" with you on Vroomk.`,
    '',
    'Open the Vroomk app and sign in with this email to see it in your project list.',
    '',
    '— Vroomk'
  ].join('\n')
}

function newUserBody(owner: string, projectName: string): string {
  return [
    'Hi,',
    '',
    `${owner} shared the project "${projectName}" with you on Vroomk.`,
    '',
    'Download the app, create an account with this same email, and the project will show up automatically:',
    '',
    `Windows: ${appDownloadLinks.windows}`,
    `Mac/iOS: ${appDownloadLinks.ios}`,
    '',
    '— Vroomk'
  ].join('\n')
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
  const isNewUser = payload.isNewUser === true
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
    subject: isNewUser
      ? `You're invited to view ${projectName} on Vroomk`
      : `You've been given access to ${projectName}`,
    text: isNewUser ? newUserBody(owner, projectName) : existingUserBody(owner, projectName)
  })
}

export function registerShareMailIpc(): void {
  handle(MAIL_CHANNELS.notifyProjectShare, async (_event, payload: ProjectShareMailPayload) => {
    await sendProjectShareEmail(payload)
  })
}
