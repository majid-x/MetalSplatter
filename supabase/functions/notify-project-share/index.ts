import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1'
import { SMTPClient } from 'https://deno.land/x/denomailer@1.6.0/mod.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type'
}

const DOWNLOAD_LINKS = {
  windows: 'https://apps.microsoft.com/detail/9p3p9sjvr6gh',
  ios: 'https://apps.apple.com/pk/app/vroomk/id6817825552'
}

type NotifyBody = {
  toEmail?: string
  projectName?: string
  projectId?: string
  ownerEmail?: string | null
  isNewUser?: boolean
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    if (req.method !== 'POST') {
      return json({ error: 'Method not allowed' }, 405)
    }

    const authHeader = req.headers.get('Authorization')
    if (!authHeader?.startsWith('Bearer ')) {
      return json({ error: 'Missing authorization' }, 401)
    }

    const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? ''
    const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? ''
    const userClient = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: { Authorization: authHeader } }
    })

    const {
      data: { user },
      error: userError
    } = await userClient.auth.getUser()
    if (userError || !user) {
      return json({ error: 'Unauthorized' }, 401)
    }

    const body = (await req.json()) as NotifyBody
    const toEmail = body.toEmail?.trim()
    const projectName = body.projectName?.trim()
    if (!toEmail || !projectName) {
      return json({ error: 'toEmail and projectName are required' }, 400)
    }

    const smtpUser = Deno.env.get('SMTP_USER') ?? 'contactvroomk@gmail.com'
    const smtpPass = Deno.env.get('SMTP_PASS')
    if (!smtpPass) {
      return json({ error: 'SMTP is not configured' }, 500)
    }

    const ownerEmail = (body.ownerEmail?.trim() || user.email || 'a Vroomk user').trim()
    const isNewUser = body.isNewUser === true
    const subject = isNewUser
      ? `You're invited to view ${projectName} on Vroomk`
      : `You've been given access to ${projectName}`
    const text = isNewUser
      ? [
          `Hi,`,
          ``,
          `${ownerEmail} shared the project "${projectName}" with you on Vroomk.`,
          ``,
          `Download the app, create an account with this same email, and the project will show up automatically:`,
          ``,
          `Windows: ${DOWNLOAD_LINKS.windows}`,
          `Mac/iOS: ${DOWNLOAD_LINKS.ios}`,
          ``,
          `— Vroomk`
        ].join('\n')
      : [
          `Hi,`,
          ``,
          `${ownerEmail} shared the project "${projectName}" with you on Vroomk.`,
          ``,
          `Open the Vroomk app and sign in with this email to see it in your project list.`,
          ``,
          `— Vroomk`
        ].join('\n')

    const client = new SMTPClient({
      connection: {
        hostname: 'smtp.gmail.com',
        port: 465,
        tls: true,
        auth: {
          username: smtpUser,
          password: smtpPass
        }
      }
    })

    await client.send({
      from: `Vroomk <${smtpUser}>`,
      to: toEmail,
      subject,
      content: text
    })
    await client.close()

    return json({ ok: true })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error('notify-project-share failed', message)
    return json({ error: message }, 500)
  }
})

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/json'
    }
  })
}
