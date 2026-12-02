import { useEffect, useRef, useState } from "react"
import {
  BookOpen, Captions, Check, CircleAlert, CirclePause, CirclePlay, CircleStop,
  LoaderCircle, Podcast, Trash2, X,
} from "lucide-react"
import bilibiliIcon from "./assets/bilibili.png"
import { openVideo, type Article, type GenerationFailure } from "./api"
import { ConfirmDialog } from "./ConfirmDialog"
import { localCoverSource, thumbnailSource } from "./coverSource"
import { coverText } from "./coverText"
import { sourcePresentation, updatedDatePresentation } from "./homePresentation"
import { localizedDetail, tr } from "./language.ts"
import { previewKey } from "./previewState"
import type { SettingsTarget } from "./Settings"
import { activeLanes, elapsedLabel, laneLabelFor, progressCaption, progressDetail, requestCaption, stageRows, type TaskActivity } from "./taskProgress"
import { useLinkPreview } from "./useLinkPreview"
import { isYoutubeCookieErrorCode } from "./youtubeGuidance"

export type ArticleIdentity = {
  title?: string
  platform?: Article["platform"]
  author?: string | null
  durationMs?: number | null
  thumbnailUrl?: string | null
  localCover?: string | null
  sourceUrl?: string | null
}

export type Job = (
  | { status: "queued"; message: string }
  | { status: "running" | "cancelling"; step: number; message: string; percent: number; count?: [number, number] }
  | { status: "error" | "cancelled" | "interrupted"; message: string }
) & ArticleIdentity & { activity?: TaskActivity; previewId?: string; failure?: GenerationFailure } | { status: "done"; article: Article }

export type TaskJob = { id: string; job: Job }

const platformLabel = { youtube: "YouTube", bilibili: "Bilibili", apple_podcasts: "Apple Podcasts", local: "Local subtitles" } as const
const coverGlyphs = { youtube: CirclePlay, bilibili: CirclePlay, apple_podcasts: Podcast, local: Captions }
const stages = ["Extract subtitles", "Analyze with AI", "Edit and organize", "Generate article"]

export function PlatformIcon({ platform }: { platform?: Article["platform"] }) {
  if (platform === "youtube") {
    return (
      <svg width="18" height="13" viewBox="0 0 18 13" className="shelf-youtube-icon" aria-hidden="true">
        <rect width="18" height="13" rx="4" fill="currentColor" />
        <path d="m7.1 3.7 5 2.8-5 2.8Z" fill="#fff" />
      </svg>
    )
  }
  if (platform === "bilibili") return <img src={bilibiliIcon} width={16} height={16} alt="" />
  if (platform === "apple_podcasts") return <Podcast size={16} strokeWidth={1.7} className="shelf-podcast-icon" aria-hidden="true" />
  return <Captions size={16} strokeWidth={1.7} className="shelf-local-icon" aria-hidden="true" />
}

export function Cover({ platform, thumbnailUrl, localCover, title, sourceUrl, withBackdrop, editorial, localOnly }: ArticleIdentity & {
  withBackdrop?: boolean
  editorial?: boolean
  localOnly?: boolean
}) {
  const text = coverText(title)
  const coverPlatform = platform === "local" && sourceUrl && previewKey(sourceUrl)?.startsWith("apple_podcasts:")
    ? "apple_podcasts" : platform
  const Glyph = (coverPlatform && coverGlyphs[coverPlatform]) || BookOpen
  const cover = useRef<HTMLSpanElement>(null)
  const [visible, setVisible] = useState(false)
  const [loaded, setLoaded] = useState<string>()
  const [broken, setBroken] = useState<string[]>([])
  const local = localCoverSource(localCover)
  const provided = localOnly ? undefined : thumbnailSource(thumbnailUrl)
  // Old archives may predate local cover and thumbnail persistence. Resolve metadata
  // only for visible Bilibili/podcast cards, without altering transcript/note JSON or re-running AI.
  const preview = useLinkPreview(
    !localOnly && visible && (platform === "bilibili" || platform === "apple_podcasts") && !local && !provided ? sourceUrl || "" : "",
    false,
  )
  const remote = provided || (preview.status === "ready" ? thumbnailSource(preview.metadata.thumbnailUrl) : undefined)
  const resolved = (local && !broken.includes(local)) ? local : (remote && !broken.includes(remote) ? remote : undefined)
  const showCover = visible && Boolean(resolved)
  const markBroken = (src: string) => setBroken(current => current.includes(src) ? current : [...current, src])

  useEffect(() => {
    const target = cover.current
    if (!target) return
    if (typeof IntersectionObserver === "undefined") { setVisible(true); return }
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return
      setVisible(true)
      observer.disconnect()
    })
    observer.observe(target)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!showCover || !resolved || loaded === resolved) return
    const timeout = window.setTimeout(() => markBroken(resolved), 12000)
    return () => window.clearTimeout(timeout)
  }, [showCover, loaded, resolved])

  return (
    <span ref={cover} className="shelf-cover" data-platform={coverPlatform}
      data-cover-tone={text.tone} data-cover-loaded={Boolean(showCover && loaded === resolved)} aria-hidden="true">
      <span className="cover-typography">
        {editorial && <Glyph className="cover-mark" size={16} strokeWidth={1.65} />}
        <span className="cover-title" data-compact={text.compact}>{text.label}</span>
      </span>
      {!editorial && <Glyph className="cover-glyph" strokeWidth={1.65} />}
      {withBackdrop && coverPlatform === "apple_podcasts" && showCover && resolved && loaded === resolved &&
        <img className="cover-backdrop" alt="" src={resolved} referrerPolicy="no-referrer" />}
      {showCover && resolved && <img alt="" src={resolved} referrerPolicy="no-referrer"
        hidden={loaded !== resolved} onLoad={() => setLoaded(resolved)}
        onError={() => markBroken(resolved)} />}
    </span>
  )
}

export function SourceDetails({ platform, author, durationMs, compact }: ArticleIdentity & { compact?: boolean }) {
  const source = sourcePresentation({ platform, author, durationMs }, compact)
  if (!source.name && !source.duration) return null
  return (
    <span className="shelf-source">
      {platform && <span className="shelf-platform" role="img" title={source.platformLabel}
        aria-label={source.platformLabel} aria-hidden={source.name === source.platformLabel || undefined}>
        <PlatformIcon platform={platform} />
      </span>}
      {source.name && <span className="shelf-source-name" title={source.name}>{source.name}</span>}
      {source.name && source.duration && <span aria-hidden="true">·</span>}
      {source.duration && <span className="shelf-source-duration">{source.duration}</span>}
    </span>
  )
}

export function ArticleUpdatedAt({ value }: { value: number }) {
  const date = updatedDatePresentation(value)
  return date && <time className="shelf-date" dateTime={date.dateTime} title={date.title} aria-label={date.title}>
    {date.label}
  </time>
}

export function JobRow({ job, queuePosition, onCancel, onRetry, onRemove, onSettings, taskId, youtubeCookiesConfigured = false, asrEnabled = false }: {
  job: Job
  queuePosition?: number
  onCancel: () => void
  onRetry: () => void
  onRemove: () => Promise<void> | void
  onSettings: (target?: SettingsTarget) => void
  taskId?: string
  youtubeCookiesConfigured?: boolean
  asrEnabled?: boolean
}) {
  const active = job.status === "running" || job.status === "cancelling"
  const [now, setNow] = useState(Date.now)
  const [actionError, setActionError] = useState("")
  const [removing, setRemoving] = useState(false)
  const [confirmRemoveOpen, setConfirmRemoveOpen] = useState(false)
  const details = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    if (!active) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [active])
  if (job.status === "done") return null
  const queued = job.status === "queued"
  const unsupportedAudio = job.status === "error"
    && (job.failure?.code === "protected_media" || job.failure?.code === "unsupported_audio_stream")
  const subtitleLoginRequired = job.status === "error" && job.failure?.code === "subtitle_login_required"
  const isYoutube = job.platform === "youtube"
  const youtubeCookieIssue = job.status === "error" && isYoutubeCookieErrorCode(job.failure?.code)
  const youtubeNeedsCookies = job.status === "error" && isYoutube && !youtubeCookiesConfigured && (
    youtubeCookieIssue
    || job.failure?.code === "subtitles_unavailable"
    || job.failure?.code === "youtube_subtitles_unconfirmed"
    || job.failure?.code === "youtube_subtitle_invalid"
  )
  const offerAsr = job.status === "error" && job.failure?.code === "subtitles_unavailable"
    && (!isYoutube || youtubeCookiesConfigured) && !asrEnabled
  const activity = job.activity
  const outstanding = activeLanes(activity)
  const elapsed = activity ? elapsedLabel(Math.max(0, now - activity.startedAt)) : "00:00"
  const quietSeconds = activity ? Math.max(0, Math.floor((now - activity.lastEventAt) / 1000)) : 0
  const caption = queued ? tr("Queued{0}", queuePosition ? tr(" · {0} ahead", queuePosition) : "")
    : job.status === "cancelling" ? tr("Cancelling…")
    : active ? progressCaption(activity, tr(stages[job.step] ?? "Processing…"))
    : job.status === "interrupted" ? tr("Ready to resume")
    : job.status === "cancelled" ? tr("Cancelled") : subtitleLoginRequired ? tr("Sign-in required for subtitles")
    : unsupportedAudio ? tr("Unsupported audio source") : tr("Generation failed")
  const waitingLabel = job.status === "cancelling" ? tr("Waiting for task to exit")
    : outstanding.some(item => item.label === tr("Extract subtitles")) ? tr("Waiting for subtitle service")
    : outstanding.some(item => item.label === tr("Render reading page")) ? tr("Waiting for files to save")
    : tr("Waiting for model response")
  const title = job.title || (job.platform === "apple_podcasts" ? tr("Podcast episode")
    : job.platform === "local" ? tr("Subtitle file") : job.platform ? tr("{0} video", tr(platformLabel[job.platform])) : tr("Untitled article"))
  const lastMessage = localizedDetail(progressDetail(activity, job.message), caption)
  const jobMessage = localizedDetail(job.message, caption)
  const firstErrorLine = jobMessage.split("\n")[0] ?? ""
  const hasExtraErrorDetail = job.status === "error" && jobMessage.trim() !== firstErrorLine.trim()
  const showEventStageTags = Boolean(activity && Object.keys(activity.lanes).length > 1)
  const percent = active ? Math.min(99, Math.max(0, job.percent)) : 0
  const requestStatus = requestCaption(activity, now)
  const recoveryAction = unsupportedAudio ? "source"
    : youtubeCookieIssue || youtubeNeedsCookies ? "youtube"
    : offerAsr ? "asr"
    : job.status === "error" ? job.failure?.action ?? "retry" : "retry"
  const recoveryLabel = job.status === "interrupted" ? tr("Continue")
    : recoveryAction === "youtube" ? tr("Configure YouTube cookies")
    : recoveryAction === "asr" ? tr("Set up transcription")
    : recoveryAction === "settings" ? tr("Check model settings")
    : recoveryAction === "setup" ? tr("Check environment")
    : recoveryAction === "source" && job.sourceUrl ? tr("View source")
    : recoveryAction === "details" || recoveryAction === "source" ? tr("View details")
    : job.previewId ? tr("Retry unfinished work") : tr("Retry")
  function recover() {
    if (recoveryAction === "youtube") { onSettings("youtube"); return }
    if (recoveryAction === "asr" || (recoveryAction === "setup" && job.status === "error" && job.failure?.stage === "asr")) {
      onSettings("asr"); return
    }
    if (recoveryAction === "settings" || recoveryAction === "setup") { onSettings("ai"); return }
    if (recoveryAction === "source" && job.status !== "done" && job.sourceUrl) {
      void openVideo(job.sourceUrl).catch(error => setActionError(String(error))); return
    }
    if (recoveryAction === "details" || recoveryAction === "source") {
      if (details.current) { details.current.open = true; details.current.querySelector("summary")?.focus() }
      return
    }
    onRetry()
  }
  async function confirmRemove() {
    setRemoving(true)
    setActionError("")
    try {
      await onRemove()
      setConfirmRemoveOpen(false)
    } finally {
      setRemoving(false)
    }
  }
  return (
    <li className={`task-card${active ? " task-card-active" : ""}${job.status === "error" ? " task-card-error" : ""}`} data-platform={job.platform} data-task-id={taskId}>
      <div className="task-card-heading">
        <Cover {...job} />
        <div className="task-card-info">
          <h3 title={title}>{title}</h3>
          <SourceDetails {...job} />
        </div>
        {(active || queued) && <div className="task-card-actions">
          <button className="icon-button" type="button" aria-label={queued ? tr("Cancel queued task") : tr("Cancel generation")}
            title={queued ? tr("Cancel queued task") : tr("Cancel generation")} disabled={job.status === "cancelling"} onClick={onCancel}>
            <X size={17} />
          </button>
        </div>}
      </div>
      <div className="task-card-progress">
        <div className="task-status-line">
          <span className="task-status" role="status">
            {active && <LoaderCircle size={14} className="spin" aria-hidden="true" />}
            {job.status === "error" && <CircleAlert size={14} aria-hidden="true" />}
            {job.status === "interrupted" && <CirclePause size={14} aria-hidden="true" />}
            {caption}
          </span>
          {active && <span className="task-elapsed" title={tr("Elapsed time")}>{tr("Elapsed")} {elapsed}</span>}
        </div>
        {active && <>
          <div className="task-meter" data-running={job.status === "running"}>
            <progress className="shelf-progress" value={percent} max={100}
              aria-label={tr("Progress by stage")} />
            <span className="task-meter-motion" style={{ width: `${percent}%` }} aria-hidden="true"><span className="task-meter-sweep" /></span>
          </div>
          <p className="task-detail-line">
            {requestStatus ?? (quietSeconds >= 20 ? tr("{0} · No new result for {1}s", waitingLabel, quietSeconds) : lastMessage)}
          </p>
        </>}
        {queued && <p className="task-detail-line">{tr("Starts when the previous task finishes. You can keep adding links.")}</p>}
        {job.status === "interrupted" && <p className="task-detail-line">{jobMessage}</p>}
        {job.status === "error" && <p className="task-error-summary">{firstErrorLine}</p>}
        {actionError && <p className="task-error-summary" role="alert">{actionError}</p>}
        {(activity || hasExtraErrorDetail) && <details className="task-details" ref={details}>
          <summary>{job.status === "error" ? tr("View error details") : tr("View processing details")}</summary>
          {hasExtraErrorDetail && <pre className="task-error-detail">{jobMessage}</pre>}
          {activity && <>
            <ol className="task-stage-list">
              {stageRows(activity, job.status, job.failure?.stage).map(lane => <li key={lane.key} data-state={lane.state} data-lane={lane.key}>
                <span>
                  {lane.state === "complete" ? <Check size={13} aria-hidden="true" />
                    : lane.state === "running" ? <LoaderCircle size={13} className="spin" aria-hidden="true" />
                    : lane.state === "failed" ? <CircleAlert size={13} aria-hidden="true" />
                    : lane.state === "stopping" ? <CirclePause size={13} aria-hidden="true" />
                    : <CircleStop size={13} aria-hidden="true" />}
                  {lane.label}
                </span>
                <span>{lane.statusLabel}</span>
              </li>)}
            </ol>
            {activity.history.length > 0 && <ol className="task-event-list" aria-label={tr("Recent tasks")}>
              {activity.history.map((line, index) => {
                const stageTag = showEventStageTags ? laneLabelFor(line.stage) : undefined
                return <li key={`${line.at}-${index}`}>
                  <time>{elapsedLabel(line.at - activity.startedAt)}</time>
                  {stageTag && <span className="task-event-stage">{stageTag}</span>}
                  <span>{localizedDetail(line.message, tr("Processing…"))}</span>
                </li>
              })}
            </ol>}
          </>}
        </details>}
      </div>
      {!active && !queued && <div className="task-card-actions task-card-recovery">
        <button className="secondary" type="button" disabled={removing} onClick={recover}>{recoveryLabel}</button>
        {recoveryAction !== "retry" && !unsupportedAudio && <button className="text-button" type="button" disabled={removing} onClick={onRetry}>{tr("Retry")}</button>}
        <button className="icon-button" type="button" disabled={removing} title={tr("Remove task record")} aria-label={tr("Remove task record")}
          onClick={() => { if (!removing) setConfirmRemoveOpen(true) }}>
          <Trash2 size={16} />
        </button>
      </div>}
      {confirmRemoveOpen && (
        <ConfirmDialog
          title={tr("Remove task record")}
          message={tr("Remove task record “{0}”?\nOnly this task record is removed. Saved subtitles and reusable stage caches are kept.", title)}
          confirmLabel={tr("Remove task record")}
          danger
          onConfirm={confirmRemove}
          onCancel={() => setConfirmRemoveOpen(false)}
        />
      )}
    </li>
  )
}
