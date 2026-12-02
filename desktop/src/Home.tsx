import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react"
import {
  ArrowRight, ArrowUpRight, BookOpen, Captions, Check, CircleAlert, CircleHelp,
  CirclePause, FileUp, Link2, LoaderCircle, Podcast, RotateCw, Sparkles, X,
} from "lucide-react"
import type { Article } from "./api"
import {
  ArticleActions, ArticleCard, Bookshelf, LibraryState, type ArticleListProps,
} from "./BookshelfSection"
import type { ContinueReading } from "./continueReading"
import { selectRecentArticles } from "./homePresentation"
import { Cover, JobRow, PlatformIcon, SourceDetails, type Job, type TaskJob } from "./JobCard"
import { tr } from "./language.ts"
import { previewKey } from "./previewState"
import type { SettingsTarget } from "./Settings"
import type { ComposerPaste } from "./subtitlePaste"
import type { LinkPreview } from "./useLinkPreview"
import "./home.css"

export { Bookshelf, JobRow, type Job, type TaskJob }

type HomeProps = ArticleListProps & {
  linkPreview: LinkPreview
  source: string
  setSource: (source: string) => void
  localPath: string | null
  onPick: () => void
  onPaste: (paste: ComposerPaste) => void
  nativePaste: boolean
  pasting: boolean
  onClear: () => void
  onStart: () => void
  busy: boolean
  dragging: boolean
  jobs: TaskJob[]
  reviewedTaskIds?: readonly string[]
  onDismissTaskFailure?: (id: string) => void
  onCancel: (id: string) => void
  onRetry: (id: string) => void
  onRemove: (id: string) => Promise<void> | void
  journalLoading?: boolean
  journalError?: string
  onRetryJournal?: () => void
  toolWarning?: string
  preferencesReady?: boolean
  inputError?: string
  onSettings: (target?: SettingsTarget) => void
  onLibrary: () => void
  onTasks: () => void
  taskSummary: { queued: number; attention: number; unread: number }
  resume?: ContinueReading
  sourceReadiness?: ReactNode
  sourceBlocked?: boolean
  sourceNeedsAsr?: boolean
  sourceNeedsYoutubeCookies?: boolean
  youtubeCookiesConfigured?: boolean
  asrEnabled?: boolean
  existingArticle?: Article
  existingTask?: boolean
  onViewExistingTask?: () => void
  focusComposerNonce?: number
}

function fileName(path: string) {
  return path.split("/").at(-1) || path
}

export function Home({
  source, setSource, localPath, onPick, onClear, onStart, busy, dragging, jobs,
  reviewedTaskIds = [], onDismissTaskFailure,
  onCancel, onRetry, onRemove, linkPreview,
  onPaste, nativePaste, pasting,
  toolWarning, preferencesReady = true, inputError, onSettings, onLibrary, library, error,
  onRead, onRefresh, onDelete, onRegenerate, onStateChange,
  journalLoading, journalError, onRetryJournal,
  onTasks, taskSummary, resume, sourceReadiness, sourceBlocked, sourceNeedsAsr, sourceNeedsYoutubeCookies,
  youtubeCookiesConfigured = false, asrEnabled = false,
  existingArticle, existingTask, onViewExistingTask, onEdit, onExportMarkdown, focusComposerNonce = 0,
}: HomeProps) {
  // Keep newly completed articles visible while the library refreshes.
  const finished = jobs.flatMap(task => task.job.status === "done" ? [task.job.article] : []).reverse()
  const recent = selectRecentArticles(finished, library?.articles, resume?.article.id)
  const activeJobs = jobs.filter(task => task.job.status === "running" || task.job.status === "cancelling").slice(0, 1)
  const reviewedSet = new Set(reviewedTaskIds)
  const latestUnreviewedError = !activeJobs.length
    ? [...jobs].reverse().find(task => task.job.status === "error" && !reviewedSet.has(task.id))
    : undefined
  const currentJobs = activeJobs.length ? activeJobs : (latestUnreviewedError ? [latestUnreviewedError] : [])
  const selectedFile = localPath && fileName(localPath)
  const [hint, setHint] = useState<"import" | "help" | "pinned-help">()
  const helpOpen = hint === "help" || hint === "pinned-help"
  const importRef = useRef<HTMLDivElement>(null)
  const helpRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const sourceKey = previewKey(source)
  const podcastPreview = sourceKey?.startsWith("apple_podcasts:")
  const existing = Boolean(existingArticle || existingTask)
  const submitDisabled = pasting || (!existing && (journalLoading || sourceBlocked)) || (!localPath && !source.trim())
  const configureAI = !existing && !sourceNeedsAsr && !sourceNeedsYoutubeCookies && !submitDisabled && Boolean(toolWarning && (sourceKey || localPath))
  const showAiIcon = !existing && !sourceBlocked && !sourceNeedsYoutubeCookies && !sourceNeedsAsr && !configureAI
  const totalArticles = (library?.articles.length ?? 0) + finished.filter(item => !library?.articles.some(existingItem => existingItem.id === item.id)).length
  const showSetupBanner = preferencesReady && !existing && Boolean(toolWarning) && !inputError && !source.trim() && !localPath
  const showEmptyGuide = Boolean(library && !error && totalArticles === 0 && !resume && !currentJobs.length)

  function showImportHint() {
    setHint(current => current === "pinned-help" ? current : "import")
  }

  function hideImportHint() {
    setHint(current => current === "import" ? undefined : current)
  }

  useEffect(() => {
    if (!focusComposerNonce) return
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [focusComposerNonce])

  useEffect(() => {
    if (!hint) return
    const outside = (event: PointerEvent) => {
      const owner = hint === "import" ? importRef.current : helpRef.current
      if (event.target instanceof Node && !owner?.contains(event.target)) setHint(undefined)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.repeat
        || document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return
      event.preventDefault()
      event.stopPropagation()
      setHint(undefined)
    }
    document.addEventListener("pointerdown", outside)
    document.addEventListener("keydown", escape, true)
    return () => {
      document.removeEventListener("pointerdown", outside)
      document.removeEventListener("keydown", escape, true)
    }
  }, [hint])

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!submitDisabled) onStart()
  }

  return (
    <div className="home-page">
      <form className="home-form" aria-busy={pasting} onSubmit={submit}>
        <div className={`home-dropzone${dragging ? " home-dropzone-active" : ""}`}>
          <div className="home-input-field">
            <span className="home-input-mark" aria-hidden="true">
              {dragging ? <FileUp size={20} /> : selectedFile ? <Captions size={20} /> : <Link2 size={20} />}
            </span>
            <div className="home-input-content">
              <input ref={inputRef} aria-label={selectedFile ? tr("Selected subtitle file") : tr("Video or podcast link")} type="text" inputMode={selectedFile ? "text" : "url"}
                readOnly={Boolean(selectedFile)} autoComplete="off" spellCheck={false} value={selectedFile || source}
                title={selectedFile || undefined} placeholder={tr("Paste a video or podcast link")}
                onChange={event => setSource(event.target.value)}
                onPaste={event => {
                  event.preventDefault()
                  const { selectionStart, selectionEnd } = event.currentTarget
                  onPaste({ clipboard: event.clipboardData, start: selectionStart ?? source.length, end: selectionEnd ?? source.length })
                }}
                onKeyDown={event => {
                  if (!nativePaste || !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "v"
                      || event.altKey || event.shiftKey || event.nativeEvent.isComposing) return
                  event.preventDefault()
                  if (event.repeat) return
                  const { selectionStart, selectionEnd } = event.currentTarget
                  onPaste({ clipboard: null, start: selectionStart ?? source.length, end: selectionEnd ?? source.length })
                }} />
              {dragging && <span className="home-drop-hint" role="status">{tr("Drop to import subtitle file")}</span>}
            </div>
            {(selectedFile || source) && <button className="icon-button home-inline-button" type="button"
              title={selectedFile ? tr("Remove subtitle file") : tr("Clear link")} aria-label={selectedFile ? tr("Remove subtitle file") : tr("Clear link")}
              onClick={() => { onClear(); inputRef.current?.focus() }}><X size={16} /></button>}
          </div>
          <div className="home-input-actions">
            <div ref={importRef} className="home-import" onMouseEnter={showImportHint}
              onMouseLeave={event => { if (!event.currentTarget.querySelector(":focus-visible")) hideImportHint() }}
              onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) hideImportHint() }}>
              <button className="icon-button home-inline-button" type="button" aria-label={tr("Import subtitles")} onFocus={showImportHint}
                onClick={() => { setHint(undefined); onPick() }}><FileUp size={18} aria-hidden="true" /></button>
              {hint === "import" && <span className="home-import-tooltip" aria-hidden="true">{tr("Import subtitles")}</span>}
            </div>
            <div ref={helpRef} className="home-help"
              onMouseEnter={() => setHint(current => current === "pinned-help" ? current : "help")}
              onMouseLeave={event => {
                if (!event.currentTarget.querySelector(":focus-visible")) {
                  setHint(current => current === "help" ? undefined : current)
                }
              }}
              onBlur={event => {
                if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) {
                  setHint(current => current === "import" ? current : undefined)
                }
              }}>
              <button className="icon-button home-inline-button" type="button" aria-label={tr("Supported sources")}
                aria-expanded={helpOpen} aria-controls={helpOpen ? "home-help-content" : undefined}
                onClick={event => {
                  event.currentTarget.focus({ preventScroll: true })
                  setHint(current => current === "pinned-help" ? undefined : "pinned-help")
                }}>
                <CircleHelp size={19} aria-hidden="true" />
              </button>
              {helpOpen && <div id="home-help-content" className="home-help-popover" role="note">
                {tr("Supports YouTube, Bilibili videos, and individual Apple Podcasts episodes.")}
                <span>{tr("Paste, choose, or drop SRT, VTT, or JSON subtitles. Speech recognition is available in Settings.")}</span>
              </div>}
            </div>
            <button className="primary home-primary" type="submit" disabled={submitDisabled}
              onClick={event => event.currentTarget.focus({ preventScroll: true })}>
              {showAiIcon && <Sparkles size={15} strokeWidth={2} className="home-primary-icon" aria-hidden="true" />}
              {existingArticle ? tr("Open article") : existingTask ? tr("View task") : sourceBlocked ? tr("Unsupported source") : sourceNeedsYoutubeCookies ? tr("Configure YouTube cookies") : sourceNeedsAsr ? tr("Set up transcription") : configureAI ? tr("Set up AI") : busy ? tr("Add to queue") : tr("Generate article")}
            </button>
          </div>
        </div>
        {existingArticle && <div className="source-preview existing-source-preview" aria-label={tr("Existing article")}>
          <Cover {...existingArticle} />
          <div className="source-preview-info"><strong>{existingArticle.title}</strong><SourceDetails {...existingArticle} />
            <span className="existing-source-status"><Check size={13} />{tr("In library")}{existingTask ? tr(" · Updating") : ""}</span></div>
          {existingTask && <button className="text-button" type="button" onClick={event => {
            event.currentTarget.focus({ preventScroll: true }); (onViewExistingTask ?? onTasks)()
          }}>{tr("View task")}</button>}
          <ArticleActions article={existingArticle} onDelete={onDelete} onRegenerate={onRegenerate} onEdit={onEdit} onExportMarkdown={onExportMarkdown} />
        </div>}
        {!existingArticle && !selectedFile && (linkPreview.status !== "idle" || (!existing && Boolean(sourceReadiness))) && (
          <div className="source-card" aria-label={tr("Source preview and status")}>
            {linkPreview.status === "loading" && <div className="source-preview preview-loading" role="status" aria-label={tr("Identifying link")}>
              <span className="preview-cover preview-pending-cover" data-platform={podcastPreview ? "apple_podcasts" : undefined} aria-hidden="true">
                {podcastPreview ? <Podcast size={28} strokeWidth={1.5} /> : <Link2 size={25} strokeWidth={1.6} />}
              </span>
              <div className="source-preview-info preview-loading-info">
                <strong>{podcastPreview ? tr("Apple Podcasts episode") : tr("Identifying source")}</strong>
                <span className="preview-status"><LoaderCircle className="spin" size={13} aria-hidden="true" />
                  {linkPreview.slow ? tr("Still waiting for title and cover") : tr("Loading title and cover…")}
                </span>
              </div>
            </div>}
            {linkPreview.status === "ready" && <div className="source-preview" aria-label={tr("Source preview")}>
              <Cover {...linkPreview.metadata} />
              <div className="source-preview-info">
                <strong>{linkPreview.metadata.title}</strong>
                <SourceDetails {...linkPreview.metadata} />
              </div>
            </div>}
            {linkPreview.status === "error" && <div className="preview-unavailable" role="status">
              <span>{linkPreview.timedOut ? tr("Source preview timed out") : tr("Title and cover unavailable")}</span>
              <button className="text-button" type="button" onClick={linkPreview.retry}><RotateCw size={12} aria-hidden="true" />{tr("Retry preview")}</button>
            </div>}
            {!existing && sourceReadiness}
          </div>
        )}
        {inputError && <p className="home-tool-warning" role="alert"><CircleAlert size={15} /><span>{inputError}</span></p>}
        {!showEmptyGuide && showSetupBanner && <div className="home-setup-banner" role="status">
          <CircleAlert size={15} aria-hidden="true" />
          <span>{toolWarning} · {tr("Configure an AI provider to start generating articles")}</span>
          <button className="secondary" type="button" onClick={() => onSettings("ai")}>{tr("Open Settings")} <ArrowUpRight size={13} /></button>
        </div>}
        {!showSetupBanner && preferencesReady && !existing && toolWarning && !inputError && <div className="home-tool-warning" role="status">
          <CircleAlert size={15} /><span>{toolWarning}</span>
          {!configureAI && <button className="text-button" type="button" onClick={() => onSettings("ai")}>{tr("Check settings")} <ArrowUpRight size={13} /></button>}
        </div>}
      </form>
      {journalLoading && <p className="task-journal-notice" role="status"><LoaderCircle size={14} className="spin" />{tr("Restoring tasks…")}</p>}
      {journalError && <div className="task-journal-notice task-journal-error" role="alert">
        <CircleAlert size={15} /><span>{journalError}</span>
        {onRetryJournal && <button type="button" className="text-button" onClick={onRetryJournal}>{tr("Retry saving or loading")}</button>}
      </div>}
      {currentJobs.length > 0 && <section className="home-tasks" aria-label={tr("Generation tasks")}>
        {latestUnreviewedError && !activeJobs.length && onDismissTaskFailure && (
          <div className="home-inline-failure-bar" role="status">
            <span>{tr("Previous generation did not finish")}</span>
            <button type="button" className="text-button" onClick={() => onDismissTaskFailure(latestUnreviewedError.id)}>
              {tr("Collapse")}
            </button>
          </div>
        )}
        <ul className="task-list">
          {currentJobs.map(task => <JobRow key={task.id} taskId={task.id} job={task.job}
            onCancel={() => onCancel(task.id)} onRetry={() => onRetry(task.id)} onRemove={() => onRemove(task.id)}
            onSettings={onSettings}
            youtubeCookiesConfigured={youtubeCookiesConfigured} asrEnabled={asrEnabled} />)}
        </ul>
      </section>}
      {(taskSummary.queued > 0 || taskSummary.attention > 0) && <div className="home-task-summary" data-unread={taskSummary.unread > 0} role="status">
        {taskSummary.unread > 0 ? <CircleAlert size={15} aria-hidden="true" /> : <CirclePause size={15} aria-hidden="true" />}
        <span>{[
          taskSummary.queued > 0 ? tr("{0} queued", taskSummary.queued) : "",
          taskSummary.unread > 0 ? tr("{0} need review", taskSummary.unread)
            : taskSummary.attention > 0 ? tr("{0} saved tasks", taskSummary.attention) : "",
        ].filter(Boolean).join(" · ")}</span>
        <button type="button" className="text-button" onClick={event => {
          event.currentTarget.focus({ preventScroll: true }); onTasks()
        }}>{tr("View task")}<ArrowRight size={13} aria-hidden="true" /></button>
      </div>}
      {resume && <section className="continue-reading" aria-label={tr("Continue reading")}>
        <button type="button" className="continue-reading-link" onClick={() => onRead(resume.article)}>
          <span className="continue-reading-cover"><Cover {...resume.article} /></span>
          <span className="continue-reading-copy"><small>{tr("Continue reading")}</small>
            <strong title={resume.article.title}>{resume.article.title}</strong>
          </span>
          <span className="continue-reading-action" aria-hidden="true"><ArrowRight size={18} /></span>
        </button>
      </section>}
      {showEmptyGuide ? <section className="home-onboarding" aria-label={tr("Get started")}>
        {showSetupBanner ? <div className="home-onboarding-setup">
          <Sparkles size={16} aria-hidden="true" />
          <div className="home-onboarding-copy">
            <strong>{tr("Connect an AI provider to start")}</strong>
            <span>{toolWarning}</span>
          </div>
          <button className="primary" type="button" onClick={() => onSettings("ai")}>
            {tr("Open Settings")} <ArrowUpRight size={13} aria-hidden="true" />
          </button>
        </div> : <div className="home-onboarding-intro">
          <BookOpen size={18} strokeWidth={1.7} aria-hidden="true" />
          <div className="home-onboarding-copy">
            <h2>{tr("Start your reading library")}</h2>
            <p>{tr("Paste a YouTube, Bilibili, or Apple Podcasts link above, or import a local subtitle file.")}</p>
          </div>
        </div>}
        <ul className="home-onboarding-sources">
          <li><PlatformIcon platform="youtube" /><span>YouTube</span></li>
          <li><PlatformIcon platform="bilibili" /><span>{tr("Bilibili")}</span></li>
          <li><PlatformIcon platform="apple_podcasts" /><span>{tr("Apple Podcasts")}</span></li>
          <li><button type="button" className="home-onboarding-import" onClick={onPick}>
            <PlatformIcon platform="local" /><span>{tr("Import subtitles")}</span>
          </button></li>
        </ul>
        <LibraryState library={library} error={error} onRefresh={onRefresh} />
      </section> : <section aria-labelledby="home-recent-title" className="home-recent">
        <div className="home-section-title">
          <h2 id="home-recent-title">{tr("Recent articles")}</h2>
          <button className="text-button" type="button" onClick={onLibrary}>{tr("View library")} <ArrowRight size={15} /></button>
        </div>
        {recent.length > 0 ? <ul className="recent-grid">
          {recent.map(article => <ArticleCard key={article.id} article={article}
            onRead={onRead} onDelete={onDelete} onRegenerate={onRegenerate} onStateChange={onStateChange} onEdit={onEdit} onExportMarkdown={onExportMarkdown} />)}
        </ul> : library && !error && totalArticles === 0 && !resume && <div className="shelf-state home-empty" role="status">
          <BookOpen size={22} strokeWidth={1.5} /><span>{tr("Paste a link to add your first article")}</span>
        </div>}
        <LibraryState library={library} error={error} onRefresh={onRefresh} />
      </section>}
    </div>
  )
}
