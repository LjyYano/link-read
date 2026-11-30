import { useEffect, useId, useRef } from "react"
import { LoaderCircle } from "lucide-react"
import appIconUrl from "./assets/app-icon.png"
import { useArticleDialog } from "./articleDialog"
import {
  downloadProgressLabel, installBlockerMessage, localizedReleaseNotes,
  type AppUpdateStatus, type UpdateInstallBlocker,
} from "./appUpdateState"
import { locale, tr } from "./language.ts"
import "./article-dialog.css"

export function AppUpdateDialog({
  status,
  currentVersion,
  blocker,
  onClose,
  onCheck,
  onDownload,
  onInstall,
}: {
  status: AppUpdateStatus
  currentVersion: string
  blocker?: UpdateInstallBlocker
  onClose: () => void
  onCheck: () => void
  onDownload: () => void
  onInstall: () => void
}) {
  const titleId = useId()
  const dialog = useArticleDialog()
  const primaryButton = useRef<HTMLButtonElement>(null)
  const installing = status.kind === "installing"
  const release = status.kind === "available" || status.kind === "downloading"
    || status.kind === "ready" || status.kind === "installing"
    ? status.release
    : undefined
  const releaseNotes = localizedReleaseNotes(release?.notes, locale())
  const hasNotes = Boolean(releaseNotes)
  const compact = status.kind === "current" || status.kind === "checking"
    || status.kind === "unconfigured" || status.kind === "checkFailed"
  const blockerText = status.kind === "ready" ? installBlockerMessage(blocker) : undefined
  const versionDisplay = status.kind === "current" || status.kind === "unconfigured" || status.kind === "checkFailed"
    ? (status.currentVersion || currentVersion)
    : currentVersion

  useEffect(() => {
    if (status.kind === "current" || status.kind === "unconfigured"
      || (status.kind === "ready" && !blocker) || status.kind === "available") {
      primaryButton.current?.focus({ preventScroll: true })
    }
  }, [status.kind, blocker])

  let title: string
  let message: string
  switch (status.kind) {
    case "checking":
    case "idle":
      title = tr("Checking for updates…")
      message = tr("Connecting to the update server to check for new releases.")
      break
    case "current":
      title = tr("You’re up to date!")
      message = tr("LinkRead {0} is currently the newest version available.", versionDisplay)
      break
    case "unconfigured":
      title = tr("Updates Unavailable")
      message = versionDisplay
        ? tr("You are running LinkRead {0}. Automatic updates are disabled in this build; install an official release to enable them.", versionDisplay)
        : tr("Automatic updates are disabled in this build. Install an official release with updates enabled.")
      break
    case "checkFailed":
      title = tr("Update Check Failed")
      message = status.reason === "timeout"
        ? tr("Checking for updates timed out. Check your connection and try again.")
        : tr("Could not check for updates. Check your connection and try again.")
      break
    case "available":
      title = tr("LinkRead {0} is Available", status.release.version)
      message = tr("You have version {0}. Download and verify the update to upgrade whenever you are ready.", status.release.currentVersion)
      break
    case "downloading":
      title = tr("Downloading LinkRead {0}", status.release.version)
      message = tr("The update will be verified automatically. You can close this dialog and continue using LinkRead.")
      break
    case "ready":
      title = tr("LinkRead {0} is Ready", status.release.version)
      message = tr("The verified update ({0} → {1}) is ready to install. LinkRead will reopen automatically.", status.release.currentVersion, status.release.version)
      break
    case "installing":
      title = tr("Upgrading to LinkRead {0}", status.release.version)
      message = tr("Verifying and installing the update. LinkRead will reopen automatically…")
      break
  }

  return (
    <dialog
      ref={dialog}
      className={`article-dialog update-dialog${compact ? " update-dialog-compact" : ""}${hasNotes ? " update-dialog-with-notes" : ""}`}
      aria-labelledby={titleId}
      onCancel={event => {
        event.preventDefault()
        event.stopPropagation()
        if (!installing) onClose()
      }}
      onKeyDown={event => {
        if (event.key === "Escape" || (event.metaKey && event.key === ".")) {
          event.stopPropagation()
          if (event.repeat || event.nativeEvent.isComposing || installing) {
            event.preventDefault()
          } else {
            event.preventDefault()
            onClose()
          }
        }
      }}
    >
      <div className="update-dialog-content">
        <div className="update-dialog-icon-wrap" aria-hidden="true">
          <img className="update-dialog-icon" src={appIconUrl} alt="" width={60} height={60} />
        </div>
        <h2 id={titleId} className="update-dialog-title">{title}</h2>
        <p className="update-dialog-message" role="status">
          {(status.kind === "checking" || status.kind === "idle" || installing) && (
            <LoaderCircle className="spin update-dialog-spinner" size={14} aria-hidden="true" />
          )}
          <span>{message}</span>
        </p>

        {status.kind === "downloading" && (
          <div className="update-dialog-progress" role="status" aria-live="polite">
            <div
              className="update-dialog-progress-track"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={status.progress.percent ?? undefined}
            >
              <div
                className={`update-dialog-progress-fill${status.progress.percent === null ? " is-indeterminate" : ""}`}
                style={status.progress.percent !== null ? { width: `${Math.max(4, status.progress.percent)}%` } : undefined}
              />
            </div>
            <span className="update-dialog-progress-meta">{downloadProgressLabel(status.progress)}</span>
          </div>
        )}

        {releaseNotes && (
          <div className="update-dialog-notes">
            <div className="update-dialog-notes-head">
              <span>{tr("What’s New")}</span>
              {release?.pubDate && <time>{release.pubDate}</time>}
            </div>
            <div className="update-dialog-notes-body">{releaseNotes}</div>
          </div>
        )}

        {blockerText && <p className="update-dialog-blocker" role="status">{blockerText}</p>}
        {(status.kind === "available" || status.kind === "ready") && status.error && (
          <p className="error-line update-dialog-error" role="alert">{status.error}</p>
        )}

        {!installing && (
          <div className="update-dialog-actions">
            {(status.kind === "current" || status.kind === "unconfigured") && (
              <button
                ref={primaryButton}
                type="button"
                className="primary update-dialog-btn-full"
                onClick={onClose}
              >
                {tr("OK")}
              </button>
            )}
            {(status.kind === "checking" || status.kind === "idle") && (
              <button type="button" className="secondary update-dialog-btn-full" onClick={onClose}>
                {tr("Hide")}
              </button>
            )}
            {status.kind === "downloading" && (
              <button type="button" className="secondary update-dialog-btn-full" onClick={onClose}>
                {tr("Continue in Background")}
              </button>
            )}
            {status.kind === "checkFailed" && (
              <div className="update-dialog-btn-row">
                <button type="button" className="secondary" onClick={onClose}>{tr("Close")}</button>
                <button ref={primaryButton} type="button" className="primary" onClick={onCheck}>{tr("Retry")}</button>
              </div>
            )}
            {status.kind === "available" && (
              <div className="update-dialog-btn-row">
                <button type="button" className="secondary" onClick={onClose}>{tr("Later")}</button>
                <button ref={primaryButton} type="button" className="primary" onClick={onDownload}>{tr("Download Update")}</button>
              </div>
            )}
            {status.kind === "ready" && (
              <div className="update-dialog-btn-row">
                <button type="button" className="secondary" onClick={onClose}>{tr("Later")}</button>
                <button
                  ref={primaryButton}
                  type="button"
                  className="primary"
                  disabled={Boolean(blocker)}
                  onClick={onInstall}
                >
                  {tr("Upgrade & Restart")}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </dialog>
  )
}
