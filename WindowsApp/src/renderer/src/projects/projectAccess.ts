import { supabase } from '../lib/supabase'
import type { RemoteProject } from './types'

export function normalizeAccessIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const ids: string[] = []
  for (const entry of raw) {
    if (typeof entry === 'string' && entry.trim()) {
      ids.push(entry.trim().toLowerCase())
      continue
    }
    if (entry && typeof entry === 'object') {
      const record = entry as Record<string, unknown>
      const id = record.user_id ?? record.userId ?? record.id
      if (typeof id === 'string' && id.trim()) {
        ids.push(id.trim().toLowerCase())
      }
    }
  }
  return [...new Set(ids)]
}

export function isProjectOwner(project: RemoteProject, userId: string | null): boolean {
  if (!userId) return false
  return project.userId === userId.toLowerCase()
}

export async function lookupUserIdByEmail(email: string): Promise<string | null> {
  const trimmed = email.trim()
  if (!trimmed) return null

  const { data, error } = await supabase.rpc('lookup_user_id_by_email', {
    p_email: trimmed
  })

  if (error) throw error
  if (typeof data === 'string' && data.trim()) return data.trim().toLowerCase()
  return null
}

export type UserEmailSuggestion = {
  userId: string
  email: string
}

export async function searchUsersByEmail(
  query: string,
  limit = 8
): Promise<UserEmailSuggestion[]> {
  const trimmed = query.trim()
  if (trimmed.length < 2) return []

  const { data, error } = await supabase.rpc('search_users_by_email', {
    p_query: trimmed,
    p_limit: limit
  })

  if (error) throw error
  if (!Array.isArray(data)) return []

  const out: UserEmailSuggestion[] = []
  for (const row of data) {
    if (!row || typeof row !== 'object') continue
    const record = row as Record<string, unknown>
    const userId = typeof record.user_id === 'string' ? record.user_id.toLowerCase() : null
    const email = typeof record.email === 'string' ? record.email.trim() : null
    if (userId && email) out.push({ userId, email })
  }
  return out
}

export async function lookupUserEmails(userIds: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(userIds.map((id) => id.toLowerCase()).filter(Boolean))]
  const map = new Map<string, string>()
  if (unique.length === 0) return map

  const { data, error } = await supabase.rpc('lookup_user_emails', {
    p_user_ids: unique
  })

  if (error) throw error

  if (Array.isArray(data)) {
    for (const row of data) {
      if (!row || typeof row !== 'object') continue
      const record = row as Record<string, unknown>
      const id = typeof record.user_id === 'string' ? record.user_id.toLowerCase() : null
      const email = typeof record.email === 'string' ? record.email : null
      if (id && email) map.set(id, email)
    }
  }

  return map
}

export async function setProjectAccess(projectId: string, accessIds: string[]): Promise<string[]> {
  const normalized = [...new Set(accessIds.map((id) => id.toLowerCase()).filter(Boolean))]

  const { data, error } = await supabase
    .from('projects')
    .update({ access: normalized })
    .eq('id', projectId)
    .select('access')
    .single()

  if (error) throw error
  return normalizeAccessIds(data?.access)
}

export async function grantProjectAccess(
  project: RemoteProject,
  targetUserId: string
): Promise<string[]> {
  const next = normalizeAccessIds([...project.access, targetUserId])
  if (next.includes(project.userId)) {
    // Never put the owner into access — ownership is user_id.
    const withoutOwner = next.filter((id) => id !== project.userId)
    return setProjectAccess(project.id, withoutOwner)
  }
  return setProjectAccess(project.id, next)
}

export async function revokeProjectAccess(
  project: RemoteProject,
  targetUserId: string
): Promise<string[]> {
  const target = targetUserId.toLowerCase()
  const next = project.access.filter((id) => id !== target)
  return setProjectAccess(project.id, next)
}

/** Best-effort invite email. Grant already succeeded if this fails. */
export async function notifyProjectShareEmail(params: {
  toEmail: string
  projectName: string
  projectId: string
  ownerEmail?: string | null
}): Promise<void> {
  const payload = {
    toEmail: params.toEmail.trim(),
    projectName: params.projectName,
    projectId: params.projectId,
    ownerEmail: params.ownerEmail?.trim() || null
  }

  // Windows: Gmail SMTP via Electron main (WindowsApp/.env SMTP_*).
  if (typeof window !== 'undefined' && window.avgs?.mail?.notifyProjectShare) {
    try {
      await window.avgs.mail.notifyProjectShare({
        toEmail: payload.toEmail,
        projectName: payload.projectName,
        ownerEmail: payload.ownerEmail
      })
      return
    } catch (mailError) {
      // Fall through to Edge Function if local SMTP fails.
      console.warn('Local share mail failed, trying Edge Function', mailError)
    }
  }

  // Mac / cloud: Edge Function (see supabase/DEPLOY_SHARE_EMAIL.md).
  const { error } = await supabase.functions.invoke('notify-project-share', {
    body: payload
  })
  if (error) throw error
}
