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
}: {
  value: UpdatePreferences
  onChange: (next: UpdatePreferences) => void
  updates: AppUpdatesController
  installBlocker?: UpdateInstallBlocker
  disabled?: boolean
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
    statusBadge = { text: tr("v{0} 已就绪", status.release.version), active: true }
  } else if (downloading) {
    statusBadge = {
      text: status.progress.percent !== null
        ? tr("下载中 {0}%", status.progress.percent)
        : tr("正在下载…"),
      active: false,
    }
  } else if (status.kind === "available") {
    statusBadge = { text: tr("发现 v{0}", status.release.version), active: false }
  } else if (status.kind === "current") {
    statusBadge = { text: tr("已是最新版"), active: true }
  } else if (!configured && currentVersion) {
    statusBadge = { text: tr("未启用自动更新"), active: false }
  }

  let summaryText: string
  if (ready) {
    summaryText = tr("LinkRead {0} 已在后台下载并验证完成，可随时一键升级。", status.release.version)
  } else if (downloading) {
    summaryText = tr("正在后台下载 LinkRead {0}：{1}", status.release.version, downloadProgressLabel(status.progress))
  } else if (status.kind === "available") {
    summaryText = tr("发现新版本 LinkRead {0}，下载验证后可随时升级。", status.release.version)
  } else if (installing) {
    summaryText = tr("正在验证签名并安装 LinkRead {0}…", status.release.version)
  } else if (!configured) {
    summaryText = tr("此本地构建未启用自动更新，正式发行版支持自动检查与后台下载。")
  } else if (status.kind === "current") {
    summaryText = tr("当前已是最新版本。")
  } else {
    summaryText = tr("正式发行版会自动检查并在后台静默下载签名更新。")
  }

  return (
    <section className="settings-card" aria-labelledby="settings-updates-heading">
      <header className="settings-card-header">
        <div className="settings-card-title">
          <h2 id="settings-updates-heading">{tr("软件更新")}</h2>
        </div>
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
                  {tr("查看详情")}
                </button>
                <button
                  type="button"
                  className="primary"
                  disabled={disabled || installing || Boolean(installBlocker)}
                  onClick={() => void updates.install()}
                >
                  <ArrowUpCircle size={15} aria-hidden="true" />
                  {tr("立即升级并重启")}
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
                {tr("下载更新")}
              </button>
            ) : downloading ? (
              <button
                type="button"
                className="secondary"
                disabled={disabled}
                onClick={updates.openDialog}
              >
                <LoaderCircle size={14} className="spin" aria-hidden="true" />
                {tr("查看下载进度")}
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
                {checking ? tr("检查中…") : tr("检查更新")}
              </button>
            )}
          </div>
        </div>

        {blockerText && <small className="settings-field-hint update-settings-blocker">{blockerText}</small>}

        <label className="settings-field reading-toggle-field" htmlFor="settings-update-auto-check">
          <span className="settings-label">{tr("自动检查更新")}</span>
          <div className="reading-toggle-control">
            <input
              id="settings-update-auto-check"
              type="checkbox"
              className="settings-toggle"
              checked={value.autoCheck}
              disabled={disabled}
              onChange={event => onChange({ ...value, autoCheck: event.target.checked })}
            />
            <span>{tr("启动及后台运行时定期检查是否有新版本")}</span>
          </div>
        </label>

        <label className="settings-field reading-toggle-field" htmlFor="settings-update-auto-download">
          <span className="settings-label">{tr("自动下载更新")}</span>
          <div className="reading-toggle-control">
            <input
              id="settings-update-auto-download"
              type="checkbox"
              className="settings-toggle"
              checked={value.autoDownload}
              disabled={disabled || !value.autoCheck}
              onChange={event => onChange({ ...value, autoDownload: event.target.checked })}
            />
            <span>{tr("发现新版本后在后台静默下载并验签，完成后显示「立即升级」按钮")}</span>
          </div>
        </label>
      </div>
    </section>
  )
}
