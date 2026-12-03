import { useEffect, useRef, useState } from 'react'
import { useAuth } from '../auth/AuthContext'
import {
  accessPendingEmails,
  accessUserIds,
  grantPendingProjectAccess,
  grantProjectAccess,
  isValidShareEmail,
  lookupUserEmails,
  lookupUserIdByEmail,
  notifyProjectShareEmail,
  revokePendingProjectAccess,
  revokeProjectAccess,
  searchUsersByEmail,
  type ProjectShareState,
  type UserEmailSuggestion
} from '../projects/projectAccess'
import type { RemoteProject } from '../projects/types'

type ShareAccessModalProps = {
  project: RemoteProject
  currentUserId: string
  onClose: () => void
  onAccessChange: (projectId: string, share: ProjectShareState) => void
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
  const [loadingEmails, setLoadingEmails] = useState(() => accessUserIds(project.access).length > 0)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [statusMessage, setStatusMessage] = useState<string | null>(null)
  const searchSeq = useRef(0)

  const memberIds = accessUserIds(access)
  const pendingEmails = accessPendingEmails(access)

  useEffect(() => {
    setAccess(project.access)
  }, [project.access])

  useEffect(() => {
    let alive = true
    const missing = memberIds.filter((id) => !emailById.has(id))
    if (memberIds.length === 0) {
      setLoadingEmails(false)
      return
    }
    if (missing.length === 0) {
      setLoadingEmails(false)
      return
    }

    setLoadingEmails(true)
    void lookupUserEmails(memberIds)
      .then((map) => {
        if (!alive) return
        setEmailById((prev) => {
          const next = new Map(prev)
          for (const [id, value] of map) next.set(id, value)
          return next
        })
      })
      .catch(() => {
        // Keep any known emails; unresolved ids stay blank while listed.
      })
      .finally(() => {
        if (alive) setLoadingEmails(false)
      })
    return () => {
      alive = false
    }
  }, [memberIds.join('|')])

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
          const blocked = new Set([currentUserId.toLowerCase(), project.userId, ...memberIds])
          setSuggestions(rows.filter((row) => !blocked.has(row.userId)))
        })
        .catch(() => {
          if (searchSeq.current === seq) setSuggestions([])
        })
    }, 200)

    return () => window.clearTimeout(timer)
  }, [email, memberIds.join('|'), currentUserId, project.userId])

  function applyShare(next: ProjectShareState): void {
    setAccess(next.access)
    onAccessChange(project.id, next)
  }

  async function handleGrant(overrideEmail?: string): Promise<void> {
    const trimmed = (overrideEmail ?? email).trim().toLowerCase()
    if (!trimmed) {
      setErrorMessage('Enter an email address.')
      return
    }
    if (!isValidShareEmail(trimmed)) {
      setErrorMessage('Enter a valid email address.')
      return
    }
    if (auth.email && trimmed === auth.email.trim().toLowerCase()) {
      setErrorMessage("You can't share a project with yourself.")
      return
    }

    setBusy(true)
    setErrorMessage(null)
    setStatusMessage(null)
    setShowSuggestions(false)

    try {
      const targetId = await lookupUserIdByEmail(trimmed)
      const current: RemoteProject = { ...project, access }

      if (targetId) {
        if (targetId === currentUserId.toLowerCase() || targetId === project.userId) {
          setErrorMessage("You can't share a project with its owner.")
          return
        }
        if (memberIds.includes(targetId)) {
          setErrorMessage('That user already has access.')
          return
        }

        const next = await grantProjectAccess(current, targetId, trimmed)
        applyShare(next)
        setEmailById((prev) => new Map(prev).set(targetId, trimmed))
        setEmail('')
        setSuggestions([])

        let emailNote = 'Invite email sent.'
        try {
          await notifyProjectShareEmail({
            toEmail: trimmed,
            projectName: project.name,
            projectId: project.id,
            ownerEmail: auth.email,
            isNewUser: false
          })
        } catch (mailError) {
          console.error('Share invite email failed', mailError)
          emailNote = 'Access granted, but the invite email could not be sent.'
        }

        setStatusMessage(
          `Access granted to ${trimmed}. They will see this project in their account. ${emailNote}`
        )
        return
      }

      if (pendingEmails.includes(trimmed)) {
        setErrorMessage('That email is already invited.')
        return
      }

      const next = await grantPendingProjectAccess(current, trimmed)
      applyShare(next)
      setEmail('')
      setSuggestions([])

      let emailNote = 'Invite email sent with app download links.'
      try {
        await notifyProjectShareEmail({
          toEmail: trimmed,
          projectName: project.name,
          projectId: project.id,
          ownerEmail: auth.email,
          isNewUser: true
        })
      } catch (mailError) {
        console.error('Share invite email failed', mailError)
        emailNote = 'Invite saved, but the email could not be sent.'
      }

      setStatusMessage(
        `Invite sent to ${trimmed}. When they create a Vroomk account with this email, the project will appear in their dashboard. ${emailNote}`
      )
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Couldn't grant access.")
    } finally {
      setBusy(false)
    }
  }

  async function handleRevokeUser(userId: string): Promise<void> {
    setBusy(true)
    setErrorMessage(null)
    setStatusMessage(null)
    try {
      const next = await revokeProjectAccess({ ...project, access }, userId)
      applyShare(next)
      setStatusMessage('Access removed.')
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Couldn't remove access.")
    } finally {
      setBusy(false)
    }
  }

  async function handleRevokePending(pendingEmail: string): Promise<void> {
    setBusy(true)
    setErrorMessage(null)
    setStatusMessage(null)
    try {
      const next = await revokePendingProjectAccess({ ...project, access }, pendingEmail)
      applyShare(next)
      setStatusMessage('Invite removed.')
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Couldn't remove invite.")
    } finally {
      setBusy(false)
    }
  }

  const hasPeople = memberIds.length > 0 || pendingEmails.length > 0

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
            Give access to <strong>{project.name}</strong> by email. If they do not have an account
            yet, they get download links and will see the project after signing up.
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
            {!hasPeople ? (
              <p className="muted tight">No one else has access yet.</p>
            ) : (
              <ul>
                {memberIds.map((userId) => {
                  const label = emailById.get(userId)
                  return (
                    <li key={userId}>
                      <span title={label ?? undefined} className={label ? undefined : 'muted'}>
                        {label ?? (loadingEmails ? 'Loading…' : 'Unknown user')}
                      </span>
                      <button
                        type="button"
                        className="text-button danger"
                        disabled={busy}
                        onClick={() => void handleRevokeUser(userId)}
                      >
                        Remove
                      </button>
                    </li>
                  )
                })}
                {pendingEmails.map((pendingEmail) => (
                  <li key={`pending:${pendingEmail}`}>
                    <span title="Waiting for account">
                      {pendingEmail} <em className="share-pending-tag">Pending</em>
                    </span>
                    <button
                      type="button"
                      className="text-button danger"
                      disabled={busy}
                      onClick={() => void handleRevokePending(pendingEmail)}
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
