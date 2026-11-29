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
      title = tr("正在检查更新…")
      message = tr("正在连接更新服务器获取最新版本信息。")
      break
    case "current":
      title = tr("您使用的就是最新版！")
      message = tr("LinkRead {0} 是当前的最新版本。", versionDisplay)
      break
    case "unconfigured":
      title = tr("此版本未启用自动更新")
      message = versionDisplay
        ? tr("当前版本为 LinkRead {0}。此构建未启用自动更新，请安装正式发行版。", versionDisplay)
        : tr("此安装包未启用自动更新。请安装带更新配置的正式发行版。")
      break
    case "checkFailed":
      title = tr("无法检查更新")
      message = status.reason === "timeout"
        ? tr("连接更新服务器超时，请检查网络连接后重试。")
        : tr("无法检查更新，请检查网络连接后重试。")
      break
    case "available":
      title = tr("发现新版本 LinkRead {0}", status.release.version)
      message = tr("当前版本 {0}。下载验证后可随时一键升级。", status.release.currentVersion)
      break
    case "downloading":
      title = tr("正在下载 LinkRead {0}", status.release.version)
      message = tr("下载将在后台自动验证签名，你可以先关闭此窗口继续使用。")
      break
    case "ready":
      title = tr("LinkRead {0} 已准备就绪", status.release.version)
      message = tr("更新包已下载并验证完成（{0} → {1}），升级后将自动重新打开。", status.release.currentVersion, status.release.version)
      break
    case "installing":
      title = tr("正在升级到 LinkRead {0}", status.release.version)
      message = tr("正在验证并安装更新，完成后将自动重新打开…")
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
              <span>{tr("更新内容")}</span>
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
                {tr("好")}
              </button>
            )}
            {(status.kind === "checking" || status.kind === "idle") && (
              <button type="button" className="secondary update-dialog-btn-full" onClick={onClose}>
                {tr("隐藏")}
              </button>
            )}
            {status.kind === "downloading" && (
              <button type="button" className="secondary update-dialog-btn-full" onClick={onClose}>
                {tr("后台继续下载")}
              </button>
            )}
            {status.kind === "checkFailed" && (
              <div className="update-dialog-btn-row">
                <button type="button" className="secondary" onClick={onClose}>{tr("关闭")}</button>
                <button ref={primaryButton} type="button" className="primary" onClick={onCheck}>{tr("重试")}</button>
              </div>
            )}
            {status.kind === "available" && (
              <div className="update-dialog-btn-row">
                <button type="button" className="secondary" onClick={onClose}>{tr("稍后")}</button>
                <button ref={primaryButton} type="button" className="primary" onClick={onDownload}>{tr("下载更新")}</button>
              </div>
            )}
            {status.kind === "ready" && (
              <div className="update-dialog-btn-row">
                <button type="button" className="secondary" onClick={onClose}>{tr("稍后")}</button>
                <button
                  ref={primaryButton}
                  type="button"
                  className="primary"
                  disabled={Boolean(blocker)}
                  onClick={onInstall}
                >
                  {tr("立即升级并重启")}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </dialog>
  )
}
