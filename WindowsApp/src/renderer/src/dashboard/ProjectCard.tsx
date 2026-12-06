import { useEffect, useState } from 'react'
import { useAuth } from '../auth/AuthContext'
import { formatBytes } from '../lib/formatBytes'
import { buildProjectWebUrl } from '../lib/projectWebUrl'
import { useDownloads } from '../projects/DownloadContext'
import { isProjectOwner, type ProjectShareState } from '../projects/projectAccess'
import { projectAccent, projectCategoryLabel, type RemoteProject } from '../projects/types'
import { ShareAccessModal } from './ShareAccessModal'

export function ProjectCard({
  project,
  onOpen,
  onAccessChange
}: {
  project: RemoteProject
  onOpen: () => void
  onAccessChange?: (projectId: string, share: ProjectShareState) => void
}) {
  const auth = useAuth()
  const downloads = useDownloads()
  const [from, to] = projectAccent(project.id)
  const status = downloads.statusFor(project.id)
  const [cached, setCached] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [shareOpen, setShareOpen] = useState(false)
  const ownsProject = isProjectOwner(project, auth.userId)
  const sharedBadge = !ownsProject

  useEffect(() => {
    let alive = true
    void downloads.isCached(project.id, project.remoteURL).then((value) => {
      if (alive) setCached(value)
    })
    return () => {
      alive = false
    }
  }, [downloads, project.id, project.remoteURL, downloads.cacheRevision])

  const progress = status.state === 'downloading' ? status.progress : null

  let statusLabel = 'Cloud project'
  if (sharedBadge) statusLabel = 'Shared with you'
  if (cached) statusLabel = sharedBadge ? 'Shared · Ready offline' : 'Ready offline'
  else if (status.state === 'downloading') {
    statusLabel = progress?.totalBytes
      ? `Downloading ${Math.round((progress.receivedBytes / progress.totalBytes) * 100)}%`
      : 'Downloading…'
  } else if (status.state === 'unpacking') statusLabel = 'Preparing…'
  else if (status.state === 'failed') statusLabel = status.message

  return (
    <article className="project-card">
      <div className="project-thumb-wrap">
        <button type="button" className="project-thumb" onClick={onOpen}>
          <span
            className="project-thumb-fill"
            style={{ background: `linear-gradient(135deg, ${from}, ${to})` }}
          />
          <span className="project-thumb-status">
            <span className="project-thumb-icon" aria-hidden>
              {cached ? '✓' : status.state === 'failed' ? '!' : '↓'}
            </span>
            {statusLabel}
            {progress && (
              <span className="card-progress">
                <span className="progress-track">
                  <span
                    className="progress-fill"
                    style={{
                      width: progress.totalBytes
                        ? `${Math.min(100, (progress.receivedBytes / progress.totalBytes) * 100)}%`
                        : '40%'
                    }}
                  />
                </span>
                <span className="progress-label">
                  {formatBytes(progress.receivedBytes)}
                  {progress.totalBytes ? ` / ${formatBytes(progress.totalBytes)}` : ''}
                </span>
              </span>
            )}
          </span>
        </button>

        <div className="project-card-actions">
          {status.state === 'downloading' && (
            <button
              type="button"
              className="card-action"
              title="Stop download"
              onClick={() => void downloads.stopDownload(project.id)}
            >
              ■
            </button>
          )}
          <div className="card-menu">
            <button
              type="button"
              className="card-action"
              aria-label="Project actions"
              onClick={() => setMenuOpen((open) => !open)}
            >
              ▾
            </button>
            {menuOpen && (
              <div className="card-menu-panel">
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false)
                    const remote = project.remoteURL.toLowerCase()
                    let path = remote
                    try {
                      path = new URL(project.remoteURL).pathname.toLowerCase()
                    } catch {
                      // keep raw
                    }
                    if (path.endsWith('.zip')) {
                      window.alert(
                        'Open in web needs a direct .ply / .sog / .splat URL. This project is still a .zip (desktop unpacks it; web cannot yet).'
                      )
                      return
                    }
                    const url = buildProjectWebUrl(project)
                    void window.avgs.shell.openExternal(url).catch((error) => {
                      console.error('Open in web failed', error)
                    })
                  }}
                >
                  Open in web
                </button>
                {ownsProject && (
                  <button
                    type="button"
                    onClick={() => {
                      setMenuOpen(false)
                      setShareOpen(true)
                    }}
                  >
                    Share access
                  </button>
                )}
                {status.state === 'downloading' && (
                  <button
                    type="button"
                    className="danger"
                    onClick={() => {
                      setMenuOpen(false)
                      void downloads.stopDownload(project.id)
                    }}
                  >
                    Stop Download
                  </button>
                )}
                <button
                  type="button"
                  className="danger"
                  disabled={!cached && status.state !== 'downloading'}
                  onClick={() => {
                    setMenuOpen(false)
                    void downloads.removeCache(project.id)
                  }}
                >
                  Delete local copy
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      <button type="button" className="project-meta" onClick={onOpen}>
        <span className="project-name">{project.name}</span>
        <span className="project-category">
          {sharedBadge ? 'Shared' : projectCategoryLabel(project)}
        </span>
        <span className="project-open" aria-hidden>
          ↗
        </span>
      </button>

      {shareOpen && auth.userId && (
        <ShareAccessModal
          project={project}
          currentUserId={auth.userId}
          onClose={() => setShareOpen(false)}
          onAccessChange={(projectId, share) => {
            onAccessChange?.(projectId, share)
          }}
        />
      )}
    </article>
  )
}
