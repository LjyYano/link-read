import { locale, localizedDetail, tr } from "./language.ts"
import { useEffect, useRef, useState } from "react"
import { BookOpen, ChevronDown, CircleAlert, CircleCheck, Download, ExternalLink, FileUp, Info, KeyRound, LoaderCircle, LockKeyhole, RefreshCw } from "lucide-react"
import type { DownloadedSubtitles, SubtitleExportFormat } from "./api"
import { menuNavigation } from "./menu"
import type { SourceReadiness } from "./useSourceReadiness"
import type { SubtitleDownloadState } from "./useSubtitleDownload"
import { resolveYoutubeSubtitlePrompt } from "./youtubeGuidance"
import "./source-readiness.css"

export function SourceReadinessPanel({
  state, onImport, onOpenSource, onSettings, onYoutubeSettings, asrEnabled = false,
  isYoutube = false, youtubeCookiesConfigured = false, subtitleDownload, onPreviewDownloaded, onExportDownloaded,
}: {
  state: SourceReadiness
  onImport: () => void
  onOpenSource: () => void
  onSettings?: () => void
  onYoutubeSettings?: () => void
  asrEnabled?: boolean
  isYoutube?: boolean
  youtubeCookiesConfigured?: boolean
  subtitleDownload?: SubtitleDownloadState
  onPreviewDownloaded?: (downloaded: DownloadedSubtitles) => void
  onExportDownloaded?: (previewId: string, format: SubtitleExportFormat) => Promise<void>
}) {
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState("")
  const [exportMenuOpen, setExportMenuOpen] = useState(false)
  const exportMenuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!exportMenuOpen) return
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !exportMenuRef.current?.contains(event.target)) {
        setExportMenuOpen(false)
      }
    }
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault()
        event.stopPropagation()
        setExportMenuOpen(false)
      }
    }
    document.addEventListener("pointerdown", outside)
    document.addEventListener("keydown", onEscape, true)
    return () => {
      document.removeEventListener("pointerdown", outside)
      document.removeEventListener("keydown", onEscape, true)
    }
  }, [exportMenuOpen])

  if (!state.eligible) return null
  const result = state.result
  const checking = state.phase === "checking"
  const downloading = Boolean(subtitleDownload?.downloading)
  const downloaded = subtitleDownload?.downloaded
  const downloadError = !downloaded ? subtitleDownload?.error : undefined
  const downloadFailure = !downloaded ? subtitleDownload?.failure : undefined
  const busy = checking || downloading
  const status = downloaded ? "captions" : result?.status ?? "idle"
  const subtitleLogin = !downloaded && result?.code === "subtitle_login_required"
  const youtubePrompt = !downloaded ? resolveYoutubeSubtitlePrompt({
    source: state.source,
    isYoutube,
    cookiesConfigured: youtubeCookiesConfigured,
    asrEnabled,
    code: downloadFailure?.code ?? result?.code,
    status: downloadFailure ? undefined : result?.status,
    message: downloadFailure?.message ?? result?.message,
  }) : undefined
  const needsYoutubeAuth = youtubePrompt?.kind === "configure_cookies" || youtubePrompt?.kind === "fix_cookies"
  const canSuggestAsr = !needsYoutubeAuth && !asrEnabled && (
    youtubePrompt?.kind === "offer_asr" || (!isYoutube && status === "needs_asr")
  )
  const Icon = busy ? LoaderCircle : downloadError ? CircleAlert : status === "blocked" ? LockKeyhole : status === "captions" ? CircleCheck : Info
  const title = downloading ? tr("Downloading subtitles…")
    : checking ? tr("Checking public subtitles…")
    : downloaded ? tr("Subtitles downloaded ({0} segments)", downloaded.segmentCount)
    : needsYoutubeAuth ? tr(youtubeCookiesConfigured ? "YouTube cookie verification failed" : "Configure YouTube cookies first")
    : downloadError ? tr("Could not download subtitles")
    : status === "captions" ? tr("Public subtitles available")
    : subtitleLogin ? tr(asrEnabled ? "Will use speech recognition" : "Sign-in required for subtitles")
    : status === "needs_asr" ? tr("No public subtitles found")
    : status === "blocked" ? tr("Unsupported audio source")
    : status === "unknown" ? tr("Source availability is unknown") : tr("Source availability unchecked")
  const description = !busy && !downloaded
    ? (needsYoutubeAuth && !youtubeCookiesConfigured
      ? tr("YouTube prioritizes downloading subtitles first. Configure YouTube cookies in Settings before falling back to speech recognition.")
      : downloadError ? localizedDetail(downloadError, title)
      : result ? localizedDetail(result.message, title) : undefined)
    : undefined

  async function handleExport(format: SubtitleExportFormat) {
    if (!downloaded || !onExportDownloaded || exporting) return
    setExporting(true)
    setExportError("")
    try {
      await onExportDownloaded(downloaded.previewId, format)
    } catch (error) {
      setExportError(String(error))
    } finally {
      setExporting(false)
    }
  }

  return <section className="source-readiness" data-state={busy ? "checking" : downloadError ? "unknown" : status} aria-label={tr("Source check")}>
    <div className="source-readiness-copy" role="status" aria-live="polite">
      <div className="source-readiness-title"><Icon size={15} aria-hidden="true" className={busy ? "spin" : undefined} />
        <span>{title}</span></div>
      {!busy && downloaded && <p>{tr("Preview the transcript or export SRT/VTT now. Clicking Generate article will reuse these subtitles directly.")}</p>}
      {!busy && !downloaded && description && <p>{description}</p>}
      {exportError && <p role="alert">{exportError}</p>}
    </div>
    <div className="source-readiness-actions">
      {!downloaded && result && !busy && <time dateTime={new Date(result.checkedAt).toISOString()}>
        {result.origin === "generation" ? tr("Last attempt ") : tr("Checked at ")}
        {new Date(result.checkedAt).toLocaleTimeString(locale(), { hour: "2-digit", minute: "2-digit" })}
      </time>}
      {downloaded && !busy && <>
        {onPreviewDownloaded && <button className="text-button" type="button" onClick={() => onPreviewDownloaded(downloaded)}>
          <BookOpen size={14} aria-hidden="true" />{tr("Preview transcript")}
        </button>}
        {onExportDownloaded && (
          <div className="source-export-popover" ref={exportMenuRef} onKeyDown={menuNavigation}
            onBlur={event => {
              if (event.relatedTarget && !exportMenuRef.current?.contains(event.relatedTarget)) setExportMenuOpen(false)
            }}>
            <button className="text-button" type="button" disabled={exporting}
              aria-haspopup="menu" aria-expanded={exportMenuOpen}
              onClick={() => setExportMenuOpen(open => !open)}>
              <Download size={14} aria-hidden="true" />{tr("Export subtitles")}<ChevronDown size={13} aria-hidden="true" />
            </button>
            {exportMenuOpen && (
              <div className="source-export-menu" role="menu" aria-label={tr("Export subtitles")}>
                <button type="button" role="menuitem" disabled={exporting} onClick={() => {
                  setExportMenuOpen(false)
                  void handleExport("srt")
                }}><Download size={13} aria-hidden="true" />{tr("Export SRT")}</button>
                <button type="button" role="menuitem" disabled={exporting} onClick={() => {
                  setExportMenuOpen(false)
                  void handleExport("vtt")
                }}><Download size={13} aria-hidden="true" />{tr("Export VTT")}</button>
              </div>
            )}
          </div>
        )}
        {subtitleDownload && <button className="text-button" type="button" onClick={subtitleDownload.download}
          title={tr("Download subtitles again without using AI or downloading media")}>
          <RefreshCw size={13} aria-hidden="true" />{tr("Re-download")}
        </button>}
      </>}
      {!downloaded && <>
        {needsYoutubeAuth && onYoutubeSettings && !busy && <button className="text-button" type="button" onClick={onYoutubeSettings}>
          <KeyRound size={14} aria-hidden="true" />{tr("Configure YouTube cookies")}
        </button>}
        {(status === "blocked" || (subtitleLogin && !asrEnabled)) && !busy && <>
          <button className="text-button" type="button" onClick={onImport}><FileUp size={14} aria-hidden="true" />{tr("Import subtitles")}</button>
          <button className="text-button" type="button" onClick={onOpenSource}><ExternalLink size={14} aria-hidden="true" />{tr("View source")}</button>
        </>}
        {canSuggestAsr && onSettings && !busy &&
          <button className="text-button" type="button" onClick={onSettings}>{tr("Set up transcription")}</button>}
        {(status === "unknown" || Boolean(downloadError)) && !busy && <button className="text-button" type="button" onClick={onOpenSource}>{tr("View source")}</button>}
        {subtitleDownload && status !== "blocked" && <button className="text-button" type="button" onClick={subtitleDownload.download} disabled={busy}
          title={tr("Download and verify subtitles only, without AI, transcription, or media downloads")}>
          <Download size={13} aria-hidden="true" />{downloading ? tr("Downloading") : tr("Download subtitles")}
        </button>}
        <button className="text-button" type="button" onClick={state.check} disabled={busy}
          title={tr("Check public subtitles and source access without AI, transcription, or audio downloads")}>
          {result && <RefreshCw size={13} aria-hidden="true" />}{checking ? tr("Checking") : result ? tr("Check again") : tr("Check source")}
        </button>
      </>}
    </div>
  </section>
}
