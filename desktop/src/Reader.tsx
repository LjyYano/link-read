import { locale, tr } from "./language.ts"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react"
import { createPortal } from "react-dom"
import { ArrowUpRight, ChevronLeft, CircleAlert, Download, Ellipsis, ExternalLink, FileText, FolderOpen, LoaderCircle, MessageSquareText, Pencil, Printer, RotateCw, Share, Sparkles, Trash2, X } from "lucide-react"
import { exportArticle, exportSubtitles, openArticle, openExternal, openVideo, prepareArticle, preparePreview, refreshShownotes, revealArticle, loadReadingPosition, saveReadingPosition, type Article, type ArticleChatCitation, type ArticleChatContext, type ExportFormat, type SubtitleExportFormat } from "./api"
import { addUserHighlight, deleteUserHighlight, loadUserHighlights, updateUserHighlight, type UserHighlightColor, type UserHighlights } from "./api"
import { ArticleChatPanel, type ArticleChatPanelProps } from "./ArticleChatPanel"
import { buildConceptPrompt, buildSelectionExplainPrompt, clampChatPanelWidth, maxChatPanelWidth } from "./articleChatState"
import { ConfirmDialog } from "./ConfirmDialog"
import { LibrarySplitter } from "./LibrarySplitter"
import { menuNavigation } from "./menu"
import { ReadingActions, type ChangeArticleState } from "./ReadingActions"
import { isAllowedReaderOrigin, readerArticleUrl, shortcutLabel } from "./readerProtocol"
import type { ReadingPreferences } from "./readingPreferences"
import { ReadingPositionBridge } from "./readingPositionBridge"
import { ReaderEscapeBridge, readerShortcutsBlocked } from "./readerEscape"
import type { YoutubeCookieOptions } from "./youtubeCookies"
import "./reader.css"

type Menu = "export" | "more"
type PreparedReader = { status: "loading" } | { status: "ready"; revision: string; readingKey: string; shownotes: boolean }
  | { status: "error"; message: string }
type ShownotesRefresh = { status: "idle" | "loading" | "empty" } | { status: "error"; message: string }
type ReaderChat = Omit<ArticleChatPanelProps, "focusRequest" | "onClose" | "onJumpCitation" | "onJumpCue" | "onOpenExternal"
  | "pickerOpen" | "onPickerOpenChange"> & {
  open: boolean
  width: number
  onOpenChange: (open: boolean) => void
  onResize: (width: number) => void
}

function cueIndex(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function contextText(value: unknown, max: number) {
  return typeof value === "string" ? Array.from(value.trim()).slice(0, max).join("") : ""
}

export type ReaderTheme = "light" | "sepia" | "dark"
export type StandaloneSubtitlePreview = { onGenerate: () => void }
export type ReaderToolbarSlots = {
  leading: HTMLDivElement | null
  center: HTMLDivElement | null
  actions: HTMLDivElement | null
}

export function Reader({ article, onBack, backLabel = tr("Library"), onRegenerate, onDelete, onStateChange, standalonePreview,
  onNavigationStart, onEdit, onExportMarkdown, detailsRevision = 0, onThemeChange, onViewRegeneration, onOpenUpdated,
  youtubeCookies, reading, effectiveTheme, onReadingChange, onOpenReadingSettings, onToggleFocusMode, onExitFocusMode, toolbarSlots, chat,
  openCue, onOpenCueHandled }: {
  article: Article; onBack: () => void; onRegenerate: (article: Article) => Promise<void>; onDelete?: (id: string) => Promise<void>; onStateChange: ChangeArticleState
  standalonePreview?: StandaloneSubtitlePreview
  backLabel?: string
  onThemeChange?: (theme: ReaderTheme) => void
  onViewRegeneration?: () => void
  onOpenUpdated?: () => void
  onNavigationStart?: () => () => boolean
  onEdit?: (article: Article) => void
  onExportMarkdown?: (article: Article) => void
  detailsRevision?: number
  youtubeCookies?: YoutubeCookieOptions
  reading?: ReadingPreferences
  effectiveTheme?: ReaderTheme
  onReadingChange?: (patch: Partial<ReadingPreferences>) => void
  onOpenReadingSettings?: () => void
  onToggleFocusMode?: () => void
  onExitFocusMode?: () => void
  toolbarSlots?: ReaderToolbarSlots
  chat?: ReaderChat
  openCue?: number
  onOpenCueHandled?: () => void
}) {
  const frame = useRef<HTMLIFrameElement>(null)
  const readerBody = useRef<HTMLDivElement>(null)
  const actions = useRef<HTMLDivElement>(null)
  const exportButton = useRef<HTMLButtonElement>(null)
  const moreButton = useRef<HTMLButtonElement>(null)
  const chatButton = useRef<HTMLButtonElement>(null)
  const [menu, setMenu] = useState<Menu>()
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false)
  const [error, setError] = useState("")
  const [exporting, setExporting] = useState(false)
  const [prepared, setPrepared] = useState<PreparedReader>({ status: "loading" })
  const [shownotesRefresh, setShownotesRefresh] = useState<ShownotesRefresh>({ status: "idle" })
  const youtubeCookiesRef = useRef(youtubeCookies)
  youtubeCookiesRef.current = youtubeCookies
  const prepareVersion = useRef(0)
  const preparing = useRef(false)
  const articleReady = useRef(false)
  const positionBridge = useRef<ReadingPositionBridge | undefined>(undefined)
  const escapeBridge = useRef(new ReaderEscapeBridge(message => frame.current?.contentWindow?.postMessage(message, "*")))
  const [positionError, setPositionError] = useState("")
  const [chatFocusRequest, setChatFocusRequest] = useState(0)
  const [chatPickerOpen, setChatPickerOpen] = useState(false)
  const [chatMaximum, setChatMaximum] = useState(maxChatPanelWidth)
  const isPreview = Boolean(article.previewId)
  const highlights = useMemo(() => ({ target: null as Window | null, pending: false, version: 0 }), [article.id, isPreview])
  const chatOpen = Boolean(chat?.open && !isPreview)
  const readingKey = prepared.status === "ready" ? prepared.readingKey : null
  const lastDetailsRevision = useRef(detailsRevision)
  const lastShowCover = useRef(reading?.showCover)
  const focusModeActive = Boolean(onExitFocusMode)
  const dockedChatWidth = chat && clampChatPanelWidth(chat.width, chatMaximum)
  const chatShortcut = shortcutLabel("⌘J", "Ctrl+J")

  useLayoutEffect(() => () => escapeBridge.current.cancel(),
    [article.id, article.previewId, prepared.status === "ready" ? prepared.revision : null, menu, focusModeActive, chatOpen])

  useLayoutEffect(() => () => { highlights.target = null; highlights.version++ }, [highlights])

  function loadFrameHighlights(target: Window) {
    if (isPreview) return
    highlights.target = target
    if (highlights.pending) return
    const version = ++highlights.version
    void loadUserHighlights(article.id).then(result => {
      if (version === highlights.version && result.articleId === article.id && frame.current?.contentWindow === target) {
        target.postMessage({ linkReadCommand: "sync-user-highlights", highlights: result.highlights }, "*")
      }
    }).catch(failure => {
      if (version === highlights.version && frame.current?.contentWindow === target) setError(String(failure))
    })
  }

  function handleHighlightEdit(data: Record<string, unknown>) {
    const add = data.linkReadAddHighlight as { quote?: unknown; startCue?: unknown; endCue?: unknown; openNote?: unknown } | undefined
    const edit = (data.linkReadUpdateHighlight || data.linkReadDeleteHighlight) as
      { highlightId?: unknown; note?: unknown; color?: unknown; requestId?: unknown } | undefined
    if ((!add && !edit) || !highlights.target || isPreview) return

    const send = (fields: Record<string, unknown>) => {
      if (highlights.target === frame.current?.contentWindow) {
        highlights.target?.postMessage({ linkReadCommand: "sync-user-highlights", requestId: edit?.requestId, ...fields }, "*")
      }
    }
    if (highlights.pending) {
      send({ error: tr("A highlight is being saved. Try again.") })
      return
    }
    let operation: Promise<UserHighlights & { highlight?: { id: string } }>
    if (add && typeof add.quote === "string") {
      const start = cueIndex(add.startCue), end = cueIndex(add.endCue)
      operation = addUserHighlight(article.id, add.quote, { startSegmentIndex: start, endSegmentIndex: end })
    } else if (edit && typeof edit.highlightId === "string") {
      if (data.linkReadDeleteHighlight) operation = deleteUserHighlight(article.id, edit.highlightId)
      else {
        const color = ["amber", "blue", "green", "rose"].includes(String(edit.color))
          ? edit.color as UserHighlightColor : undefined
        const note = typeof edit.note === "string" ? edit.note : undefined
        if (color === undefined || note === undefined) {
          send({ error: tr("The highlight note or color is invalid") })
          return
        }
        operation = updateUserHighlight(article.id, edit.highlightId, { note, color })
      }
    } else return
    highlights.pending = true
    highlights.version++
    void operation.then(result => {
      if (result.articleId === article.id) send({ highlights: result.highlights, openNoteId: add?.openNote === true ? result.highlight?.id : undefined })
    }).catch(failure => send({ error: String(failure) })).finally(() => { highlights.pending = false })
  }

  useLayoutEffect(() => {
    const body = readerBody.current
    if (!chatOpen || !body) return
    const update = () => setChatMaximum(clampChatPanelWidth(body.clientWidth - 481))
    update()
    const observer = new ResizeObserver(update)
    observer.observe(body)
    return () => observer.disconnect()
  }, [chatOpen])

  function closeChat() {
    escapeBridge.current.cancel()
    setChatPickerOpen(false)
    chat?.onOpenChange(false)
    chatButton.current?.focus({ preventScroll: true })
  }

  function openChat(focusComposer = false) {
    setMenu(undefined)
    chat?.onOpenChange(true)
    if (focusComposer) setChatFocusRequest(value => value + 1)
  }

  function toggleChat() {
    if (chatOpen) closeChat()
    else openChat(true)
  }

  function askWithContext(context: ArticleChatContext, question?: string) {
    if (!chat) return
    if (question && chat.configuration.ready && !chat.configuration.toolWarning && !chat.session.pending) {
      openChat()
      void chat.onAsk(question, context)
    } else {
      openChat(true)
      chat.onAttach(context, question)
    }
  }

  function jumpToCue(startCue: number, endCue: number) {
    frame.current?.contentWindow?.postMessage({ linkReadCommand: "jump-cue", startCue, endCue }, "*")
    if (window.innerWidth < 680) closeChat()
  }

  function onJumpCitation(citation: ArticleChatCitation) {
    jumpToCue(citation.startSegmentIndex, citation.endSegmentIndex)
  }

  const openExternalLink = useCallback((url: string) => {
    setError("")
    openExternal(url).catch(error => setError(String(error)))
  }, [])

  function closeMenu() {
    setMenu(undefined)
    const trigger = menu === "export" ? exportButton : moreButton
    trigger.current?.focus({ preventScroll: true })
  }

  async function leave(action: () => void) {
    const isCurrent = onNavigationStart?.() ?? (() => true)
    await positionBridge.current?.flush()
    if (isCurrent()) action()
  }

  const prepare = useCallback(async (refreshing = false) => {
    if (preparing.current || (refreshing && (!articleReady.current || article.previewId))) return
    preparing.current = true
    const version = ++prepareVersion.current
    if (refreshing) setShownotesRefresh({ status: "loading" })
    else {
      articleReady.current = false
      setPrepared({ status: "loading" })
      setShownotesRefresh({ status: "idle" })
    }
    try {
      if (refreshing) await positionBridge.current?.flush()
      if (version !== prepareVersion.current) return
      const result = await (article.previewId ? preparePreview(article.previewId)
        : refreshing ? refreshShownotes(article.id, youtubeCookiesRef.current) : prepareArticle(article.id))
      if (version !== prepareVersion.current) return
      if ("status" in result && result.status === "empty") {
        setShownotesRefresh({ status: "empty" })
        return
      }
      articleReady.current = true
      setPrepared({ status: "ready", revision: result.revision, readingKey: result.readingKey, shownotes: refreshing })
      setShownotesRefresh({ status: "idle" })
    } catch (failure) {
      if (version === prepareVersion.current) {
        if (refreshing) setShownotesRefresh({ status: "error", message: String(failure) })
        else setPrepared({ status: "error", message: String(failure) })
      }
    } finally {
      if (version === prepareVersion.current) preparing.current = false
    }
  }, [article.id, article.previewId])

  useEffect(() => {
    void prepare()
    return () => { prepareVersion.current++; preparing.current = false; articleReady.current = false }
  }, [prepare])

  useEffect(() => {
    if (lastDetailsRevision.current === detailsRevision) return
    lastDetailsRevision.current = detailsRevision
    let current = true
    void (async () => {
      await positionBridge.current?.flush()
      if (current) {
        // Supersede a preparation started before the successful metadata edit.
        prepareVersion.current++
        preparing.current = false
        await prepare()
      }
    })()
    return () => { current = false }
  }, [detailsRevision, prepare])

  useEffect(() => {
    if (lastShowCover.current === reading?.showCover) return
    lastShowCover.current = reading?.showCover
    let current = true
    void (async () => {
      await positionBridge.current?.flush()
      if (current) {
        prepareVersion.current++
        preparing.current = false
        await prepare()
      }
    })()
    return () => { current = false }
  }, [reading?.showCover, prepare])

  useEffect(() => {
    if (prepared.status !== "ready" || !reading) return
    frame.current?.contentWindow?.postMessage({ linkReadCommand: "set-reading", reading, effectiveTheme }, "*")
  }, [prepared.status, reading, effectiveTheme])

  useLayoutEffect(() => {
    if (!readingKey) return
    // A Shownotes refresh may change only the hash, without loading a new
    // document. Keep its session; real iframe reloads announce a fresh one.
    const bridge = new ReadingPositionBridge({ key: readingKey, load: loadReadingPosition, save: saveReadingPosition,
      send: data => frame.current?.contentWindow?.postMessage(data, "*"),
      onError: () => setPositionError(tr("Could not save or restore reading position.")),
    })
    positionBridge.current = bridge
    const message = (event: MessageEvent) => {
      if (event.source === frame.current?.contentWindow && isAllowedReaderOrigin(event.origin)
        && event.data && typeof event.data === "object") {
        bridge.receive(event.data)
      }
    }
    window.addEventListener("message", message)
    return () => { window.removeEventListener("message", message); bridge.close(); if (positionBridge.current === bridge) positionBridge.current = undefined }
  }, [readingKey])

  useEffect(() => {
    function finishEscape() {
      if (menu) closeMenu()
      else if (chatOpen) closeChat()
      else if (onExitFocusMode) onExitFocusMode()
      else void leave(onBack)
    }

    function back(event: KeyboardEvent) {
      if (readerShortcutsBlocked() || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (chat && !isPreview && !event.altKey && !event.shiftKey && (event.metaKey || event.ctrlKey)
        && event.key.toLowerCase() === "j") {
        event.preventDefault()
        if (!event.repeat) toggleChat()
        return
      }
      const findShortcut = !event.altKey && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f"
      const inLibrary = event.target instanceof Element && event.target.closest(".bookshelf-page, .library-navigation")
      if (inLibrary && ((event.key === "Escape" && inLibrary.querySelector("[data-action-menu]"))
        || (findShortcut && !event.shiftKey))) return
      if (findShortcut && event.shiftKey && onToggleFocusMode) {
        event.preventDefault()
        if (!event.repeat) onToggleFocusMode()
        return
      }
      if (findShortcut && !event.shiftKey && prepared.status === "ready") {
        event.preventDefault()
        setMenu(undefined)
        frame.current?.contentWindow?.postMessage({ linkReadCommand: "search" }, "*")
        return
      }
      if (!event.altKey && (event.metaKey || event.ctrlKey)
        && event.key === "\\" && prepared.status === "ready") {
        event.preventDefault()
        frame.current?.contentWindow?.postMessage({ linkReadCommand: "toggle-contents" }, "*")
        return
      }
      if (!event.altKey && (event.metaKey || event.ctrlKey)
        && event.key.toLowerCase() === "p" && prepared.status === "ready") {
        event.preventDefault()
        setMenu(undefined)
        frame.current?.contentWindow?.postMessage({ linkReadCommand: "print" }, "*")
        return
      }
      if (!event.altKey && (event.metaKey || event.ctrlKey) && event.key === "[") {
        event.preventDefault()
        setMenu(undefined)
        void leave(onBack)
        return
      }
      if (event.key !== "Escape" || event.repeat) return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (chatOpen && chatPickerOpen) {
        setChatPickerOpen(false)
        return
      }
      if (prepared.status !== "ready" || !frame.current?.contentWindow) {
        finishEscape()
        return
      }
      const isCurrent = onNavigationStart?.() ?? (() => true)
      escapeBridge.current.request(() => {
        // A dialog/menu may have opened while the frame was answering.
        if (isCurrent() && !readerShortcutsBlocked() && (menu || !actions.current?.querySelector("[data-action-menu]"))) finishEscape()
      })
    }
    window.addEventListener("keydown", back, true)
    const onMenuPrint = () => {
      if (prepared.status !== "ready" || readerShortcutsBlocked()) return
      setMenu(undefined)
      frame.current?.contentWindow?.postMessage({ linkReadCommand: "print" }, "*")
    }
    const onMenuContents = () => {
      if (prepared.status !== "ready" || readerShortcutsBlocked()) return
      frame.current?.contentWindow?.postMessage({ linkReadCommand: "toggle-contents" }, "*")
    }
    window.addEventListener("linkread-reader-print", onMenuPrint)
    window.addEventListener("linkread-reader-toggle-contents", onMenuContents)
    return () => {
      window.removeEventListener("keydown", back, true)
      window.removeEventListener("linkread-reader-print", onMenuPrint)
      window.removeEventListener("linkread-reader-toggle-contents", onMenuContents)
    }
  }, [onBack, menu, onNavigationStart, prepared.status, onToggleFocusMode, onExitFocusMode, chat, chatOpen, chatPickerOpen, isPreview])

  useLayoutEffect(() => {
    function handleFrameMessage(event: MessageEvent) {
      if (event.source !== frame.current?.contentWindow || !isAllowedReaderOrigin(event.origin)) return
      escapeBridge.current.receive(event.data)
      const theme = event.data?.linkReadTheme
      if (theme === "light" || theme === "sepia" || theme === "dark") onThemeChange?.(theme)
      if (event.data?.linkReadReadingUpdate && typeof event.data.linkReadReadingUpdate === "object") {
        onReadingChange?.(event.data.linkReadReadingUpdate as Partial<ReadingPreferences>)
      }
      if (event.data?.linkReadOpenSettings === "reading" && onOpenReadingSettings && !readerShortcutsBlocked()) {
        void leave(onOpenReadingSettings)
      }
      if (event.data?.linkReadGoBack === true && !readerShortcutsBlocked()) void leave(onBack)
      if (typeof event.data?.linkReadVideo === "string") {
        setError("")
        openVideo(event.data.linkReadVideo).catch(error => setError(String(error)))
      }
      if (typeof event.data?.linkReadExternal === "string") {
        openExternalLink(event.data.linkReadExternal)
      }
      if (event.data?.linkReadRefreshShownotes === true && !isPreview) void prepare(true)
      if (!readerShortcutsBlocked() && event.data && typeof event.data === "object") handleHighlightEdit(event.data)
      if (chat && !isPreview && !readerShortcutsBlocked()) {
        const concept = event.data?.linkReadAskConcept
        const term = contextText(concept?.term, 160)
        if (term) {
          askWithContext({ kind: "concept", label: term, text: contextText(concept.explanation, 240) || null },
            buildConceptPrompt({ term }, locale()))
        }
        const selection = event.data?.linkReadAskSelection
        const text = contextText(selection?.text, 1000)
        if (text && (selection.mode === "draft" || selection.mode === "explain")) {
          const start = cueIndex(selection.startCue), end = cueIndex(selection.endCue)
          const anchored = start !== null && end !== null && start <= end
          askWithContext({ kind: "selection", label: tr("Selected passage"), text,
            startSegmentIndex: anchored ? start : null, endSegmentIndex: anchored ? end : null,
            timeLabel: anchored ? contextText(selection.timeLabel, 32) : null,
          }, selection.mode === "explain" ? buildSelectionExplainPrompt(locale()) : undefined)
        }
      }
      const key = event.data?.linkReadShortcut
      if (key === "\\") {
        frame.current?.contentWindow?.postMessage({ linkReadCommand: "toggle-contents" }, "*")
      } else if (key === "focus-mode") {
        if (!readerShortcutsBlocked()) onToggleFocusMode?.()
      } else if (key === "j") {
        if (chat && !isPreview && !readerShortcutsBlocked()) toggleChat()
      } else if (key === "[") {
        if (!readerShortcutsBlocked()) void leave(onBack)
      } else if (key === "p") {
        if (prepared.status === "ready" && !readerShortcutsBlocked()) {
          frame.current?.contentWindow?.postMessage({ linkReadCommand: "print" }, "*")
        }
      } else if (key === "Escape" || key === "o" || key === "," || key === "k" || key === "n" || key === "t") {
        const fromMac = event.data?.metaKey !== false
        document.dispatchEvent(new KeyboardEvent("keydown", { key, metaKey: key !== "Escape" && fromMac,
          ctrlKey: key !== "Escape" && !fromMac, shiftKey: key === "t", bubbles: true, cancelable: true }))
      }
    }
    window.addEventListener("message", handleFrameMessage)
    return () => window.removeEventListener("message", handleFrameMessage)
  }, [onBack, prepare, isPreview, onNavigationStart, onThemeChange, onReadingChange, onOpenReadingSettings, onToggleFocusMode, chat, chatOpen, prepared.status, openExternalLink, highlights])

  useEffect(() => {
    if (!menu) return
    actions.current?.querySelector<HTMLButtonElement>("[data-action-menu] button")?.focus()
    function dismiss(event: PointerEvent) {
      if (!actions.current?.contains(event.target as Node)) setMenu(undefined)
    }
    document.addEventListener("pointerdown", dismiss)
    return () => {
      document.removeEventListener("pointerdown", dismiss)
    }
  }, [menu])

  function toggle(next: Menu) {
    setMenu(menu === next ? undefined : next)
  }

  async function open(action: () => Promise<unknown>) {
    setMenu(undefined)
    setError("")
    try {
      await action()
    } catch (error) {
      setError(String(error))
    }
  }

  async function save(format: ExportFormat) {
    if (format === "markdown" && onExportMarkdown) {
      setMenu(undefined); exportButton.current?.focus(); onExportMarkdown(article); return
    }
    setExporting(true)
    try {
      await open(() => exportArticle(article.id, format))
    } finally {
      setExporting(false)
      requestAnimationFrame(() => exportButton.current?.focus())
    }
  }

  async function saveSubtitles(format: SubtitleExportFormat) {
    setExporting(true)
    try {
      const targetId = article.previewId ?? article.id
      await open(() => exportSubtitles(targetId, format, Boolean(article.previewId)))
    } finally {
      setExporting(false)
    }
  }

  const returnLabel = tr("Back to {0}", backLabel)
  const leadingControls = (
    <button className="titlebar-back desktop-reader-back" type="button" aria-label={returnLabel}
      data-tooltip={returnLabel} onClick={() => void leave(onBack)}>
      <ChevronLeft size={17} strokeWidth={2.1} aria-hidden="true" />
      <span>{backLabel}</span>
    </button>
  )

  const titleControl = (
    <h1 className="desktop-reader-title" title={article.title}>{article.title}</h1>
  )

  const actionsControl = (
    <div className="desktop-reader-actions" ref={actions} onKeyDown={menuNavigation} onBlur={event => {
      // Safari can blur a focused menu button to null on mouse-down. Keep
      // it mounted for the following click; outside pointer-down dismisses.
      if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setMenu(undefined)
    }}>
      {!isPreview && (
        <>
          <ReadingActions article={article} onChange={onStateChange} compact nativeTooltips={false} />
          <span className="titlebar-divider" aria-hidden="true" />
        </>
      )}
      {isPreview && (
        <button className="desktop-reader-action" type="button" disabled={prepared.status !== "ready"}
          aria-label={tr("Print transcript / Save PDF")}
          onClick={() => frame.current?.contentWindow?.postMessage({ linkReadCommand: "print" }, "*")}>
          <Printer size={16} aria-hidden="true" />
        </button>
      )}
      {!isPreview && <>
      {chat && <button className="desktop-reader-action desktop-reader-ask" type="button" ref={chatButton}
        aria-label={tr("Ask AI")} aria-pressed={chatOpen} aria-controls={chatOpen ? "article-chat-panel" : undefined}
        aria-keyshortcuts={shortcutLabel("Meta+J", "Control+J")} data-tooltip={tr("Ask AI ({0})", chatShortcut)} onClick={toggleChat}>
        <MessageSquareText size={16} aria-hidden="true" />
      </button>}
      <button className="desktop-reader-action" type="button" aria-label={tr("Open in Browser")}
        onClick={() => void open(() => openArticle(article.id))}>
        <ExternalLink size={16} aria-hidden="true" />
      </button>
      <div className="desktop-reader-popover">
        <button className="desktop-reader-action" type="button" ref={exportButton} disabled={exporting}
          aria-label={tr("Export")} aria-expanded={menu === "export"} onClick={() => toggle("export")}>
          <Share size={16} aria-hidden="true" />
        </button>
        {menu === "export" && (
          <div className="desktop-reader-menu" role="group" aria-label={tr("Export format")} data-action-menu>
            <button type="button" onClick={() => void save("html")}><FileText size={15} aria-hidden="true" />HTML</button>
            <button type="button" onClick={() => void save("markdown")}><FileText size={15} aria-hidden="true" />Markdown</button>
            <div className="menu-separator" role="separator" />
            <button type="button" onClick={() => void saveSubtitles("srt")}><Download size={15} aria-hidden="true" />{tr("SRT subtitles")}</button>
            <button type="button" onClick={() => void saveSubtitles("vtt")}><Download size={15} aria-hidden="true" />{tr("WebVTT subtitles")}</button>
            <div className="menu-separator" role="separator" />
            <button type="button" disabled={prepared.status !== "ready"} onClick={() => {
              frame.current?.contentWindow?.postMessage({ linkReadCommand: "print" }, "*")
              setMenu(undefined)
              exportButton.current?.focus()
            }}><Printer size={15} aria-hidden="true" />{tr("Print transcript / Save PDF")}</button>
          </div>
        )}
      </div>
      <div className="desktop-reader-popover">
        <button className="desktop-reader-action" type="button" ref={moreButton}
          aria-label={tr("More actions")} aria-expanded={menu === "more"} onClick={() => toggle("more")}>
          <Ellipsis size={18} aria-hidden="true" />
        </button>
        {menu === "more" && (
          <div className="desktop-reader-menu" role="group" aria-label={tr("More actions")} data-action-menu>
            {onEdit && <button type="button" onClick={() => { setMenu(undefined); moreButton.current?.focus(); onEdit(article) }}>
              <Pencil size={15} aria-hidden="true" />{tr("Edit details")}
            </button>}
            <button type="button" disabled={Boolean(onViewRegeneration)} onClick={() => {
              moreButton.current?.focus({ preventScroll: true })
              void open(() => onRegenerate(article))
            }}>
              <Sparkles size={15} aria-hidden="true" />{tr(article.hasAnalysis === false ? "Enrich with AI" : "Regenerate")}
            </button>
            <div className="menu-separator" role="separator" />
            <button type="button" onClick={() => {
              void open(() => revealArticle(article.id))
              moreButton.current?.focus()
            }}><FolderOpen size={15} aria-hidden="true" />{tr("Show in Finder")}</button>
            {article.sourceUrl && (
              <button type="button" onClick={() => {
                if (article.sourceUrl) void open(() => openVideo(article.sourceUrl!))
                moreButton.current?.focus()
              }}><ArrowUpRight size={15} aria-hidden="true" />{tr("Original Source")}</button>
            )}
            {onDelete && (
              <>
                <div className="menu-separator" role="separator" />
                <button className="desktop-reader-delete" type="button" onClick={() => {
                  setMenu(undefined)
                  setConfirmDeleteOpen(true)
                }}><Trash2 size={15} aria-hidden="true" />{tr("Delete article")}</button>
              </>
            )}
          </div>
        )}
      </div>
      </>}
    </div>
  )

  return (
    <section className="desktop-reader" aria-label={tr("Article reader")}>
      {toolbarSlots ? (
        <>
          {toolbarSlots.leading && createPortal(leadingControls, toolbarSlots.leading)}
          {toolbarSlots.center && createPortal(titleControl, toolbarSlots.center)}
          {toolbarSlots.actions && createPortal(actionsControl, toolbarSlots.actions)}
        </>
      ) : (
        <header className="desktop-reader-toolbar">
          {leadingControls}
          {titleControl}
          {actionsControl}
        </header>
      )}
      {onOpenUpdated ? <div className="reader-update-notice" role="status">
        <span>{tr("A new version is ready.")}</span>
        <button className="text-button" type="button" onClick={() => void leave(onOpenUpdated)}>{tr("Open updated article")}</button>
      </div> : onViewRegeneration && <div className="reader-update-notice" role="status">
        <span>{tr("Reprocessing in the background.")}</span>
        <button className="text-button" type="button" onClick={event => {
          event.currentTarget.focus({ preventScroll: true })
          onViewRegeneration()
        }}>{tr("View task")}</button>
      </div>}
      {isPreview && <div className="reader-preview-notice" role="status" data-status="done">
        <span>{tr("Original transcript · Downloaded subtitles")}</span>
        {standalonePreview && <>
          <button className="text-button" type="button" onClick={() => void leave(standalonePreview.onGenerate)}>
            <Sparkles size={13} aria-hidden="true" />{tr("Generate article")}
          </button>
          <button className="text-button" type="button" disabled={exporting} onClick={() => void saveSubtitles("srt")}>
            <Download size={13} aria-hidden="true" />{tr("Export SRT")}
          </button>
          <button className="text-button" type="button" disabled={exporting} onClick={() => void saveSubtitles("vtt")}>
            <Download size={13} aria-hidden="true" />{tr("Export VTT")}
          </button>
        </>}
        {article.sourceUrl && <button className="text-button" type="button" onClick={() => void open(() => openVideo(article.sourceUrl!))}>{tr("Original Source")}</button>}
      </div>}
      {positionError && <div className="reader-position-error" role="status"><span>{positionError}</span>
        <button className="icon-button" type="button" aria-label={tr("Dismiss position notice")} onClick={() => setPositionError("")}><X size={14} /></button>
      </div>}
      {!isPreview && article.hasAnalysis === false && <div className="reader-raw-notice">
        <span>{tr("Original transcript")}</span>
        <button className="text-button" type="button" disabled={Boolean(onViewRegeneration)} onClick={() => void open(() => onRegenerate(article))}>
          <Sparkles size={14} aria-hidden="true" />{tr("Enrich with AI")}
        </button>
      </div>}
      {error && <div className="desktop-reader-error" role="alert">
        <span>{error}</span>
        <button className="icon-button" type="button" aria-label={tr("Dismiss error")} onClick={() => setError("")}><X size={14} /></button>
      </div>}
      {shownotesRefresh.status !== "idle" && <div className="reader-shownotes-refresh"
        role={shownotesRefresh.status === "error" ? "alert" : "status"} data-state={shownotesRefresh.status}>
        {shownotesRefresh.status === "loading" && <><LoaderCircle size={14} className="spin" aria-hidden="true" /><span>{tr("Fetching Shownotes…")}</span></>}
        {shownotesRefresh.status === "empty" && <span>{tr("No Shownotes are available from the original source.")}</span>}
        {shownotesRefresh.status === "error" && <>
          <CircleAlert size={14} aria-hidden="true" /><span>{tr("Could not fetch Shownotes.")} {shownotesRefresh.message}</span>
          <button className="text-button" type="button" onClick={() => void prepare(true)}><RotateCw size={13} />{tr("Retry")}</button>
        </>}
        {shownotesRefresh.status !== "loading" && <button className="icon-button" type="button"
          aria-label={tr("Dismiss Shownotes notice")} onClick={() => setShownotesRefresh({ status: "idle" })}><X size={14} /></button>}
      </div>}
      <div className="desktop-reader-body" ref={readerBody} data-chat-open={chatOpen}
        style={chatOpen ? { "--chat-panel-width": `${dockedChatWidth}px` } as CSSProperties : undefined}>
        {prepared.status === "ready" ? <iframe ref={frame} className="desktop-reader-frame" sandbox="allow-scripts allow-same-origin allow-modals" title={article.title}
          onLoad={() => {
            if (frame.current?.contentWindow) loadFrameHighlights(frame.current.contentWindow)
            if (reading) frame.current?.contentWindow?.postMessage({ linkReadCommand: "set-reading", reading, effectiveTheme }, "*")
            else if (effectiveTheme) frame.current?.contentWindow?.postMessage({ linkReadCommand: "set-theme", theme: effectiveTheme }, "*")
            if (openCue !== undefined && frame.current?.contentWindow) {
              jumpToCue(openCue, openCue)
              onOpenCueHandled?.()
            }
          }}
          src={readerArticleUrl(`${article.previewId ? `preview/${encodeURIComponent(article.previewId)}` : encodeURIComponent(article.id)}?v=${encodeURIComponent(prepared.revision)}&platform=${article.platform}${prepared.shownotes ? "#shownotes" : ""}`)} />
          : <div className="desktop-reader-loading" role={prepared.status === "error" ? "alert" : "status"}>
            {prepared.status === "loading" ? <><LoaderCircle size={20} className="spin" aria-hidden="true" /><span>{tr("Preparing your article…")}</span></>
              : <><CircleAlert size={20} aria-hidden="true" /><span>{prepared.message}</span>
                <button className="secondary" type="button" onClick={() => void prepare()}><RotateCw size={14} />{tr("Try Again")}</button>
              </>}
          </div>}
        {chatOpen && chat && dockedChatWidth && <>
          <button type="button" className="chat-drawer-scrim" tabIndex={-1} aria-label={tr("Close article Q&A")} onClick={closeChat} />
          <LibrarySplitter chat={{ maximum: chatMaximum }} width={dockedChatWidth} onResize={chat.onResize} />
          <ArticleChatPanel {...chat} focusRequest={chatFocusRequest} onClose={closeChat} onJumpCue={jumpToCue}
            onJumpCitation={onJumpCitation} onOpenExternal={openExternalLink}
            pickerOpen={chatPickerOpen} onPickerOpenChange={setChatPickerOpen} />
        </>}
      </div>
      {confirmDeleteOpen && onDelete && (
        <ConfirmDialog
          title={tr("Delete article")}
          message={tr("Permanently delete “") + article.title + tr("”?\nThis deletes the local subtitles, AI notes, and HTML article.")}
          confirmLabel={tr("Delete article")}
          danger
          onConfirm={async () => {
            prepareVersion.current++
            positionBridge.current?.close()
            positionBridge.current = undefined
            await onDelete(article.id)
            setConfirmDeleteOpen(false)
            onBack()
          }}
          onCancel={() => setConfirmDeleteOpen(false)}
        />
      )}
    </section>
  )
}
