import { localizedDetail, translateDetail, tr } from "./language.ts"
import { useEffect, useRef, useState, type ReactNode } from "react"
import { ChevronDown, CircleAlert, ExternalLink, FolderOpen, LoaderCircle, RefreshCw } from "lucide-react"
import { checkFfmpeg, locateFfmpeg, openExternal, testAsrConnection, type FfmpegStatus } from "./api"
import { ConnectionRevision } from "./connectionState"
import { isMacPlatform, isWindowsPlatform } from "./readerProtocol"
import { SettingsHelp } from "./SettingsHelp"
import { SettingsSecretField } from "./SettingsSecretField"
import { SettingsValidationError, validateAsrConfiguration } from "./settingsState"
import type { AsrOptions } from "./asrSettings"

type ConnectionResult = { revision: number; ok: boolean; message: string }

export function AsrSettingsPanel({ value, onChange, token, onToken, apiToken, savedToken, disabled, onTestingChange, onClearToken, footer }: {
  value: AsrOptions; onChange: (value: AsrOptions) => void
  token: string; onToken: (token: string) => void; apiToken: string; savedToken: string
  disabled: boolean; onTestingChange?: (busy: boolean) => void; onClearToken?: () => void
  footer?: ReactNode
}) {
  const ffmpegDownloadGuide = isMacPlatform()
    ? tr("Download a macOS executable from the official FFmpeg site, extract it to a permanent folder, and select the program. Select the FFmpeg binary.")
    : isWindowsPlatform()
      ? tr("Download a Windows executable (ffmpeg.exe) from the official FFmpeg site. Extract it to a permanent folder, then select ffmpeg.exe.")
      : tr("Download an executable for this computer from the official FFmpeg site. Extract it to a permanent folder, then select the FFmpeg binary.")
  const [testing, setTesting] = useState(false)
  const [result, setResult] = useState<ConnectionResult>()
  const revision = useRef(new ConnectionRevision())
  const dependencyRevision = useRef(new ConnectionRevision())
  const mounted = useRef(true)
  const testRunning = useRef(false)
  const currentValue = useRef(value)
  currentValue.current = value
  const currentDisabled = useRef(disabled)
  currentDisabled.current = disabled
  const editingEpoch = useRef({ disabled, value: 0 })
  if (editingEpoch.current.disabled !== disabled) {
    editingEpoch.current = { disabled, value: editingEpoch.current.value + 1 }
  }
  const testingChanged = useRef(onTestingChange)
  testingChanged.current = onTestingChange

  // A response racing an external draft update must never mark new values connected.
  const configuration = JSON.stringify(value)
  const testedValues = useRef({ configuration, token, apiToken })
  if (testedValues.current.configuration !== configuration || testedValues.current.token !== token
      || testedValues.current.apiToken !== apiToken) {
    testedValues.current = { configuration, token, apiToken }
    revision.current.invalidate()
  }
  const activeResult = result && revision.current.accepts(result.revision) ? result : undefined
  const effectiveToken = value.reuseToken ? apiToken : token

  const [inspection, setInspection] = useState(0)
  const [ffmpeg, setFfmpeg] = useState<{ configuredPath: string; status: FfmpegStatus }>()
  const [ffmpegOpen, setFfmpegOpen] = useState(false)
  const [checking, setChecking] = useState(false)
  const [locating, setLocating] = useState(false)
  const [dependencyError, setDependencyError] = useState<{ configuredPath: string; message: string }>()
  const [maxMinutesInput, setMaxMinutesInput] = useState(() =>
    Number.isFinite(value.maxMinutes) ? String(value.maxMinutes) : "",
  )
  useEffect(() => {
    if (!Number.isFinite(value.maxMinutes)) return
    const nextText = String(value.maxMinutes)
    setMaxMinutesInput(current => {
      const parsed = current.trim() === "" ? Number.NaN : Number(current.trim())
      return parsed === value.maxMinutes ? current : nextText
    })
  }, [value.maxMinutes])
  const environment = ffmpeg?.configuredPath === value.ffmpegPath ? ffmpeg.status : undefined
  const environmentError = dependencyError?.configuredPath === value.ffmpegPath ? dependencyError.message : ""
  const environmentReady = !checking && environment?.state === "ready"

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      revision.current.invalidate()
      dependencyRevision.current.invalidate()
      testingChanged.current?.(false)
    }
  }, [])

  useEffect(() => {
    dependencyRevision.current.invalidate()
    if (!value.enabled) {
      setChecking(false)
      return
    }
    const current = dependencyRevision.current.snapshot()
    const configuredPath = value.ffmpegPath
    setChecking(true)
    setFfmpeg(undefined)
    setDependencyError(undefined)
    checkFfmpeg(configuredPath).then(status => {
      if (!mounted.current || !dependencyRevision.current.accepts(current)) return
      setFfmpeg({ configuredPath, status })
      if (status.state !== "ready") setFfmpegOpen(true)
    }, error => {
      if (!mounted.current || !dependencyRevision.current.accepts(current)) return
      setDependencyError({ configuredPath, message: String(error) })
      setFfmpegOpen(true)
    }).finally(() => {
      if (mounted.current && dependencyRevision.current.accepts(current)) setChecking(false)
    })
    return () => { dependencyRevision.current.invalidate() }
  }, [value.enabled, value.ffmpegPath, inspection])

  function update(next: AsrOptions) {
    revision.current.invalidate()
    onChange(next)
  }

  function updateToken(next: string) {
    revision.current.invalidate()
    onToken(next)
  }

  async function locate() {
    if (disabled || locating || checking) return
    const current = dependencyRevision.current.snapshot()
    const editableRevision = editingEpoch.current.value
    const draftAtSelection = currentValue.current
    setLocating(true)
    setDependencyError(undefined)
    try {
      const selected = await locateFfmpeg()
      if (selected?.path && mounted.current && !currentDisabled.current
          && currentValue.current.enabled && dependencyRevision.current.accepts(current)
          && editingEpoch.current.value === editableRevision && currentValue.current === draftAtSelection) {
        update({ ...currentValue.current, ffmpegPath: selected.path })
      }
    } catch (error) {
      if (mounted.current && dependencyRevision.current.accepts(current)) {
        setDependencyError({ configuredPath: currentValue.current.ffmpegPath, message: String(error) })
        setFfmpegOpen(true)
      }
    } finally {
      if (mounted.current) setLocating(false)
    }
  }

  async function test() {
    if (disabled || testRunning.current || !value.enabled || !effectiveToken.trim()) return
    const current = revision.current.snapshot()
    testRunning.current = true
    setTesting(true)
    setResult(undefined)
    testingChanged.current?.(true)
    try {
      const options = validateAsrConfiguration(value, effectiveToken)
      const response = await testAsrConnection(options, effectiveToken.trim())
      if (mounted.current && revision.current.accepts(current)) setResult({ ...response, revision: current })
    } catch (error) {
      if (mounted.current && revision.current.accepts(current)) {
        setResult({ ok: false, message: String(error), revision: current })
        if (error instanceof SettingsValidationError) {
          requestAnimationFrame(() => {
            if (!mounted.current || !revision.current.accepts(current)) return
            const fieldId = error.field === "asr-token" && value.reuseToken ? "api-token" : error.field
            const field = document.getElementById(fieldId) || document.getElementById(`${fieldId}-change`)
              || document.getElementById("asr-credential-source")
            if (!field) return
            let disclosure = field.closest("details")
            while (disclosure) {
              disclosure.open = true
              disclosure = disclosure.parentElement?.closest("details") ?? null
            }
            field.focus()
            field.scrollIntoView({ block: "nearest" })
          })
        }
      }
    } finally {
      testRunning.current = false
      if (mounted.current) {
        setTesting(false)
        testingChanged.current?.(false)
      }
    }
  }

  return <section className="settings-card asr-settings" aria-labelledby="asr-heading">
    <div className="settings-card-header">
      <h2 id="asr-heading">{tr("Transcribe when subtitles are unavailable")}</h2>
      <input id="asr-enabled" className="settings-toggle" type="checkbox" role="switch" aria-labelledby="asr-heading"
        aria-controls={value.enabled ? "asr-settings-body" : undefined} checked={value.enabled} disabled={disabled || testing}
        onChange={event => update({ ...value, enabled: event.target.checked })} />
    </div>
    {!value.enabled && <div className="settings-card-body">
      <p className="settings-card-summary">{tr("Off by default. Only used when a video has no public subtitles (or Bilibili requires sign-in), and incurs Alibaba Cloud Model Studio speech charges.")}</p>
    </div>}
    {value.enabled && <div id="asr-settings-body" className="settings-card-body asr-settings-body">
      <div className="settings-field settings-field-static">
        <span className="settings-label">{tr("Speech service")}</span>
        <div className="settings-field-control">{tr("Alibaba Cloud Model Studio · paraformer-v2")}</div>
      </div>
      <div className="settings-field">
        <label className="settings-label" htmlFor="asr-credential-source">{tr("API key")}</label>
        <div className="settings-field-control">
          <span className="settings-select">
            <select id="asr-credential-source" value={value.reuseToken ? "reuse" : "own"} disabled={disabled}
              aria-describedby={value.reuseToken && !apiToken.trim() ? "asr-key-hint" : undefined}
              onChange={event => update({ ...value, reuseToken: event.target.value === "reuse" })}>
              <option value="own">{tr("Use a separate Model Studio key")}</option>
              <option value="reuse">{tr("Reuse the custom API key")}</option>
            </select>
            <ChevronDown size={15} aria-hidden="true" />
          </span>
          {value.reuseToken && !apiToken.trim() && <p id="asr-key-hint" className="settings-field-hint">
            {tr("Enter a key under Custom API or use a separate Model Studio key.")}
          </p>}
        </div>
      </div>
      {!value.reuseToken && <SettingsSecretField id="asr-token" label={tr("Model Studio key")} value={token}
        savedValue={savedToken} onChange={updateToken} disabled={disabled} clearDisabled={testing}
        onClear={onClearToken ? () => { revision.current.invalidate(); onClearToken() } : undefined} />}

      <details className="settings-disclosure environment-details" open={ffmpegOpen}
        onToggle={event => setFfmpegOpen(event.currentTarget.open)}>
        <summary className="environment-summary">
          <span>FFmpeg</span>
          <span className={`environment-status${environmentReady ? " ready" : ""}`} role="status" aria-live="polite">
            {checking || locating ? <LoaderCircle size={14} className="spin" aria-hidden="true" />
              : environmentReady ? <span className="settings-green-dot" aria-hidden="true" />
              : <CircleAlert size={14} aria-hidden="true" />}
            {locating ? tr("Selecting and checking…") : checking ? tr("Checking…") : environmentReady ? tr("Ready{0}", environment.version ? ` · ${environment.version}` : "")
              : environment?.state === "missing" ? tr("Not found") : tr("Check required")}
          </span>
        </summary>
        <div className="settings-details-body">
          {environment?.path && <p className="environment-path" title={environment.path}>{environment.path}</p>}
          {environment && environment.state !== "ready" && <p className="environment-help">
            {localizedDetail(environment.message, tr("Could not check FFmpeg. Select a working executable."))}</p>}
          <div className="environment-actions">
            <button id="ffmpeg-path" type="button" className="secondary" disabled={disabled || checking || locating} onClick={() => void locate()}>
              <FolderOpen size={15} aria-hidden="true" /> {tr("Choose FFmpeg…")}
            </button>
            <button type="button" className="text-button" disabled={disabled || checking || locating}
              onClick={() => setInspection(current => current + 1)}>
              <RefreshCw size={14} aria-hidden="true" /> {tr("Check again")}
            </button>
            {value.ffmpegPath && <button type="button" className="text-button" disabled={disabled || checking || locating}
              onClick={() => update({ ...value, ffmpegPath: "" })}>{tr("Find automatically")}</button>}
          </div>
          <details className="environment-guide">
            <summary>{tr("Need FFmpeg?")}</summary>
            <p>{ffmpegDownloadGuide}</p>
            <button type="button" className="text-button" disabled={disabled}
              onClick={() => void openExternal("https://ffmpeg.org/download.html").catch(error => {
                if (mounted.current) setDependencyError({ configuredPath: currentValue.current.ffmpegPath, message: String(error) })
              })}>
              {tr("Open official downloads")} <ExternalLink size={13} aria-hidden="true" />
            </button>
            <p>{tr("FFmpeg splits audio locally. The version check is free and runs on this device. The selected path is saved with your settings.")}</p>
          </details>
          {environmentError && <p className="settings-test-error" role="alert">{environmentError}</p>}
        </div>
      </details>

      <details className="settings-disclosure asr-advanced">
        <summary>{tr("Advanced settings")}</summary>
        <div className="settings-details-body">
          <div className="settings-field">
            <label className="settings-label" htmlFor="asr-url">{tr("API URL")}</label>
            <div className="settings-field-control">
              <input id="asr-url" type="url" aria-label={tr("Native Model Studio API URL")} value={value.baseUrl} disabled={disabled}
                autoComplete="off" spellCheck={false} onChange={event => update({ ...value, baseUrl: event.target.value })} />
            </div>
          </div>
          <div className="settings-field">
            <label className="settings-label" htmlFor="asr-chunk-minutes">{tr("Audio chunks")}</label>
            <div className="settings-field-control">
              <span className="settings-select">
                <select id="asr-chunk-minutes" value={value.chunkMinutes} disabled={disabled}
                  onChange={event => update({ ...value, chunkMinutes: Number(event.target.value) })}>
                  <option value={5}>{tr("Every 5 minutes (recommended)")}</option><option value={10}>{tr("Every 10 minutes")}</option>
                  <option value={15}>{tr("Every 15 minutes")}</option><option value={0}>{tr("Transcribe in one pass")}</option>
                </select>
                <ChevronDown size={15} aria-hidden="true" />
              </span>
            </div>
          </div>
          <div className="settings-field">
            <label className="settings-label" htmlFor="asr-max-minutes">{tr("Duration limit")}</label>
            <div className="settings-field-control">
              <input id="asr-max-minutes" type="number" min={1} max={720} step={1} aria-label={tr("Transcription limit in minutes")}
                value={maxMinutesInput} disabled={disabled}
                onChange={event => {
                  const raw = event.target.value
                  setMaxMinutesInput(raw)
                  const trimmed = raw.trim()
                  update({ ...value, maxMinutes: trimmed === "" ? Number.NaN : Number(trimmed) })
                }} />
            </div>
          </div>
        </div>
      </details>

      <div className="settings-card-footer">
        <div className="settings-notice">
          <span>{tr("Audio is uploaded to Model Studio. Transcription and connection tests may incur charges.")}</span>
          <SettingsHelp label={tr("About transcription")}>
            <p>{tr("Uses public audio when no public subtitles are found or Bilibili requires sign-in for subtitles. Network errors and audio access restrictions stop processing.")}</p>
            <p>{tr("Model Studio's temporary upload endpoint is for personal testing. Files are cleaned up after 48 hours.")}</p>
            <p>{tr("The test uses an official four-second sample. To reuse the key entered on this page, make sure it has Model Studio speech permissions.")}</p>
            <p>{tr("Submitted cloud tests keep running after you leave Settings. Avoid repeated submissions.")}</p>
          </SettingsHelp>
        </div>
        <div className="settings-connect-row">
          <button type="button" className={activeResult?.ok ? "secondary connection-ok" : "secondary"}
            disabled={disabled || testing || !effectiveToken.trim()}
            title={activeResult?.ok ? tr("Test transcription again (may incur a small charge)") : tr("Test transcription with a four-second sample (may incur a small charge)")}
            onClick={() => void test()}>
            {testing ? <LoaderCircle size={15} className="spin" aria-hidden="true" />
              : activeResult?.ok ? <span className="settings-green-dot" aria-hidden="true" /> : null}
            {testing ? tr("Testing…") : activeResult?.ok ? tr("Connected") : tr("Test transcription")}
          </button>
          <span className="sr-only" role="status">{activeResult?.ok ? tr("Speech service connected") : ""}</span>
        </div>
      </div>
      {activeResult && !activeResult.ok && <p className="settings-test-error" role="alert">{translateDetail(activeResult.message)}</p>}
    </div>}
    {footer}
  </section>
}
