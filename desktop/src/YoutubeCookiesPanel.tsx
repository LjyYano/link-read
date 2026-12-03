import { translateDetail, tr } from "./language.ts"
import { useEffect, useRef, useState, type ReactNode } from "react"
import { ChevronDown, ExternalLink, FolderOpen, LoaderCircle, ShieldAlert, X } from "lucide-react"
import { openPrivacySettings, pickCookiesFile, testYoutubeCookies, type YoutubeCookieTestResult } from "./api"
import { ConnectionRevision } from "./connectionState"
import { isMacPlatform } from "./readerProtocol"
import { SettingsHelp } from "./SettingsHelp"
import { YoutubeCookiePermissionDialog } from "./YoutubeCookiePermissionDialog"
import { youtubeBrowsers, type YoutubeBrowser, type YoutubeCookieMode, type YoutubeCookieOptions } from "./youtubeCookies"
import { resolveYoutubeCookiePermissionKind } from "./youtubeGuidance"

export function YoutubeCookiesPanel({ value, onChange, disabled, footer }: {
  value: YoutubeCookieOptions
  onChange: (value: YoutubeCookieOptions) => void
  disabled: boolean
  footer?: ReactNode
}) {
  const isMac = isMacPlatform()
  const browserAvailable = isMac || value.browser !== "safari"
  const [picking, setPicking] = useState(false)
  const [pickError, setPickError] = useState("")
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<YoutubeCookieTestResult>()
  const [permissionDialogOpen, setPermissionDialogOpen] = useState(false)
  const [openingSettings, setOpeningSettings] = useState(false)
  const [settingsOpenError, setSettingsOpenError] = useState("")
  const revision = useRef(new ConnectionRevision())
  const identityRef = useRef("")
  const testIdentity = useRef("")
  const mounted = useRef(true)
  const currentValue = useRef(value)
  currentValue.current = value
  const currentDisabled = useRef(disabled)
  currentDisabled.current = disabled
  const pickRevision = useRef(0)
  const identity = JSON.stringify([value.mode, value.browser, value.filePath.trim()])

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      pickRevision.current++
      revision.current.invalidate()
    }
  }, [])

  useEffect(() => {
    setPermissionDialogOpen(false)
    setSettingsOpenError("")
  }, [identity])

  if (identityRef.current !== identity) {
    identityRef.current = identity
    revision.current.invalidate()
  }
  const currentResult = testIdentity.current === identity ? testResult : undefined
  const permissionKind = currentResult && !currentResult.ok
    ? resolveYoutubeCookiePermissionKind(currentResult.code)
    : null
  const browserHelp = tr("Make sure you are signed in to YouTube in this browser, or import a cookies.txt file.")
  const useBrowserHelp = !isMac && value.mode === "browser"
    && (permissionKind || currentResult?.code === "youtube_cookies_not_found")
  const browserLabel = youtubeBrowsers.find(item => item.id === value.browser)?.label ?? tr("the selected browser")
  const canTest = !disabled && !testing && (
    (value.mode === "browser" && browserAvailable) || (value.mode === "file" && Boolean(value.filePath.trim()))
  )

  async function chooseFile(nextBase?: YoutubeCookieOptions) {
    if (disabled || picking) return
    const snapshot = nextBase ?? currentValue.current
    const rev = ++pickRevision.current
    setPicking(true)
    setPickError("")
    try {
      const selected = await pickCookiesFile()
      if (selected && mounted.current && !currentDisabled.current
        && pickRevision.current === rev
        && (nextBase !== undefined || currentValue.current === snapshot)) {
        onChange({ ...snapshot, mode: "file", filePath: selected })
      }
    } catch (error) {
      if (mounted.current && pickRevision.current === rev) setPickError(String(error))
    } finally {
      if (mounted.current) setPicking(false)
    }
  }

  function handleUseCookiesFile() {
    setPermissionDialogOpen(false)
    setSettingsOpenError("")
    const nextValue: YoutubeCookieOptions = { ...currentValue.current, mode: "file" }
    onChange(nextValue)
    void chooseFile(nextValue)
  }

  async function handleOpenPrivacySettings() {
    if (openingSettings) return
    setOpeningSettings(true)
    setSettingsOpenError("")
    try {
      await openPrivacySettings("full_disk_access")
    } catch (error) {
      if (mounted.current) setSettingsOpenError(error instanceof Error ? error.message : String(error))
    } finally {
      if (mounted.current) setOpeningSettings(false)
    }
  }

  async function runTest() {
    if (!canTest) return
    setTesting(true)
    setSettingsOpenError("")
    const token = revision.current.snapshot()
    testIdentity.current = identity
    try {
      const result = await testYoutubeCookies({
        ...value,
        filePath: value.filePath.trim(),
      })
      if (mounted.current && revision.current.accepts(token)) {
        setTestResult(result)
        const nextPermissionKind = !result.ok ? resolveYoutubeCookiePermissionKind(result.code) : null
        setPermissionDialogOpen(Boolean(nextPermissionKind))
      }
    } catch (error) {
      if (mounted.current && revision.current.accepts(token)) {
        setTestResult({ ok: false, message: error instanceof Error ? error.message : String(error) })
        setPermissionDialogOpen(false)
      }
    } finally {
      if (mounted.current) setTesting(false)
    }
  }

  return <section className="settings-card" aria-labelledby="youtube-cookies-heading">
    <header className="settings-card-header">
      <div className="settings-card-title">
        <h2 id="youtube-cookies-heading">{tr("YouTube cookies")}</h2>
        <SettingsHelp label={tr("About YouTube cookies")}>
          <p>{tr("Browser sessions are never read by default. Enable YouTube cookies here only if YouTube asks for sign-in or bot verification.")}</p>
          <p>{tr("LinkRead never stores, uploads, or logs cookie values. It reads your selected browser or file only when fetching YouTube subtitles.")}</p>
        </SettingsHelp>
      </div>
    </header>
    <div className="settings-card-body">
      <div className="settings-field">
        <span className="settings-label" id="youtube-cookie-mode-label">{tr("Method")}</span>
        <div className="settings-field-control">
          <div className="settings-segmented" role="radiogroup" aria-labelledby="youtube-cookie-mode-label" id="youtube-cookie-mode" tabIndex={-1}>
            {([
              { id: "none", label: tr("Off") },
              { id: "browser", label: tr("Local browser") },
              { id: "file", label: "cookies.txt" },
            ] as ReadonlyArray<{ id: YoutubeCookieMode; label: string }>).map(option => {
              const selected = value.mode === option.id
              return (
                <label key={option.id} className={[selected ? "is-selected" : "", disabled ? "is-disabled" : ""].filter(Boolean).join(" ")}>
                  <input type="radio" name="youtube-cookie-mode" value={option.id} checked={selected} disabled={disabled}
                    onChange={() => {
                      setPickError("")
                      onChange({ ...value, mode: option.id })
                    }} />
                  <span>{option.label}</span>
                </label>
              )
            })}
          </div>
        </div>
      </div>

      {value.mode === "browser" && <>
        <div className="settings-field">
          <label className="settings-label" htmlFor="youtube-cookie-browser">{tr("Browser")}</label>
          <div className="settings-field-control">
            <span className="settings-select">
              <select id="youtube-cookie-browser" value={browserAvailable ? value.browser : ""} disabled={disabled}
                onChange={event => onChange({ ...value, browser: event.target.value as YoutubeBrowser })}>
                {!browserAvailable && <option value="" disabled>{tr("Choose a browser")}</option>}
                {youtubeBrowsers.filter(item => isMac || item.id !== "safari").map(item => (
                  <option key={item.id} value={item.id}>{item.label}</option>
                ))}
              </select>
              <ChevronDown size={15} aria-hidden="true" />
            </span>
            <p className="settings-field-hint">
              {!isMac ? browserHelp : value.browser === "safari"
                ? tr("macOS blocks Safari cookies by default. Grant Full Disk Access to LinkRead (or the terminal running dev.sh) in System Settings, or use Chrome / cookies.txt instead.")
                : tr("Make sure you are signed in to YouTube in this browser. macOS may prompt for Keychain or disk permission on first use.")}
            </p>
          </div>
        </div>
      </>}

      {value.mode === "file" && <>
        <div className="settings-field">
          <label className="settings-label" htmlFor="youtube-cookie-file">{tr("Cookies file")}</label>
          <div className="settings-field-control">
            <div className="settings-path-row">
              <input id="youtube-cookie-file" type="text" value={value.filePath} disabled={disabled}
                placeholder={tr("Choose a Netscape-format cookies.txt file")} autoComplete="off" spellCheck={false}
                onChange={event => {
                  setPickError("")
                  onChange({ ...value, filePath: event.target.value })
                }} />
              <button type="button" className="secondary" disabled={disabled || picking} onClick={() => void chooseFile()}>
                <FolderOpen size={15} aria-hidden="true" /> {tr("Browse…")}
              </button>
              {value.filePath && <button type="button" className="icon-button" disabled={disabled || picking}
                aria-label={tr("Clear")} title={tr("Clear")}
                onClick={() => onChange({ ...value, filePath: "" })}>
                <X size={15} aria-hidden="true" />
              </button>}
            </div>
            <p className="settings-field-hint">
              {tr("Only the local file path is saved; file contents are never copied or uploaded.")}
            </p>
          </div>
        </div>
      </>}
      {pickError && <p className="settings-test-error" role="alert">{pickError}</p>}
      {value.mode !== "none" && <>
        <div className="settings-card-footer settings-connect-row">
          <button className={currentResult?.ok ? "secondary connection-ok" : "secondary"} type="button"
            disabled={!canTest} onClick={() => void runTest()}
            title={tr("Checks locally whether YouTube cookies can be read without uploading or logging cookie values")}>
            {testing ? <LoaderCircle size={15} className="spin" aria-hidden="true" />
              : currentResult?.ok ? <span className="settings-green-dot" aria-hidden="true" /> : null}
            {testing ? tr("Reading…") : currentResult?.ok ? tr("YouTube cookies read (local check only)") : tr("Test reading cookies")}
          </button>
        </div>
        {currentResult && !currentResult.ok && (
          <div className="settings-test-error-block" role="alert">
            <p className="settings-test-error">{useBrowserHelp ? browserHelp : translateDetail(currentResult.message)}</p>
            {permissionKind && (
              <div className="settings-test-error-actions">
                {isMac && permissionKind !== "keychain" && (
                  <button type="button" className="secondary" disabled={openingSettings || testing}
                    onClick={() => void handleOpenPrivacySettings()}>
                    {openingSettings
                      ? <LoaderCircle size={13} className="spin" aria-hidden="true" />
                      : <ExternalLink size={13} aria-hidden="true" />}
                    {openingSettings ? tr("Opening…") : tr("Open System Settings")}
                  </button>
                )}
                <button type="button" className="text-button" disabled={testing}
                  onClick={() => setPermissionDialogOpen(true)}>
                  <ShieldAlert size={13} aria-hidden="true" />
                  {tr("Permission guide…")}
                </button>
              </div>
            )}
            {settingsOpenError && <p className="settings-test-error">{settingsOpenError}</p>}
          </div>
        )}
      </>}
    </div>
    {footer}
    {permissionDialogOpen && permissionKind && (
      <YoutubeCookiePermissionDialog
        kind={permissionKind}
        browserLabel={browserLabel}
        isDev={Boolean(currentResult?.isDev)}
        testing={testing}
        onRetry={() => void runTest()}
        onUseCookiesFile={handleUseCookiesFile}
        onClose={() => setPermissionDialogOpen(false)}
      />
    )}
  </section>
}
