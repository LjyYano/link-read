import { useEffect, useId, useRef, useState } from "react"
import { isTauri } from "@tauri-apps/api/core"
import {
  Cloud, FolderOpen, HardDrive, LoaderCircle, RefreshCw,
} from "lucide-react"
import {
  getStorageLocation, inspectLibraryTarget, openLibraryFolder, pickLibraryFolder,
  switchLibraryLocation, syncIcloudLibrary,
  type LibrarySwitchResult, type LibraryTargetInspection, type StorageLocationStatus, type StorageMode,
} from "./api"
import { tr } from "./language.ts"
import { SettingsHelp } from "./SettingsHelp"
import {
  defaultMigrateChoice, displayLibraryPath, shouldOfferMigration, storageModeLabel,
  storageStatusBadge, storageSwitchNotice,
} from "./storageLocation"
import "./article-dialog.css"

function StorageSwitchDialog({
  inspection,
  customPath,
  onSuccess,
  onCancel,
}: {
  inspection: LibraryTargetInspection
  customPath?: string
  onSuccess: (result: LibrarySwitchResult) => void
  onCancel: () => void
}) {
  const id = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  const confirmButton = useRef<HTMLButtonElement>(null)
  const mounted = useRef(true)
  const running = useRef(false)
  const offerMigration = shouldOfferMigration(inspection)
  const [migrate, setMigrate] = useState(() => defaultMigrateChoice(inspection))
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")

  useEffect(() => {
    mounted.current = true
    const previous = document.activeElement
    const element = dialog.current
    if (element && !element.open) element.showModal()
    confirmButton.current?.focus({ preventScroll: true })
    return () => {
      mounted.current = false
      if (element?.open) element.close()
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true })
    }
  }, [])

  async function handleConfirm() {
    if (running.current) return
    running.current = true
    setPending(true)
    setError("")
    try {
      const result = await switchLibraryLocation(
        inspection.mode,
        offerMigration ? migrate : false,
        customPath,
      )
      if (mounted.current) onSuccess(result)
    } catch (failure) {
      if (mounted.current) {
        setError(failure instanceof Error ? failure.message : String(failure))
      }
    } finally {
      running.current = false
      if (mounted.current) setPending(false)
    }
  }

  const title = inspection.isIcloudTarget
    ? tr("切换到 iCloud Drive")
    : tr("更改资料库保存位置")

  const targetDisplay = displayLibraryPath(inspection.targetPath)
  const currentDisplay = displayLibraryPath(inspection.currentPath)

  return (
    <dialog
      ref={dialog}
      className="article-dialog storage-switch-dialog"
      aria-labelledby={`${id}-title`}
      onCancel={event => {
        event.preventDefault()
        event.stopPropagation()
        if (!pending) onCancel()
      }}
      onKeyDown={event => {
        if (event.key === "Escape" || (event.metaKey && event.key === ".")) {
          event.stopPropagation()
          if (event.repeat || event.nativeEvent.isComposing || pending) event.preventDefault()
          else { event.preventDefault(); onCancel() }
        }
      }}
      onClick={event => {
        if (pending || event.target !== event.currentTarget) return
        const bounds = event.currentTarget.getBoundingClientRect()
        if (event.clientX < bounds.left || event.clientX > bounds.right
          || event.clientY < bounds.top || event.clientY > bounds.bottom) {
          onCancel()
        }
      }}
    >
      <header>
        <div>
          <h2 id={`${id}-title`}>{title}</h2>
          <p className="article-dialog-subtitle">
            {inspection.isIcloudTarget
              ? tr("文章归档与阅读进度将保存在 iCloud Drive，由 macOS 自动同步到同一 Apple 账户的其他 Mac。")
              : tr("更改后，新文章和阅读进度将保存在目标文件夹。")}
          </p>
        </div>
      </header>
      <div className="article-dialog-body">
        <div className="storage-switch-summary">
          <div className="storage-switch-row">
            <span className="storage-switch-key">{tr("当前位置")}</span>
            <span className="storage-switch-val" title={inspection.currentPath}>
              {currentDisplay}
              <small>{tr("（{0} 篇文章）", inspection.currentArticleCount)}</small>
            </span>
          </div>
          <div className="storage-switch-row">
            <span className="storage-switch-key">{tr("目标位置")}</span>
            <span className="storage-switch-val" title={inspection.targetPath}>
              {targetDisplay}
              <small>
                {inspection.targetExists
                  ? tr("（已有 {0} 篇文章）", inspection.targetArticleCount)
                  : tr("（将自动创建文件夹）")}
              </small>
            </span>
          </div>
        </div>

        {inspection.targetOtherEntries > 0 && (
          <p className="storage-switch-note">
            {tr("目标文件夹中已有 {0} 项其他文件或文件夹。LinkRead 只会读写自己的文章目录，不会改动其他文件。", inspection.targetOtherEntries)}
          </p>
        )}

        {offerMigration ? (
          <fieldset className="export-content-options" disabled={pending}>
            <legend>{tr("现有数据处理方式")}</legend>
            <label>
              <input
                type="radio"
                name="storage-migrate"
                checked={migrate}
                onChange={() => setMigrate(true)}
              />
              <span>
                <strong>{tr("迁移已有文章和阅读进度并切换（推荐）")}</strong>
                <small>
                  {inspection.targetArticleCount > 0
                    ? tr("将当前 {0} 篇文章合并复制到新位置（跳过目标已有同源文章），同时合并阅读进度。原目录文件会保留作为备份。", inspection.currentArticleCount)
                    : tr("将当前 {0} 篇文章和阅读进度复制到新位置，确认完成后再切换。原目录文件会保留作为备份。", inspection.currentArticleCount)}
                </small>
              </span>
            </label>
            <label>
              <input
                type="radio"
                name="storage-migrate"
                checked={!migrate}
                onChange={() => setMigrate(false)}
              />
              <span>
                <strong>{tr("仅切换位置，不迁移现有数据")}</strong>
                <small>
                  {inspection.targetArticleCount > 0
                    ? tr("直接加载目标位置已有的 {0} 篇文章，适合接入另一台 Mac 已同步的 iCloud 资料库。", inspection.targetArticleCount)
                    : tr("直接切换到目标位置，原有位置的文件保持不动。")}
                </small>
              </span>
            </label>
          </fieldset>
        ) : (
          <p className="storage-switch-note">
            {inspection.targetArticleCount > 0
              ? tr("目标位置已有 {0} 篇文章，切换后将立即加载这些文章与阅读进度。", inspection.targetArticleCount)
              : tr("当前位置暂无文章，切换后新生成的文章将保存在目标位置。")}
          </p>
        )}

        {error && <p className="error-line" role="alert">{error}</p>}
      </div>
      <footer>
        <button type="button" className="secondary" disabled={pending} onClick={onCancel}>
          {tr("取消")}
        </button>
        <button
          ref={confirmButton}
          type="button"
          className="primary"
          disabled={pending}
          onClick={() => void handleConfirm()}
        >
          {pending && <LoaderCircle size={14} className="spin" aria-hidden="true" />}
          {pending
            ? (offerMigration && migrate ? tr("正在迁移…") : tr("正在切换…"))
            : (offerMigration && migrate ? tr("迁移并切换") : tr("确认切换"))}
        </button>
      </footer>
    </dialog>
  )
}

export function StorageSettingsCard({
  disabled = false,
  busy = false,
  storageVersion = 0,
  onStorageChanged,
  onSyncRefresh,
}: {
  disabled?: boolean
  busy?: boolean
  storageVersion?: number
  onStorageChanged: (result: LibrarySwitchResult) => void
  onSyncRefresh?: () => Promise<void> | void
}) {
  const [status, setStatus] = useState<StorageLocationStatus>()
  const [loading, setLoading] = useState(isTauri())
  const [inspecting, setInspecting] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [pendingSwitch, setPendingSwitch] = useState<{
    inspection: LibraryTargetInspection
    customPath?: string
  }>()
  const mounted = useRef(true)
  const loadRevision = useRef(0)
  const actionRevision = useRef(0)

  useEffect(() => {
    mounted.current = true
    if (!isTauri()) {
      setLoading(false)
      return
    }
    const rev = ++loadRevision.current
    setLoading(true)
    setError("")
    getStorageLocation().then(
      next => {
        if (mounted.current && loadRevision.current === rev) setStatus(next)
      },
      failure => {
        if (mounted.current && loadRevision.current === rev) {
          setError(failure instanceof Error ? failure.message : String(failure))
        }
      },
    ).finally(() => {
      if (mounted.current && loadRevision.current === rev) setLoading(false)
    })
    return () => { mounted.current = false }
  }, [storageVersion])

  if (!isTauri()) return null

  const controlsDisabled = disabled || busy || loading || inspecting || Boolean(status?.envOverride)
  const badge = status ? storageStatusBadge(status) : undefined

  async function requestSwitch(mode: StorageMode, explicitCustomPath?: string) {
    if (controlsDisabled) return
    const rev = ++actionRevision.current
    setError("")
    setNotice("")
    setInspecting(true)
    try {
      let chosenPath = explicitCustomPath
      if (mode === "custom" && !chosenPath) {
        const picked = await pickLibraryFolder()
        if (!mounted.current || actionRevision.current !== rev) return
        if (!picked) return
        chosenPath = picked
      }
      const inspection = await inspectLibraryTarget(mode, chosenPath)
      if (!mounted.current || actionRevision.current !== rev) return
      if (inspection.sameLocation) {
        setNotice(tr("当前已在使用该保存位置。"))
        return
      }
      setPendingSwitch({ inspection, customPath: chosenPath })
    } catch (failure) {
      if (mounted.current && actionRevision.current === rev) {
        setError(failure instanceof Error ? failure.message : String(failure))
      }
    } finally {
      if (mounted.current && actionRevision.current === rev) setInspecting(false)
    }
  }

  async function handleOpenFolder() {
    setError("")
    try {
      await openLibraryFolder()
    } catch (failure) {
      if (mounted.current) setError(failure instanceof Error ? failure.message : String(failure))
    }
  }

  async function handleSyncNow() {
    if (syncing || loading) return
    const rev = ++actionRevision.current
    setSyncing(true)
    setError("")
    setNotice("")
    try {
      const result = await syncIcloudLibrary()
      await onSyncRefresh?.()
      const fresh = await getStorageLocation()
      if (!mounted.current || actionRevision.current !== rev) return
      setStatus(fresh)
      if (result.pendingPlaceholders > 0) {
        setNotice(tr("已请求从 iCloud 下载资料，仍有 {0} 个文件正在同步中，请稍后刷新。", result.pendingPlaceholders))
      } else {
        setNotice(tr("已刷新 iCloud Drive 资料库（共 {0} 篇文章）。", fresh.articleCount))
      }
    } catch (failure) {
      if (mounted.current && actionRevision.current === rev) {
        setError(failure instanceof Error ? failure.message : String(failure))
      }
    } finally {
      if (mounted.current && actionRevision.current === rev) setSyncing(false)
    }
  }

  const options: ReadonlyArray<{
    id: StorageMode
    label: string
    icon: typeof HardDrive
    unavailable?: boolean
  }> = [
    { id: "default", label: storageModeLabel("default"), icon: HardDrive },
    {
      id: "icloud",
      label: storageModeLabel("icloud"),
      icon: Cloud,
      unavailable: Boolean(status && !status.icloudAvailable),
    },
    { id: "custom", label: storageModeLabel("custom"), icon: FolderOpen },
  ]

  return (
    <section className="settings-card" aria-labelledby="settings-storage-heading">
      <header className="settings-card-header">
        <div className="settings-card-title">
          <h2 id="settings-storage-heading">{tr("存储与同步")}</h2>
          <SettingsHelp label={tr("存储与同步说明")}>
            <p>{tr("文章归档（原始字幕、AI 笔记、封面、已读与收藏、编辑详情）及阅读进度保存在所选位置。")}</p>
            <p>{tr("选择「iCloud Drive」后，资料库保存在 iCloud Drive/LinkRead，由 macOS 自动同步到登录同一 Apple 账户的其他 Mac。")}</p>
            <p>{tr("API 密钥、YouTube 认证、任务队列、语音与阅读渲染缓存始终仅保存在本机私有目录，不会上传或同步。")}</p>
          </SettingsHelp>
        </div>
        {badge && (
          <span
            className="settings-auto-save storage-status-badge"
            role="status"
            data-state={badge.active ? "saved" : undefined}
          >
            {badge.active && <span className="settings-green-dot" aria-hidden="true" />}
            {badge.text}
          </span>
        )}
      </header>
      <div className="settings-card-body">
        <div className="settings-field">
          <span className="settings-label" id="settings-storage-mode-label">{tr("保存位置")}</span>
          <div className="settings-field-control">
            <div
              className="settings-segmented storage-mode-segmented"
              role="radiogroup"
              aria-labelledby="settings-storage-mode-label"
              id="settings-storage-mode"
            >
              {options.map(option => {
                const Icon = option.icon
                const selected = status?.mode === option.id
                const optionDisabled = controlsDisabled || Boolean(option.unavailable)
                return (
                  <label
                    key={option.id}
                    className={[selected ? "is-selected" : "", optionDisabled ? "is-disabled" : ""].filter(Boolean).join(" ")}
                  >
                    <input
                      type="radio"
                      name="settings-storage-mode"
                      value={option.id}
                      checked={selected}
                      disabled={optionDisabled}
                      onChange={() => {
                        if (option.id === "custom" || !selected) {
                          void requestSwitch(option.id)
                        }
                      }}
                    />
                    <Icon size={14} aria-hidden="true" />
                    <span>{option.label}</span>
                  </label>
                )
              })}
            </div>
            {status && !status.icloudAvailable && (
              <small className="settings-field-hint">
                {tr("未检测到已启用的 iCloud Drive。可在 macOS「系统设置 → Apple 账户 → iCloud」中开启 iCloud 云盘。")}
              </small>
            )}
            {status?.envOverride && (
              <small className="settings-field-hint">
                {tr("当前启动环境设置了 LINKREAD_DESKTOP_LIBRARY，已优先使用该路径；取消环境变量后可在界面中更改。")}
              </small>
            )}
            {busy && !status?.envOverride && (
              <small className="settings-field-hint">
                {tr("当前有生成任务进行中，请等待任务结束或取消后再更改保存位置。")}
              </small>
            )}
          </div>
        </div>

        <div className="settings-field settings-field-static">
          <span className="settings-label">{tr("当前路径")}</span>
          <div className="settings-field-control storage-path-control">
            {loading ? (
              <span className="storage-path-loading">
                <LoaderCircle size={14} className="spin" aria-hidden="true" />
                {tr("正在读取存储位置…")}
              </span>
            ) : status ? (
              <>
                <div className="storage-path-value" title={status.activePath}>
                  <span className="storage-path-text">{displayLibraryPath(status.activePath)}</span>
                  <span className="storage-article-count">{tr("共 {0} 篇文章", status.articleCount)}</span>
                </div>
                <div className="storage-path-actions">
                  <button
                    type="button"
                    className="secondary"
                    disabled={loading || inspecting}
                    onClick={() => void handleOpenFolder()}
                  >
                    <FolderOpen size={14} aria-hidden="true" />
                    {tr("在访达打开")}
                  </button>
                  {status.mode === "custom" && !status.envOverride && (
                    <button
                      type="button"
                      className="secondary"
                      disabled={controlsDisabled}
                      onClick={() => void requestSwitch("custom")}
                    >
                      {inspecting && <LoaderCircle size={14} className="spin" aria-hidden="true" />}
                      {tr("更改文件夹…")}
                    </button>
                  )}
                  {status.isInIcloudDrive && (
                    <button
                      type="button"
                      className="secondary"
                      disabled={loading || inspecting || syncing}
                      onClick={() => void handleSyncNow()}
                    >
                      <RefreshCw size={14} className={syncing ? "spin" : undefined} aria-hidden="true" />
                      {syncing ? tr("同步中…") : tr("立即同步")}
                    </button>
                  )}
                </div>
              </>
            ) : null}
          </div>
        </div>

        {notice && <p className="storage-notice" role="status">{notice}</p>}
        {error && <p className="error-line" role="alert">{error}</p>}
      </div>

      {pendingSwitch && (
        <StorageSwitchDialog
          inspection={pendingSwitch.inspection}
          customPath={pendingSwitch.customPath}
          onSuccess={result => {
            setPendingSwitch(undefined)
            setStatus(result.status)
            setError("")
            setNotice(storageSwitchNotice(result))
            onStorageChanged(result)
          }}
          onCancel={() => setPendingSwitch(undefined)}
        />
      )}
    </section>
  )
}
