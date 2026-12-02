import { isTauri } from "@tauri-apps/api/core"
import { ArrowUpCircle, Download, LoaderCircle, RefreshCw } from "lucide-react"
import {
  downloadProgressLabel, installBlockerMessage,
  type UpdateInstallBlocker,
} from "./appUpdateState"
import appIconUrl from "./assets/app-icon.png"
import { tr } from "./language.ts"
import type { UpdatePreferences } from "./updatePreferences"
import type { AppUpdatesController } from "./useAppUpdates"

export function UpdateSettingsCard({
  value,
  onChange,
  updates,
  installBlocker,
  disabled = false,
  saveStatus,
  error,
}: {
  value: UpdatePreferences
  onChange: (next: UpdatePreferences) => void
  updates: AppUpdatesController
  installBlocker?: UpdateInstallBlocker
  disabled?: boolean
  saveStatus?: { text: string; saved: boolean }
  error?: string
}) {
  if (!isTauri()) return null

  const { status, currentVersion, configured } = updates
  const blockerText = status.kind === "ready" ? installBlockerMessage(installBlocker) : undefined
  const checking = status.kind === "checking"
  const downloading = status.kind === "downloading"
  const ready = status.kind === "ready"
  const installing = status.kind === "installing"

  let statusBadge: { text: string; active: boolean } | undefined
  if (ready) {
    statusBadge = { text: tr("v{0} ready", status.release.version), active: true }
  } else if (downloading) {
    statusBadge = {
      text: status.progress.percent !== null
        ? tr("Downloading {0}%", status.progress.percent)
        : tr("Downloading…"),
      active: false,
    }
  } else if (status.kind === "available") {
    statusBadge = { text: tr("v{0} available", status.release.version), active: false }
  } else if (status.kind === "current") {
    statusBadge = { text: tr("Up to date"), active: true }
  } else if (!configured && currentVersion) {
    statusBadge = { text: tr("Updates disabled"), active: false }
  }

  let summaryText: string
  if (ready) {
    summaryText = tr("LinkRead {0} has been downloaded and verified in the background. Upgrade whenever you’re ready.", status.release.version)
  } else if (downloading) {
    summaryText = tr("Downloading LinkRead {0} in background: {1}", status.release.version, downloadProgressLabel(status.progress))
  } else if (status.kind === "available") {
    summaryText = tr("LinkRead {0} is available. Download and verify it to upgrade anytime.", status.release.version)
  } else if (installing) {
    summaryText = tr("Verifying signature and installing LinkRead {0}…", status.release.version)
  } else if (!configured) {
    summaryText = tr("Automatic updates are disabled in this local build. Official releases check and download signed updates automatically.")
  } else if (status.kind === "current") {
    summaryText = tr("You’re running the latest version.")
  } else {
    summaryText = tr("Official releases automatically check for and download signed updates in the background.")
  }

  return (
    <section className="settings-card" aria-labelledby="settings-updates-heading">
      <header className="settings-card-header">
        <div className="settings-card-title">
          <h2 id="settings-updates-heading">{tr("Software Updates")}</h2>
        </div>
        <div className="settings-card-header-actions">
          {saveStatus?.text && <span className="settings-auto-save" role="status" data-state={saveStatus.saved ? "saved" : undefined}>
            {saveStatus.text}
          </span>}
          {statusBadge && (
            <span
              className="settings-auto-save storage-status-badge"
              role="status"
              data-state={statusBadge.active ? "saved" : undefined}
            >
              {statusBadge.active && <span className="settings-green-dot" aria-hidden="true" />}
              {statusBadge.text}
            </span>
          )}
        </div>
      </header>
      <div className="settings-card-body">
        <div className="update-settings-version-row">
          <div className="update-settings-identity">
            <img className="update-settings-icon" src={appIconUrl} alt="" width={36} height={36} aria-hidden="true" />
            <div className="update-settings-meta">
              <strong>{currentVersion ? `LinkRead ${currentVersion}` : "LinkRead"}</strong>
              <span>{summaryText}</span>
            </div>
          </div>
          <div className="update-settings-actions">
            {ready ? (
              <>
                <button
                  type="button"
                  className="secondary"
                  disabled={disabled || installing}
                  onClick={updates.openDialog}
                >
                  {tr("View details")}
                </button>
                <button
                  type="button"
                  className="primary"
                  disabled={disabled || installing || Boolean(installBlocker)}
                  onClick={() => void updates.install()}
                >
                  <ArrowUpCircle size={15} aria-hidden="true" />
                  {tr("Upgrade & Restart")}
                </button>
              </>
            ) : status.kind === "available" ? (
              <button
                type="button"
                className="primary"
                disabled={disabled}
                onClick={() => {
                  updates.openDialog()
                  void updates.download()
                }}
              >
                <Download size={15} aria-hidden="true" />
                {tr("Download Update")}
              </button>
            ) : downloading ? (
              <button
                type="button"
                className="secondary"
                disabled={disabled}
                onClick={updates.openDialog}
              >
                <LoaderCircle size={14} className="spin" aria-hidden="true" />
                {tr("View Progress")}
              </button>
            ) : (
              <button
                type="button"
                className="secondary"
                disabled={disabled || checking || installing}
                onClick={() => updates.check(true)}
              >
                {checking
                  ? <LoaderCircle size={14} className="spin" aria-hidden="true" />
                  : <RefreshCw size={14} aria-hidden="true" />}
                {checking ? tr("Checking…") : tr("Check for Updates")}
              </button>
            )}
          </div>
        </div>

        {error && <p className="error-line" role="alert">{error}</p>}
        {blockerText && <small className="settings-field-hint update-settings-blocker">{blockerText}</small>}

        <label className="settings-field reading-toggle-field" htmlFor="settings-update-auto-check">
          <span className="settings-label">{tr("Check automatically")}</span>
          <div className="reading-toggle-control">
            <input
              id="settings-update-auto-check"
              type="checkbox"
              className="settings-toggle"
              checked={value.autoCheck}
              disabled={disabled}
              onChange={event => onChange({ ...value, autoCheck: event.target.checked })}
            />
            <span>{tr("Periodically check for new releases on launch and in the background")}</span>
          </div>
        </label>

        <label className="settings-field reading-toggle-field" htmlFor="settings-update-auto-download">
          <span className="settings-label">{tr("Download automatically")}</span>
          <div className="reading-toggle-control">
            <input
              id="settings-update-auto-download"
              type="checkbox"
              className="settings-toggle"
              checked={value.autoDownload}
              disabled={disabled || !value.autoCheck}
              onChange={event => onChange({ ...value, autoDownload: event.target.checked })}
            />
            <span>{tr("Download and verify updates in the background, then show an Upgrade button when ready")}</span>
          </div>
        </label>
      </div>
    </section>
  )
}
