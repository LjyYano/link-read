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
import { isMacPlatform } from "./readerProtocol"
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
    ? tr("Switch to iCloud Drive")
    : tr("Change library location")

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
              ? tr("Article archives and reading positions will be saved in iCloud Drive and synced automatically by macOS.")
              : tr("After switching, articles and reading positions will be read from and saved to the target folder.")}
          </p>
        </div>
      </header>
      <div className="article-dialog-body">
        <div className="storage-switch-summary">
          <div className="storage-switch-row">
            <span className="storage-switch-key">{tr("Current")}</span>
            <span className="storage-switch-val" title={inspection.currentPath}>
              {currentDisplay}
              <small>{tr(" ({0} articles)", inspection.currentArticleCount)}</small>
            </span>
          </div>
          <div className="storage-switch-row">
            <span className="storage-switch-key">{tr("Target")}</span>
            <span className="storage-switch-val" title={inspection.targetPath}>
              {targetDisplay}
              <small>
                {inspection.targetExists
                  ? tr(" ({0} existing articles)", inspection.targetArticleCount)
                  : tr(" (folder will be created)")}
              </small>
            </span>
          </div>
        </div>

        {inspection.targetOtherEntries > 0 && (
          <p className="storage-switch-note">
            {tr("The target folder already contains {0} other items. LinkRead only manages its own article folders and leaves other files untouched.", inspection.targetOtherEntries)}
          </p>
        )}

        {offerMigration ? (
          <fieldset className="export-content-options" disabled={pending}>
            <legend>{tr("Existing library data")}</legend>
            <label>
              <input
                type="radio"
                name="storage-migrate"
                checked={migrate}
                onChange={() => setMigrate(true)}
              />
              <span>
                <strong>{tr("Migrate existing articles and reading progress (recommended)")}</strong>
                <small>
                  {inspection.targetArticleCount > 0
                    ? tr("Copies your {0} current articles into the new location (skipping duplicates already there) and merges reading positions. The old folder is kept as a backup.", inspection.currentArticleCount)
                    : tr("Copies your {0} current articles and reading positions into the new location before switching. The old folder is kept as a backup.", inspection.currentArticleCount)}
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
                <strong>{tr("Switch only, without migrating")}</strong>
                <small>
                  {inspection.targetArticleCount > 0
                    ? (isMacPlatform()
                      ? tr("Opens the {0} articles already in the target folder—ideal for connecting to an existing iCloud library from another Mac.", inspection.targetArticleCount)
                      : tr("Opens the {0} articles already in the target folder.", inspection.targetArticleCount))
                    : tr("Switches directly to the target folder while leaving files in the previous folder untouched.")}
                </small>
              </span>
            </label>
          </fieldset>
        ) : (
          <p className="storage-switch-note">
            {inspection.targetArticleCount > 0
              ? tr("The target folder already contains {0} articles and will load immediately after switching.", inspection.targetArticleCount)
              : tr("The current library has no articles yet. Newly generated articles will be saved in the target folder.")}
          </p>
        )}

        {error && <p className="error-line" role="alert">{error}</p>}
      </div>
      <footer>
        <button type="button" className="secondary" disabled={pending} onClick={onCancel}>
          {tr("Cancel")}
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
            ? (offerMigration && migrate ? tr("Migrating…") : tr("Switching…"))
            : (offerMigration && migrate ? tr("Migrate & switch") : tr("Switch location"))}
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
  const isMac = isMacPlatform()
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
        setNotice(tr("Already using this library location."))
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
        setNotice(tr("Requested iCloud download; {0} files are still syncing. Refresh shortly.", result.pendingPlaceholders))
      } else {
        setNotice(tr("Refreshed iCloud Drive library ({0} articles).", fresh.articleCount))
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
          <h2 id="settings-storage-heading">{tr("Storage & Sync")}</h2>
          <SettingsHelp label={tr("About storage and sync")}>
            <p>{tr("Article archives (transcripts, AI notes, covers, read/starred flags, custom details) and reading positions are stored at this location.")}</p>
            {isMac && <p>{tr("Choosing iCloud Drive stores the library in iCloud Drive/LinkRead and syncs automatically across Macs signed into the same Apple Account.")}</p>}
            <p>{tr("API keys, YouTube cookies, task queue, speech cache, and rendered reader HTML always remain strictly local in the private app data folder.")}</p>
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
          <span className="settings-label" id="settings-storage-mode-label">{tr("Library location")}</span>
          <div className="settings-field-control">
            <div
              className="settings-segmented storage-mode-segmented"
              role="radiogroup"
              aria-labelledby="settings-storage-mode-label"
              id="settings-storage-mode"
            >
              {options.filter(option => isMac || option.id !== "icloud").map(option => {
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
            {isMac && status && !status.icloudAvailable && (
              <small className="settings-field-hint">
                {tr("iCloud Drive is not enabled on this Mac. Turn it on in System Settings → Apple Account → iCloud.")}
              </small>
            )}
            {status?.envOverride && (
              <small className="settings-field-hint">
                {tr("LINKREAD_DESKTOP_LIBRARY is set in the launch environment and takes precedence. Unset it to change locations here.")}
              </small>
            )}
            {busy && !status?.envOverride && (
              <small className="settings-field-hint">
                {tr("Wait for active generation tasks to finish or cancel them before changing the library location.")}
              </small>
            )}
          </div>
        </div>

        <div className="settings-field settings-field-static">
          <span className="settings-label">{tr("Current path")}</span>
          <div className="settings-field-control storage-path-control">
            {loading ? (
              <span className="storage-path-loading">
                <LoaderCircle size={14} className="spin" aria-hidden="true" />
                {tr("Loading library location…")}
              </span>
            ) : status ? (
              <>
                <div className="storage-path-value" title={status.activePath}>
                  <span className="storage-path-text">{displayLibraryPath(status.activePath)}</span>
                  <span className="storage-article-count">{tr("{0} articles", status.articleCount)}</span>
                </div>
                <div className="storage-path-actions">
                  <button
                    type="button"
                    className="secondary"
                    disabled={loading || inspecting}
                    onClick={() => void handleOpenFolder()}
                  >
                    <FolderOpen size={14} aria-hidden="true" />
                    {isMac ? tr("Open in Finder") : tr("Open folder")}
                  </button>
                  {status.mode === "custom" && !status.envOverride && (
                    <button
                      type="button"
                      className="secondary"
                      disabled={controlsDisabled}
                      onClick={() => void requestSwitch("custom")}
                    >
                      {inspecting && <LoaderCircle size={14} className="spin" aria-hidden="true" />}
                      {tr("Change folder…")}
                    </button>
                  )}
                  {isMac && status.isInIcloudDrive && (
                    <button
                      type="button"
                      className="secondary"
                      disabled={loading || inspecting || syncing}
                      onClick={() => void handleSyncNow()}
                    >
                      <RefreshCw size={14} className={syncing ? "spin" : undefined} aria-hidden="true" />
                      {syncing ? tr("Syncing…") : tr("Sync now")}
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
