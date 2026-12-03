import { supabase } from '../lib/supabase'
import type { RemoteProject } from './types'

/** access jsonb stores user uuids and pending invite emails together. */
export function normalizeAccessEntries(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const entries: string[] = []
  for (const entry of raw) {
    if (typeof entry === 'string' && entry.trim()) {
      entries.push(entry.trim().toLowerCase())
      continue
    }
    if (entry && typeof entry === 'object') {
      const record = entry as Record<string, unknown>
      const id = record.user_id ?? record.userId ?? record.id
      if (typeof id === 'string' && id.trim()) {
        entries.push(id.trim().toLowerCase())
      }
    }
  }
  return [...new Set(entries)]
}

export function isPendingAccessEntry(value: string): boolean {
  return value.includes('@')
}

export function accessUserIds(access: string[]): string[] {
  return access.filter((value) => !isPendingAccessEntry(value))
}

export function accessPendingEmails(access: string[]): string[] {
  return access.filter((value) => isPendingAccessEntry(value))
}

export function isValidShareEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())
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
  const unique = [
    ...new Set(userIds.map((id) => id.toLowerCase()).filter((id) => id && !isPendingAccessEntry(id)))
  ]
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

export type ProjectShareState = {
  access: string[]
}

async function setProjectAccess(
  projectId: string,
  accessEntries: string[]
): Promise<ProjectShareState> {
  const access = normalizeAccessEntries(accessEntries)

  const { data, error } = await supabase
    .from('projects')
    .update({ access })
    .eq('id', projectId)
    .select('access')
    .single()

  if (error) throw error
  return { access: normalizeAccessEntries(data?.access) }
}

export async function grantProjectAccess(
  project: RemoteProject,
  targetUserId: string,
  invitedEmail?: string
): Promise<ProjectShareState> {
  const emailKey = invitedEmail?.trim().toLowerCase()
  const next = normalizeAccessEntries([
    ...project.access.filter((value) => value !== emailKey),
    targetUserId
  ]).filter((id) => id !== project.userId)
  return setProjectAccess(project.id, next)
}

export async function grantPendingProjectAccess(
  project: RemoteProject,
  email: string
): Promise<ProjectShareState> {
  const next = normalizeAccessEntries([...project.access, email]).filter(
    (value) => value !== project.userId
  )
  return setProjectAccess(project.id, next)
}

export async function revokeProjectAccess(
  project: RemoteProject,
  targetUserId: string
): Promise<ProjectShareState> {
  const target = targetUserId.toLowerCase()
  const next = project.access.filter((id) => id !== target)
  return setProjectAccess(project.id, next)
}

export async function revokePendingProjectAccess(
  project: RemoteProject,
  email: string
): Promise<ProjectShareState> {
  const target = email.trim().toLowerCase()
  const next = project.access.filter((value) => value !== target)
  return setProjectAccess(project.id, next)
}

/** Move pending email invites onto this user's access id after signup/login. */
export async function claimPendingProjectAccess(): Promise<number> {
  const { data, error } = await supabase.rpc('claim_pending_project_access')
  if (error) throw error
  return typeof data === 'number' ? data : 0
}

export async function notifyProjectShareEmail(params: {
  toEmail: string
  projectName: string
  projectId: string
  ownerEmail?: string | null
  isNewUser?: boolean
}): Promise<void> {
  const payload = {
    toEmail: params.toEmail.trim(),
    projectName: params.projectName,
    projectId: params.projectId,
    ownerEmail: params.ownerEmail?.trim() || null,
    isNewUser: params.isNewUser === true
  }

  if (typeof window !== 'undefined' && window.avgs?.mail?.notifyProjectShare) {
    try {
      await window.avgs.mail.notifyProjectShare({
        toEmail: payload.toEmail,
        projectName: payload.projectName,
        ownerEmail: payload.ownerEmail,
        isNewUser: payload.isNewUser
      })
      return
    } catch (mailError) {
      console.warn('Local share mail failed, trying Edge Function', mailError)
    }
  }

  const { error } = await supabase.functions.invoke('notify-project-share', {
    body: payload
  })
  if (error) throw error
}
