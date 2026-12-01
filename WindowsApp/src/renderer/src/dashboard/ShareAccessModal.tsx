import { useEffect, useRef, useState } from 'react'
import { useAuth } from '../auth/AuthContext'
import {
  grantProjectAccess,
  lookupUserEmails,
  lookupUserIdByEmail,
  notifyProjectShareEmail,
  revokeProjectAccess,
  searchUsersByEmail,
  type UserEmailSuggestion
} from '../projects/projectAccess'
import type { RemoteProject } from '../projects/types'

type ShareAccessModalProps = {
  project: RemoteProject
  currentUserId: string
  onClose: () => void
  onAccessChange: (projectId: string, access: string[]) => void
}

export function ShareAccessModal({
  project,
  currentUserId,
  onClose,
  onAccessChange
}: ShareAccessModalProps) {
  const auth = useAuth()
  const [email, setEmail] = useState('')
  const [access, setAccess] = useState(project.access)
  const [emailById, setEmailById] = useState<Map<string, string>>(new Map())
  const [suggestions, setSuggestions] = useState<UserEmailSuggestion[]>([])
  const [showSuggestions, setShowSuggestions] = useState(false)
  const [busy, setBusy] = useState(false)
  const [loadingEmails, setLoadingEmails] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [statusMessage, setStatusMessage] = useState<string | null>(null)
  const searchSeq = useRef(0)

  useEffect(() => {
    setAccess(project.access)
  }, [project.access])

  useEffect(() => {
    let alive = true
    setLoadingEmails(true)
    void lookupUserEmails(access)
      .then((map) => {
        if (alive) setEmailById(map)
      })
      .catch(() => {
        if (alive) setEmailById(new Map())
      })
      .finally(() => {
        if (alive) setLoadingEmails(false)
      })
    return () => {
      alive = false
    }
  }, [access])

  useEffect(() => {
    const q = email.trim()
    if (q.length < 2) {
      setSuggestions([])
      return
    }

    const seq = ++searchSeq.current
    const timer = window.setTimeout(() => {
      void searchUsersByEmail(q)
        .then((rows) => {
          if (searchSeq.current !== seq) return
          const blocked = new Set([
            currentUserId.toLowerCase(),
            project.userId,
            ...access
          ])
          setSuggestions(rows.filter((row) => !blocked.has(row.userId)))
        })
        .catch(() => {
          if (searchSeq.current === seq) setSuggestions([])
        })
    }, 200)

    return () => window.clearTimeout(timer)
  }, [email, access, currentUserId, project.userId])

  async function handleGrant(overrideEmail?: string): Promise<void> {
    const trimmed = (overrideEmail ?? email).trim()
    if (!trimmed) {
      setErrorMessage('Enter an email address.')
      return
    }

    setBusy(true)
    setErrorMessage(null)
    setStatusMessage(null)
    setShowSuggestions(false)

    try {
      const targetId = await lookupUserIdByEmail(trimmed)
      if (!targetId) {
        setErrorMessage('No account found for that email.')
        return
      }
      if (targetId === currentUserId.toLowerCase() || targetId === project.userId) {
        setErrorMessage("You can't share a project with its owner.")
        return
      }
      if (access.includes(targetId)) {
        setErrorMessage('That user already has access.')
        return
      }

      const next = await grantProjectAccess({ ...project, access }, targetId)
      setAccess(next)
      onAccessChange(project.id, next)
      setEmailById((prev) => new Map(prev).set(targetId, trimmed))
      setEmail('')
      setSuggestions([])

      let emailNote = 'Invite email sent.'
      try {
        await notifyProjectShareEmail({
          toEmail: trimmed,
          projectName: project.name,
          projectId: project.id,
          ownerEmail: auth.email
        })
      } catch (mailError) {
        console.error('Share invite email failed', mailError)
        emailNote = 'Access granted, but the invite email could not be sent.'
      }

      setStatusMessage(
        `Access granted to ${trimmed}. They will see this project in their account. ${emailNote}`
      )
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Couldn't grant access.")
    } finally {
      setBusy(false)
    }
  }

  async function handleRevoke(userId: string): Promise<void> {
    setBusy(true)
    setErrorMessage(null)
    setStatusMessage(null)
    try {
      const next = await revokeProjectAccess({ ...project, access }, userId)
      setAccess(next)
      onAccessChange(project.id, next)
      setStatusMessage('Access removed.')
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Couldn't remove access.")
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop" role="presentation" onClick={onClose}>
      <div
        className="modal-card slim share-access-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="share-access-title"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="modal-header">
          <h2 id="share-access-title">Share access</h2>
          <button type="button" className="text-button" onClick={onClose}>
            Done
          </button>
        </header>

        <div className="modal-body">
          <p className="muted tight">
            Give another account access to <strong>{project.name}</strong>. They will see it in
            their project list.
          </p>

          <div className="field share-email-field">
            <span>Search by email</span>
            <input
              autoFocus
              type="text"
              autoComplete="off"
              value={email}
              disabled={busy}
              onChange={(event) => {
                setEmail(event.target.value)
                setShowSuggestions(true)
              }}
              onFocus={() => setShowSuggestions(true)}
              onBlur={() => {
                window.setTimeout(() => setShowSuggestions(false), 150)
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  void handleGrant()
                }
                if (event.key === 'Escape') {
                  setShowSuggestions(false)
                }
              }}
              placeholder="Start typing a name or email"
            />
            {showSuggestions && suggestions.length > 0 && (
              <ul className="share-email-suggestions" role="listbox">
                {suggestions.map((row) => (
                  <li key={row.userId}>
                    <button
                      type="button"
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        setEmail(row.email)
                        setShowSuggestions(false)
                        void handleGrant(row.email)
                      }}
                    >
                      {row.email}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="modal-actions">
            <button
              type="button"
              className="pill-button compact"
              disabled={busy || !email.trim()}
              onClick={() => void handleGrant()}
            >
              {busy ? 'Working…' : 'Give access'}
            </button>
          </div>

          {errorMessage && <p className="form-error">{errorMessage}</p>}
          {statusMessage && <p className="form-status">{statusMessage}</p>}

          <div className="share-access-list">
            <h3>People with access</h3>
            {loadingEmails && access.length > 0 && (
              <p className="muted tight">Loading…</p>
            )}
            {access.length === 0 ? (
              <p className="muted tight">No one else has access yet.</p>
            ) : (
              <ul>
                {access.map((userId) => (
                  <li key={userId}>
                    <span title={userId}>{emailById.get(userId) ?? userId}</span>
                    <button
                      type="button"
                      className="text-button danger"
                      disabled={busy}
                      onClick={() => void handleRevoke(userId)}
                    >
                      Remove
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
