import { useEffect, useId, useState } from "react"
import { ExternalLink, FileText, KeyRound, LoaderCircle, RotateCw, ShieldAlert, X } from "lucide-react"
import { openPrivacySettings } from "./api"
import { useArticleDialog } from "./articleDialog"
import { tr } from "./language"
import { isMacPlatform } from "./readerProtocol"
import type { YoutubeCookiePermissionKind } from "./youtubeGuidance"
import "./article-dialog.css"

export function YoutubeCookiePermissionDialog({
  kind,
  browserLabel,
  isDev,
  testing,
  onRetry,
  onUseCookiesFile,
  onClose,
}: {
  kind: YoutubeCookiePermissionKind
  browserLabel: string
  isDev: boolean
  testing: boolean
  onRetry: () => void
  onUseCookiesFile: () => void
  onClose: () => void
}) {
  const id = useId()
  const dialog = useArticleDialog()
  const [openingSettings, setOpeningSettings] = useState(false)
  const [openedSettings, setOpenedSettings] = useState(false)
  const [openError, setOpenError] = useState("")

  useEffect(() => {
    setOpenedSettings(false)
    setOpenError("")
  }, [kind, browserLabel])

  const isMac = isMacPlatform()
  const isKeychain = isMac && kind === "keychain"
  const isSafari = isMac && kind === "safari_full_disk_access"

  const title = isKeychain
    ? tr("macOS Keychain access required")
    : isSafari
    ? tr("Permission required to read Safari cookies")
    : tr("Permission required to read {0} cookies", browserLabel)

  const summary = !isMac
    ? tr("Make sure you are signed in to YouTube in this browser, or import a cookies.txt file.")
    : isKeychain
    ? tr("macOS Keychain denied access while decrypting {0}'s cookies. Retesting will trigger the macOS Keychain password prompt again.", browserLabel)
    : isSafari
    ? tr("macOS blocks other apps from reading Safari's container by default. Grant Full Disk Access in System Settings, or switch to another browser or cookies.txt.")
    : tr("macOS prevents apps from reading {0}'s local cookie data without permission and does not allow apps to show an inline prompt. Enable access in System Settings.", browserLabel)

  const steps = isKeychain
    ? [
        tr("Click Test again below and wait for the macOS Keychain access prompt."),
        tr("Enter your Mac login password (not your Apple ID password)."),
        tr("Click Always Allow (recommended) or Allow so you don't need to approve it every time."),
      ]
    : [
        tr("Click Open System Settings below to open Privacy & Security → Full Disk Access."),
        isDev
          ? tr("Enable the switch for the terminal or IDE running dev.sh (such as Terminal, iTerm, or Cursor), then restart that terminal.")
          : tr("Enable LinkRead in the list (or click + at the bottom left to add it from Applications), then reopen LinkRead if prompted."),
        tr("After granting access, return here and click Test again."),
      ]

  const alternativeNote = isSafari
    ? tr("Prefer not to change macOS permissions? Switch to Chrome or another browser, or import a cookies.txt file.")
    : tr("Prefer not to change macOS permissions? Use an exported cookies.txt file instead—no disk or Keychain permission required.")

  async function handleOpenSettings() {
    if (openingSettings) return
    setOpeningSettings(true)
    setOpenError("")
    try {
      await openPrivacySettings("full_disk_access")
      setOpenedSettings(true)
    } catch (error) {
      setOpenError(error instanceof Error ? error.message : String(error))
    } finally {
      setOpeningSettings(false)
    }
  }

  return (
    <dialog
      ref={dialog}
      className="article-dialog cookie-permission-dialog"
      aria-labelledby={`${id}-title`}
      onCancel={event => {
        event.preventDefault()
        event.stopPropagation()
        if (!testing) onClose()
      }}
      onKeyDown={event => {
        if (event.key === "Escape") {
          event.stopPropagation()
          if (event.repeat || event.nativeEvent.isComposing || testing) event.preventDefault()
          else onClose()
        }
      }}
      onClick={event => {
        if (testing || event.target !== event.currentTarget) return
        const bounds = event.currentTarget.getBoundingClientRect()
        if (event.clientX < bounds.left || event.clientX > bounds.right
          || event.clientY < bounds.top || event.clientY > bounds.bottom) {
          onClose()
        }
      }}
    >
      <header>
        <div className="cookie-permission-heading">
          <span className="cookie-permission-badge" aria-hidden="true">
            {isKeychain ? <KeyRound size={18} /> : <ShieldAlert size={18} />}
          </span>
          <div>
            <h2 id={`${id}-title`}>{title}</h2>
            <p className="article-dialog-subtitle">{summary}</p>
          </div>
        </div>
        <button className="icon-button" type="button" aria-label={tr("Close")} disabled={testing} onClick={onClose}>
          <X size={18} aria-hidden="true" />
        </button>
      </header>
      {isMac && <div className="article-dialog-body">
        <ol className="permission-steps">
          {steps.map((step, index) => (
            <li key={index}>
              <span className="permission-step-index" aria-hidden="true">{index + 1}</span>
              <span>{step}</span>
            </li>
          ))}
        </ol>
        <p className="permission-note">{alternativeNote}</p>
        {openedSettings && !openError && (
          <p className="permission-opened-hint" role="status">
            {tr("System Settings opened. After granting permission, click Test again.")}
          </p>
        )}
        {openError && <p className="error-line" role="alert">{openError}</p>}
      </div>}
      <footer className="cookie-permission-footer">
        <button type="button" className="text-button cookie-permission-alt" disabled={testing} onClick={onUseCookiesFile}>
          <FileText size={14} aria-hidden="true" />
          {tr("Use cookies.txt")}
        </button>
        <div className="cookie-permission-actions">
          {!isMac || isKeychain ? (
            <>
              <button type="button" className="secondary" disabled={testing} onClick={onClose}>
                {tr("Close")}
              </button>
              <button type="button" className="primary" disabled={testing} onClick={onRetry}>
                {testing
                  ? <LoaderCircle size={14} className="spin" aria-hidden="true" />
                  : <RotateCw size={14} aria-hidden="true" />}
                {testing ? tr("Reading…") : tr("Test again")}
              </button>
            </>
          ) : (
            <>
              <button type="button" className="secondary" disabled={testing} onClick={onRetry}>
                {testing
                  ? <LoaderCircle size={14} className="spin" aria-hidden="true" />
                  : <RotateCw size={14} aria-hidden="true" />}
                {testing ? tr("Reading…") : tr("Test again")}
              </button>
              <button type="button" className="primary" disabled={openingSettings || testing}
                onClick={() => void handleOpenSettings()}>
                {openingSettings
                  ? <LoaderCircle size={14} className="spin" aria-hidden="true" />
                  : <ExternalLink size={14} aria-hidden="true" />}
                {openingSettings ? tr("Opening…") : tr("Open System Settings")}
              </button>
            </>
          )}
        </div>
      </footer>
    </dialog>
  )
}
