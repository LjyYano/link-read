import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type CSSProperties } from "react"
import { createRoot } from "react-dom/client"
import { invoke, isTauri } from "@tauri-apps/api/core"
import { getCurrentWebview } from "@tauri-apps/api/webview"
import { getCurrentWindow } from "@tauri-apps/api/window"
import {
  articleTranscriptPath, cancelGeneration, checkDuplicate, checkTool, deleteArticle,
  exportSubtitles, generateArticle, listArticles, listCliModels, loadPreferencesNative, loadTaskJournal, openLibraryFolder,
  normalizeGenerationFailure, openVideo, pickSubtitle, providerNames, readSubtitleClipboard,
  resolveSubtitlePath, savePastedSubtitle, savePreferencesNative, saveTaskJournal, setNativeLanguage,
  syncMenuContext, updateArticleState,
  type Article, type ArticleOpenTarget, type ArticleStatePatch, type DownloadedSubtitles, type Library, type LibrarySwitchResult,
  type Progress, type SubtitleExportFormat, type ToolStatus,
} from "./api"
import { AppUpdateDialog } from "./AppUpdateDialog"
import { menuStatusForUpdate, type UpdateInstallBlocker } from "./appUpdateState"
import { ArticleDetailsDialog } from "./ArticleDetailsDialog"
import { cliTools, providers, type Provider } from "./aiTools"
import {
  articleChatSession, clampChatPanelWidth, defaultChatPanelWidth, loadArticleChatMode, loadArticleChatOverride, loadArticleChatUseCliTools,
  saveArticleChatMode, saveArticleChatOverride, saveArticleChatUseCliTools,
} from "./articleChatState"
import { Bookshelf, LibraryNavigation, useBookshelfSearch } from "./BookshelfSection"
import { builtinCliCatalog, type CliModelCatalog, type CliProvider } from "./cliModels"
import { ConfirmDialog } from "./ConfirmDialog"
import { mergeArticleMetadata } from "./coverSource"
import { GenerationSettingsGate, taskSettingsForGeneration } from "./generationSettings"
import { Home } from "./Home"
import type { Job, TaskJob } from "./JobCard"
import { isInterfaceLanguage, isPageLanguage, languageKey, loadLanguageSettings, resolveLocale, setLocale, tr, type LanguageSettings } from "./language.ts"
import { defaultLibraryListWidth, LibrarySplitter } from "./LibrarySplitter"
import { ArticleStateChanges, ArticleStateWrites, defaultShelfFilters, filterArticles, shelfCounts, withArticleState, type ShelfFilters } from "./libraryState"
import { MarkdownExportDialog } from "./MarkdownExportDialog"
import { PersonalMenu, type PersonalMenuProps } from "./PersonalMenu"
import { progressFromEvent } from "./progress"
import { QuickOpen } from "./QuickOpen"
import { loadRecentArticles, rememberArticle } from "./quickOpenState"
import { FileUp } from "lucide-react"
import { Reader, type ReaderTheme } from "./Reader"
import { detectPlatform, type Platform } from "./readerProtocol"
import { flushReadingPositions } from "./readingPositionBridge"
import {
  loadReadingPreferences, normalizeReadingPreferences, resolveEffectiveReaderTheme, saveReadingPreferencesLocal,
  type ReadingPreferences,
} from "./readingPreferences"
import { Settings, type SettingsLeaveGuard, type SettingsTarget } from "./Settings"
import { defaultPreferences, isLoopbackBaseUrl, normalizePreferences, type Preferences } from "./settingsState"
import { SourceReadinessPanel } from "./SourceReadinessPanel"
import { storageSwitchNotice } from "./storageLocation"
import { maxSubtitleBytes, pastedSubtitleFormat, pastedSubtitlePath, subtitleExtension, type ComposerPaste } from "./subtitlePaste"
import { TaskCenter } from "./TaskCenter"
import {
  activeTaskCount, completedArticles, groupTasks, loadCompletedArticleIds, loadReviewedTasks,
  rememberCompletedArticle, reviewedTerminalTaskIds, reviewTasks, saveReviewedTasks, unreviewedTaskIds,
} from "./taskCenterState"
import {
  parseTaskJournal, restoreTaskJournal, resumeNeedsAsrConfirmation, TaskJournalWriter, taskSnapshot,
  type GenerationInput, type TaskJournal,
} from "./taskJournal"
import { recordProgress } from "./taskProgress"
import { SerialTaskQueue } from "./taskQueue"
import { loadThemeMode, resolveTheme, saveThemeMode, type ThemeMode } from "./themeState"
import { TitleBar } from "./TitleBar"
import { ToastBanner } from "./ToastBanner"
import {
  loadUpdatePreferences, normalizeUpdatePreferences, saveUpdatePreferencesLocal,
  type UpdatePreferences,
} from "./updatePreferences"
import { useAppUpdates } from "./useAppUpdates"
import { useArticleChat, type ArticleChatConfiguration } from "./useArticleChat"
import { useContinueReading } from "./useContinueReading"
import { useLinkPreview } from "./useLinkPreview"
import { useSourceDuplicate } from "./useSourceDuplicate"
import { forgetSourceReadiness, rememberSourceFailure, useSourceReadiness } from "./useSourceReadiness"
import { clearSubtitleDownloadErrors, forgetSubtitleDownload, useSubtitleDownload } from "./useSubtitleDownload"
import { normalizeVideoLink } from "./videoLinks"
import { type YoutubeCookieOptions } from "./youtubeCookies"
import { failureToYoutubePrompt, hasYoutubeCookiesConfigured, resolveYoutubeSubtitlePrompt, type YoutubeSubtitlePrompt } from "./youtubeGuidance"
import { YoutubeSubtitleDialog } from "./YoutubeSubtitleDialog"
import "./styles.css"
import "./source-preview.css"
import "./experience.css"
import "./library.css"
import "./personal-menu.css"

type Screen = "create" | "library" | "settings" | "reader"
type ReadingOrigin = { screen: Exclude<Screen, "reader">; scroll: number; tasks: boolean; completedArticleId?: string }
type ActiveGeneration = GenerationInput & { replacementArticleId?: string; youtubeCookies?: YoutubeCookieOptions }
type PendingConfirm = {
  title: string
  message: string
  confirmLabel?: string
  danger?: boolean
  resolve: (accepted: boolean) => void
}

const storageKey = "linkread-preferences"
const settingsWriteKey = "linkread-settings-write-pending"
const chatPanelWidthKey = "linkread-article-chat-width"

function hasPendingSettingsWrite(): boolean {
  try { return localStorage.getItem(settingsWriteKey) !== null } catch { return true }
}

function readLegacyLocalPreferences(): { value: Preferences; existed: boolean } {
  try {
    const raw = localStorage.getItem(storageKey)
    if (!raw) return { value: defaultPreferences(), existed: false }
    return { value: normalizePreferences(JSON.parse(raw)), existed: true }
  } catch {
    return { value: defaultPreferences(), existed: false }
  }
}

function normalizeLanguageEnvelope(raw: unknown): LanguageSettings | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  if (!isInterfaceLanguage(obj.interfaceLanguage) || !isPageLanguage(obj.pageLanguage)) return undefined
  return {
    interfaceLanguage: obj.interfaceLanguage,
    pageLanguage: obj.pageLanguage,
  }
}

function normalizeThemeEnvelope(raw: unknown): ThemeMode | undefined {
  return raw === "system" || raw === "light" || raw === "dark" ? raw : undefined
}

async function persistNativeEnvelope(next: {
  preferences: Preferences
  language: LanguageSettings
  theme: ThemeMode
  reading: ReadingPreferences
  updates: UpdatePreferences
}) {
  await savePreferencesNative({
    version: 1,
    preferences: next.preferences,
    language: next.language,
    theme: next.theme,
    reading: next.reading,
    updates: next.updates,
  })
}

function stepFor(stage: string) {
  if (stage === "render" || stage === "saved_article") return 3
  if (stage.startsWith("polish_") || stage === "article_ai" || stage === "article_ai_done"
    || stage === "parallel_start" || stage === "quote_warning") return 2
  if (stage.startsWith("ai_") || stage === "reuse") return 1
  return 0
}

function updateJob(current: Job | null, event: Progress): Job | null {
  if (current?.status !== "running") return current
  const step = stepFor(event.stage)
  const metadata = event.metadata
  const count: [number, number] | undefined = event.completed !== null && event.total !== null && event.total > 0
    ? [event.completed, event.total]
    : undefined
  return {
    ...mergeArticleMetadata(current, metadata), step: Math.max(step, current.step), message: event.message,
    previewId: event.previewId ?? current.previewId,
    activity: recordProgress(current.activity, event),
    percent: progressFromEvent(current.percent, event),
    count: event.stage === "ai_start" || event.stage === "ai_done"
      || event.stage === "polish_start" || event.stage === "polish_done" ? count : undefined,
  }
}

function sourcePlatform(source: string): Article["platform"] | undefined {
  try {
    const host = new URL(normalizeVideoLink(source)).hostname
    if (host === "youtu.be" || host === "www.youtu.be" || host === "youtube.com" || host.endsWith(".youtube.com")) return "youtube"
    if (host === "b23.tv" || host === "www.b23.tv" || host === "bilibili.com" || host.endsWith(".bilibili.com")) return "bilibili"
    if (host === "podcasts.apple.com") return "apple_podcasts"
  } catch { /* The processing command reports unsupported links. */ }
}

function App({ platform }: { platform: Platform }) {
  const [language, setLanguage] = useState(loadLanguageSettings)
  const [languageError, setLanguageError] = useState("")
  const [systemLanguage, setSystemLanguage] = useState(() => resolveLocale("system"))
  const appLocale = language.interfaceLanguage === "system" ? systemLanguage : language.interfaceLanguage
  setLocale(appLocale)
  useEffect(() => {
    const updateSystem = () => setSystemLanguage(resolveLocale("system"))
    window.addEventListener("languagechange", updateSystem)
    return () => window.removeEventListener("languagechange", updateSystem)
  }, [])
  useEffect(() => { void setNativeLanguage(appLocale).catch(() => {}) }, [appLocale])

  const [themeMode, setThemeMode] = useState<ThemeMode>(loadThemeMode)
  const [reading, setReading] = useState<ReadingPreferences>(loadReadingPreferences)
  const [updatePreferences, setUpdatePreferences] = useState<UpdatePreferences>(loadUpdatePreferences)
  const [systemDark, setSystemDark] = useState(() => window.matchMedia("(prefers-color-scheme: dark)").matches)
  const [appNotice, setAppNotice] = useState("")
  const [screen, setActiveScreen] = useState<Screen>("create")
  const [previousScreen, setPreviousScreen] = useState<Exclude<Screen, "settings">>("create")
  const [settingsTarget, setSettingsTarget] = useState<{ tab: SettingsTarget; nonce: number }>()
  const settingsTargetNonce = useRef(0)
  const [source, setSource] = useState("")
  const [focusComposerNonce, setFocusComposerNonce] = useState(0)
  const [localPath, setLocalPath] = useState<string | null>(null)
  const [pasting, setPasting] = useState(false)
  const nativePaste = isTauri() && platform === "macos"
  const [dragging, setDragging] = useState(false)
  const [inputError, setInputError] = useState("")
  const [preferences, setPreferences] = useState<Preferences>(() => readLegacyLocalPreferences().value)
  const [preferencesReady, setPreferencesReady] = useState(!isTauri())
  const preferencesRef = useRef(preferences)
  preferencesRef.current = preferences
  const languageRef = useRef(language)
  languageRef.current = language
  const themeModeRef = useRef(themeMode)
  themeModeRef.current = themeMode
  const readingRef = useRef(reading)
  readingRef.current = reading
  const updatePreferencesRef = useRef(updatePreferences)
  updatePreferencesRef.current = updatePreferences
  const preferencesWriteQueue = useRef<Promise<void>>(Promise.resolve())
  const [readerTheme, setReaderTheme] = useState<ReaderTheme>()
  const [readerLeadingSlot, setReaderLeadingSlot] = useState<HTMLDivElement | null>(null)
  const [readerCenterSlot, setReaderCenterSlot] = useState<HTMLDivElement | null>(null)
  const [readerActionsSlot, setReaderActionsSlot] = useState<HTMLDivElement | null>(null)

  function enqueuePreferencesWrite<T>(work: () => Promise<T>): Promise<T> {
    const task = preferencesWriteQueue.current.catch(() => {}).then(work)
    preferencesWriteQueue.current = task.then(() => {}, () => {})
    return task
  }

  function changeLanguage(next: LanguageSettings): Promise<void> {
    return enqueuePreferencesWrite(async () => {
      if (isTauri()) {
        try {
          await persistNativeEnvelope({
            preferences: preferencesRef.current,
            language: next,
            theme: themeModeRef.current,
            reading: readingRef.current,
            updates: updatePreferencesRef.current,
          })
        } catch {
          const message = tr("Could not save language settings. Try again.")
          setLanguageError(message)
          throw new Error(message)
        }
      }
      try {
        localStorage.setItem(languageKey, JSON.stringify(next))
      } catch {
        if (!isTauri()) {
          const message = tr("Could not save language settings. Try again.")
          setLanguageError(message)
          throw new Error(message)
        }
      }
      languageRef.current = next
      setLanguage(next)
      setLanguageError("")
    })
  }

  function changeTheme(next: ThemeMode): Promise<void> {
    return enqueuePreferencesWrite(async () => {
      if (isTauri()) {
        try {
          await persistNativeEnvelope({
            preferences: preferencesRef.current,
            language: languageRef.current,
            theme: next,
            reading: readingRef.current,
            updates: updatePreferencesRef.current,
          })
        } catch {
          const message = tr("Could not save appearance settings. Try again.")
          setAppNotice(message)
          throw new Error(message)
        }
      }
      try {
        saveThemeMode(next)
      } catch {
        if (!isTauri()) {
          const message = tr("Could not save appearance settings. Try again.")
          setAppNotice(message)
          throw new Error(message)
        }
      }
      themeModeRef.current = next
      setReaderTheme(undefined)
      setThemeMode(next)
    })
  }

  function changeReading(nextOrPatch: ReadingPreferences | Partial<ReadingPreferences>): Promise<void> {
    return enqueuePreferencesWrite(async () => {
      const next = normalizeReadingPreferences({ ...readingRef.current, ...nextOrPatch })
      if (isTauri()) {
        try {
          await persistNativeEnvelope({
            preferences: preferencesRef.current,
            language: languageRef.current,
            theme: themeModeRef.current,
            reading: next,
            updates: updatePreferencesRef.current,
          })
        } catch {
          const message = tr("Could not save reading settings. Try again.")
          setAppNotice(message)
          throw new Error(message)
        }
      }
      try {
        saveReadingPreferencesLocal(next)
      } catch {
        if (!isTauri()) {
          const message = tr("Could not save reading settings. Try again.")
          setAppNotice(message)
          throw new Error(message)
        }
      }
      readingRef.current = next
      setReaderTheme(undefined)
      setReading(next)
    })
  }

  function changeUpdatePreferences(nextOrPatch: UpdatePreferences | Partial<UpdatePreferences>): Promise<void> {
    return enqueuePreferencesWrite(async () => {
      const next = normalizeUpdatePreferences({ ...updatePreferencesRef.current, ...nextOrPatch })
      if (isTauri()) {
        try {
          await persistNativeEnvelope({
            preferences: preferencesRef.current,
            language: languageRef.current,
            theme: themeModeRef.current,
            reading: readingRef.current,
            updates: next,
          })
        } catch {
          const message = tr("Could not save update settings. Try again.")
          setAppNotice(message)
          throw new Error(message)
        }
      }
      try {
        saveUpdatePreferencesLocal(next)
      } catch {
        if (!isTauri()) {
          const message = tr("Could not save update settings. Try again.")
          setAppNotice(message)
          throw new Error(message)
        }
      }
      updatePreferencesRef.current = next
      setUpdatePreferences(next)
    })
  }
  const [youtubePrompt, setYoutubePrompt] = useState<YoutubeSubtitlePrompt>()

  const linkPreview = useLinkPreview(source, localPath !== null)
  const sourceReadiness = useSourceReadiness(source, localPath !== null, preferences.youtubeCookies, result => {
    const prompt = resolveYoutubeSubtitlePrompt({
      source: result.source,
      isYoutube: sourcePlatform(result.source) === "youtube",
      cookiesConfigured: hasYoutubeCookiesConfigured(preferencesRef.current.youtubeCookies),
      asrEnabled: preferencesRef.current.asr.enabled,
      code: result.code,
      status: result.status,
      message: result.message,
    })
    if (prompt) setYoutubePrompt(prompt)
  })
  const subtitleDownload = useSubtitleDownload(source, localPath !== null, preferences.youtubeCookies, (src, failure) => {
    const prompt = failureToYoutubePrompt(
      src,
      sourcePlatform(src) === "youtube",
      hasYoutubeCookiesConfigured(preferencesRef.current.youtubeCookies),
      preferencesRef.current.asr.enabled,
      failure,
    )
    if (prompt) setYoutubePrompt(prompt)
  })
  const [settingsRecovery, setSettingsRecovery] = useState(hasPendingSettingsWrite)
  const settingsGate = useRef(new GenerationSettingsGate({
    readPreferences: () => preferencesRef.current,
    hasPendingWrite: hasPendingSettingsWrite,
    setPendingWrite: pending => {
      if (pending) localStorage.setItem(settingsWriteKey, "1")
      else localStorage.removeItem(settingsWriteKey)
      setSettingsRecovery(pending)
    },
  }))
  const [apiTokenVersion, setApiTokenVersion] = useState(0)
  const [toolChecks, setToolChecks] = useState<Partial<Record<Provider, {
    preferences: Preferences; tokenVersion: number; status?: ToolStatus; error?: string
  }>>>({})
  const [library, setLibrary] = useState<Library>()
  const [libraryError, setLibraryError] = useState("")
  const [shelfSearch, setShelfSearch] = useState("")
  const [quickOpen, setQuickOpen] = useState(false)
  const [taskCenterOpen, setTaskCenterOpen] = useState(false)
  const [taskCenterFocusId, setTaskCenterFocusId] = useState<string>()
  const [taskCenterCompletedId, setTaskCenterCompletedId] = useState<string>()
  const [reviewedTasks, setReviewedTasks] = useState(loadReviewedTasks)
  const [completedArticleIds, setCompletedArticleIds] = useState(loadCompletedArticleIds)
  const reviewedTasksRef = useRef(reviewedTasks)
  reviewedTasksRef.current = reviewedTasks
  const [recentArticles, setRecentArticles] = useState(loadRecentArticles)
  const [storageVersion, setStorageVersion] = useState(0)
  const lastFocusRefresh = useRef(0)
  const resume = useContinueReading(library?.articles, recentArticles, screen === "create", storageVersion)
  const [shelfFilters, setShelfFilters] = useState<ShelfFilters>(defaultShelfFilters)
  const [article, setArticle] = useState<Article>()
  const [pendingCue, setPendingCue] = useState<{ id: string; cue: number }>()
  const articleChat = useArticleChat()
  const [chatAnswerMode, setChatAnswerMode] = useState(loadArticleChatMode)
  const [chatUseCliTools, setChatUseCliTools] = useState(loadArticleChatUseCliTools)
  const [chatModelOverride, setChatModelOverride] = useState(loadArticleChatOverride)
  const [chatCatalog, setChatCatalog] = useState<{
    provider: CliProvider; executable: string; catalog: CliModelCatalog
  }>()
  const chatProvider = chatModelOverride?.provider ?? preferences.provider
  const chatExecutable = chatProvider === "api" ? "" : preferences.paths[chatProvider] ?? ""
  const [chatOpen, setChatOpen] = useState(false)
  const [chatPanelWidth, setChatPanelWidth] = useState(() => {
    try { return clampChatPanelWidth(Number(localStorage.getItem(chatPanelWidthKey)) || defaultChatPanelWidth) }
    catch { return defaultChatPanelWidth }
  })
  const [libraryListWidth, setLibraryListWidth] = useState(defaultLibraryListWidth)
  const [readerFocusMode, setReaderFocusMode] = useState(false)
  const [wideReader, setWideReader] = useState(() => window.matchMedia("(min-width: 960px)").matches)
  const [wideChat, setWideChat] = useState(() => window.matchMedia("(min-width: 1240px)").matches)
  const focusModeButton = useRef<HTMLButtonElement>(null)
  const [openedCompletion, setOpenedCompletion] = useState<string>()
  const [readerSession, setReaderSession] = useState(0)
  const readingOrigin = useRef<ReadingOrigin>({ screen: "library", scroll: 0, tasks: false })
  const libraryWorkspace = screen === "library"
    || (screen === "reader" && Boolean(article && !article.previewId))
  const shelfResults = useBookshelfSearch(library, libraryWorkspace ? shelfSearch : "")
  const focusModeAvailable = screen === "reader" && libraryWorkspace && wideReader
  const readerFocusModeActive = focusModeAvailable && readerFocusMode
  const chatArticleId = chatOpen && screen === "reader" && !article?.previewId ? article?.id : undefined
  const chatQuestionPending = Boolean(chatArticleId && articleChatSession(articleChat.articleChats, chatArticleId).pending)
  const loadArticleChat = articleChat.load
  const previousAppLocale = useRef(appLocale)
  useEffect(() => {
    const localeChanged = previousAppLocale.current !== appLocale
    previousAppLocale.current = appLocale
    if (chatArticleId && (localeChanged || !chatQuestionPending)) {
      void loadArticleChat(chatArticleId, localeChanged)
    }
  }, [chatArticleId, chatQuestionPending, loadArticleChat, appLocale])
  const returnScroll = useRef<number | undefined>(undefined)
  const [detailsArticle, setDetailsArticle] = useState<Article>()
  const [exportArticle, setExportArticle] = useState<Article>()
  const [detailsRevisions, setDetailsRevisions] = useState<Record<string, number>>({})
  const [standaloneDownload, setStandaloneDownload] = useState<DownloadedSubtitles>()
  const [completionNotice, setCompletionNotice] = useState<Article[]>([])
  const [jobs, setJobs] = useState<TaskJob[]>([])
  const jobsRef = useRef<TaskJob[]>([])
  const taskQueue = useRef(new SerialTaskQueue<Article>())
  const taskInputs = useRef(new Map<string, ActiveGeneration>())
  const taskTimes = useRef(new Map<string, { createdAt: number; updatedAt: number }>())
  const journalWriter = useRef(new TaskJournalWriter(saveTaskJournal))
  const journalReady = useRef(false)
  const journalLoadVersion = useRef(0)
  const journalSaveVersion = useRef(0)
  const [journalLoading, setJournalLoading] = useState(true)
  const [journalError, setJournalError] = useState("")
  const submitting = useRef(false)
  const startSubmission = useRef<symbol | undefined>(undefined)
  const draft = useRef("")
  const inputVersion = useRef(0)
  const pasteRequest = useRef<symbol | undefined>(undefined)
  const workspace = useRef<HTMLElement>(null)
  const homeViewport = useRef<HTMLDivElement>(null)
  const shelfViewport = useRef<HTMLDivElement>(null)
  const shelfScroll = useRef(0)
  const shelfRevealArticle = useRef<string | undefined>(undefined)
  const shelfReturnFocus = useRef<string | undefined>(undefined)
  const loadingVersion = useRef(0)
  const libraryRefreshInFlight = useRef<Promise<void> | null>(null)
  const libraryRefreshQueued = useRef(false)
  const articleStateChanges = useRef(new ArticleStateChanges())
  const articleStateWrites = useRef(new ArticleStateWrites())
  const requestId = useRef<string | null>(null)
  const navigationVersion = useRef(0)
  const settingsLeaveGuard = useRef<SettingsLeaveGuard | null>(null)
  const picking = useRef(false)
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm>()
  const [closeConfirmOpen, setCloseConfirmOpen] = useState(false)
  const allowCloseRef = useRef(false)

  const busy = jobs.some(task => task.job.status === "running" || task.job.status === "cancelling" || task.job.status === "queued")
  const duplicate = useSourceDuplicate(localPath ?? source.trim(), localPath !== null, library)
  const existingArticle = duplicate?.article
    ? library?.articles.find(item => item.id === duplicate.article?.id) ?? duplicate.article : undefined
  const existingTask = matchingTask(duplicate?.key)

  function askConfirm(options: { title: string; message: string; confirmLabel?: string; danger?: boolean }): Promise<boolean> {
    return new Promise(resolve => {
      setPendingConfirm(current => {
        current?.resolve(false)
        return { ...options, resolve }
      })
    })
  }

  function runWithLeaveGuard(action: () => void) {
    if (screen !== "settings" || !settingsLeaveGuard.current) {
      action()
      return
    }
    if (settingsLeaveGuard.current.confirm(action)) action()
  }

  function getUpdateInstallBlocker(): UpdateInstallBlocker | undefined {
    if (busy || submitting.current) return "tasks"
    if (journalLoading) return "journal"
    if (screen === "settings" && settingsLeaveGuard.current?.isDirty()) return "unsavedSettings"
    return undefined
  }

  const update = useAppUpdates({
    preferences: updatePreferences,
    preferencesReady,
    getInstallBlocker: getUpdateInstallBlocker,
    saveBeforeRestart: async () => {
      if (journalReady.current) await persistJournal()
      await flushReadingPositions()
    },
  })

  const handleMenu = useEffectEvent((action: string) => {
    const modalOpen = Boolean(document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]'))
    if (action === "check-updates") {
      setQuickOpen(false)
      setTaskCenterOpen(false)
      update.check(true)
      return
    }
    if (action === "quick-open") {
      if (quickOpen) { setQuickOpen(false); return }
      if (!taskCenterOpen && !modalOpen) showQuickOpen()
      return
    }
    if (action === "toggle-tasks") {
      if (taskCenterOpen) { setTaskCenterOpen(false); return }
      if (!quickOpen && !modalOpen) showTasks()
      return
    }
    if (quickOpen || taskCenterOpen || modalOpen) return
    if (action === "open-settings") { void showSettings(); return }
    if (action === "nav-home") { navigateTo("create"); return }
    if (action === "nav-library") { goToLibrary(); return }
    if (action === "new-article") { openNewArticle(); return }
    if (action === "import-subtitle" && screen !== "settings") {
      const isCurrent = beginNavigation()
      void (async () => {
        if (screen === "reader") await flushReadingPositions()
        if (!isCurrent()) return
        setScreen("create")
        void pick()
      })()
      return
    }
    if (action === "print-article" && screen === "reader") {
      window.dispatchEvent(new CustomEvent("linkread-reader-print"))
      return
    }
    if (action === "toggle-sidebar" && screen === "reader") {
      window.dispatchEvent(new CustomEvent("linkread-reader-toggle-contents"))
    }
  })

  useEffect(() => {
    if (!isTauri()) return
    let active = true
    void (async () => {
      try {
        const nativeRaw = await loadPreferencesNative()
        if (!active) return
        if (nativeRaw && typeof nativeRaw === "object" && !Array.isArray(nativeRaw)
          && (nativeRaw as Record<string, unknown>).version === 1) {
          const envelope = nativeRaw as Record<string, unknown>
          if (envelope.preferences && typeof envelope.preferences === "object") {
            const normalized = normalizePreferences(envelope.preferences)
            preferencesRef.current = normalized
            setPreferences(normalized)
          }
          const nextLang = normalizeLanguageEnvelope(envelope.language)
          if (nextLang) {
            languageRef.current = nextLang
            setLanguage(nextLang)
            try { localStorage.setItem(languageKey, JSON.stringify(nextLang)) } catch {}
          }
          const nextTheme = normalizeThemeEnvelope(envelope.theme)
          if (nextTheme) {
            themeModeRef.current = nextTheme
            setThemeMode(nextTheme)
            try { saveThemeMode(nextTheme) } catch {}
          }
          if (envelope.reading && typeof envelope.reading === "object") {
            const nextReading = normalizeReadingPreferences(envelope.reading)
            readingRef.current = nextReading
            setReading(nextReading)
            try { saveReadingPreferencesLocal(nextReading) } catch {}
          }
          if (envelope.updates && typeof envelope.updates === "object") {
            const nextUpdates = normalizeUpdatePreferences(envelope.updates)
            updatePreferencesRef.current = nextUpdates
            setUpdatePreferences(nextUpdates)
            try { saveUpdatePreferencesLocal(nextUpdates) } catch {}
          }
          try { localStorage.removeItem(storageKey) } catch {}
        } else {
          const legacy = readLegacyLocalPreferences()
          if (legacy.existed) {
            await persistNativeEnvelope({
              preferences: legacy.value,
              language: languageRef.current,
              theme: themeModeRef.current,
              reading: readingRef.current,
              updates: updatePreferencesRef.current,
            })
            if (!active) return
            preferencesRef.current = legacy.value
            setPreferences(legacy.value)
            try { localStorage.removeItem(storageKey) } catch {}
          }
        }
      } catch {
        if (active) setAppNotice(tr("Could not read app preferences; using defaults."))
      } finally {
        if (active) setPreferencesReady(true)
      }
    })()
    return () => { active = false }
  }, [])

  useEffect(() => {
    if (!isTauri()) return
    let disposed = false
    let unlisten: (() => void) | undefined
    void getCurrentWebview().listen<string>("linkread-menu", event => handleMenu(event.payload)).then(cleanup => {
      if (disposed) cleanup()
      else unlisten = cleanup
    }).catch(() => {})
    return () => { disposed = true; unlisten?.() }
  }, [])

  async function finalizeWindowClose() {
    allowCloseRef.current = true
    try {
      await preferencesWriteQueue.current.catch(() => {})
      if (screen === "reader") await flushReadingPositions()
      if (journalReady.current) await persistJournal()
    } catch {
      // Best-effort state flush on confirmed window close.
    }
    try {
      await getCurrentWindow().destroy()
    } catch {
      allowCloseRef.current = false
      setAppNotice(tr("Could not close window. Try again."))
    }
  }

  const handleWindowClose = useEffectEvent(() => {
    const activeRunning = jobsRef.current.some(task => task.job.status === "running" || task.job.status === "cancelling")
    const continueClose = () => {
      if (activeRunning) setCloseConfirmOpen(true)
      else void finalizeWindowClose()
    }
    runWithLeaveGuard(continueClose)
  })

  useEffect(() => {
    // The macOS shell hides the main window and keeps this WebView alive.
    if (!isTauri() || platform === "macos") return
    let disposed = false
    let unlisten: (() => void) | undefined
    void getCurrentWindow().onCloseRequested(event => {
      if (allowCloseRef.current) return
      event.preventDefault()
      handleWindowClose()
    }).then(cleanup => {
      if (disposed) cleanup()
      else unlisten = cleanup
    }).catch(() => {})
    return () => { disposed = true; unlisten?.() }
  }, [platform])

  function matchingTask(key: string | null | undefined) {
    if (!key) return undefined
    return jobsRef.current.find(task => ["running", "cancelling", "queued"].includes(task.job.status)
      && taskInputs.current.get(task.id)?.sourceKey === key)
  }

  function beginNavigation() {
    cancelPendingStart()
    cancelPendingPaste()
    const version = ++navigationVersion.current
    return () => navigationVersion.current === version
  }

  function cancelPendingPaste() {
    if (!pasteRequest.current) return
    pasteRequest.current = undefined
    setPasting(false)
  }

  function cancelPendingStart() {
    if (!startSubmission.current) return
    startSubmission.current = undefined
    submitting.current = false
  }

  function setScreen(next: Screen) {
    if (next !== "reader") shelfRevealArticle.current = undefined
    if (next === "create" || next === "library") setReaderFocusMode(false)
    setActiveScreen(next)
  }

  function navigateTo(next: Screen) {
    runWithLeaveGuard(() => {
      rememberShelfScroll()
      const isCurrent = beginNavigation()
      if (screen === "reader" && next !== "reader") {
        void flushReadingPositions().then(() => { if (isCurrent()) setScreen(next) })
      } else {
        setScreen(next)
      }
    })
  }

  function openNewArticle(prefillSource?: string) {
    runWithLeaveGuard(() => {
      const isCurrent = beginNavigation()
      void (async () => {
        if (screen === "reader") await flushReadingPositions()
        if (!isCurrent()) return
        rememberShelfScroll()
        returnScroll.current = 0
        if (prefillSource) setLink(prefillSource)
        if (homeViewport.current) homeViewport.current.scrollTop = 0
        setDragging(false)
        setScreen("create")
        setFocusComposerNonce(n => n + 1)
      })()
    })
  }

  function showQuickOpen() {
    beginNavigation()
    setTaskCenterOpen(false)
    setQuickOpen(true)
    void refreshLibrary({ force: false })
  }

  function showTasks() {
    openTasks()
  }

  function openTasks(taskId?: string) {
    beginNavigation()
    setQuickOpen(false)
    setTaskCenterFocusId(taskId)
    setTaskCenterCompletedId(undefined)
    setTaskCenterOpen(true)
  }

  function markReviewed(ids: string[]) {
    setReviewedTasks(current => {
      const next = reviewTasks(current, ids, jobsRef.current)
      return next.length === current.length && next.every((id, index) => id === current[index])
        ? current : saveReviewedTasks(next)
    })
  }

  function markUnreviewed(id: string) {
    setReviewedTasks(current => current.includes(id) ? saveReviewedTasks(current.filter(value => value !== id)) : current)
  }

  function journalSnapshot(current = jobsRef.current, inputs = taskInputs.current, times = taskTimes.current): TaskJournal {
    const tasks = current.flatMap(task => {
      if (task.job.status === "done") return []
      const input = inputs.get(task.id), time = times.get(task.id)
      if (!input || !time) throw new Error(tr("Could not save queue because task input is missing"))
      return [taskSnapshot(task.id, input, task.job, time.createdAt, time.updatedAt)]
    })
    return parseTaskJournal({ version: 1, tasks })
  }

  async function persistJournal() {
    if (!journalReady.current) throw new Error(tr("Finish restoring tasks first"))
    const version = ++journalSaveVersion.current
    try {
      await journalWriter.current.write(journalSnapshot())
      if (version === journalSaveVersion.current) setJournalError("")
    } catch (failure) {
      if (version === journalSaveVersion.current) setJournalError(tr("Could not save task records. ") + String(failure))
      throw failure
    }
  }

  function changeJobs(update: TaskJob[] | ((current: TaskJob[]) => TaskJob[]), persist = true) {
    const next = typeof update === "function" ? update(jobsRef.current) : update
    jobsRef.current = next
    setJobs(next)
    if (persist && journalReady.current) void persistJournal().catch(() => {})
  }

  async function restoreJournal() {
    const version = ++journalLoadVersion.current
    setJournalLoading(true)
    setJournalError("")
    try {
      const restored = restoreTaskJournal(await loadTaskJournal())
      if (version !== journalLoadVersion.current) return
      taskInputs.current = new Map(restored.map(task => [task.id, task.input]))
      taskTimes.current = new Map(restored.map(task => [task.id, { createdAt: task.createdAt, updatedAt: task.updatedAt }]))
      for (const task of restored) {
        if (!task.input.localFile && task.job.failure) {
          rememberSourceFailure(task.input.input, task.job.failure, task.updatedAt)
        }
      }
      journalReady.current = true
      // Restored tasks are display-only until the user explicitly chooses Continue.
      changeJobs(restored.map(({ id, job }) => ({ id, job })))
    } catch (failure) {
      if (version === journalLoadVersion.current) setJournalError(tr("Could not load saved tasks. ") + String(failure))
    } finally {
      if (version === journalLoadVersion.current) setJournalLoading(false)
    }
  }

  function retryJournal() {
    if (journalLoading) return
    if (journalReady.current) void persistJournal().catch(() => {})
    else void restoreJournal()
  }

  function refreshLibrary({ force = true }: { force?: boolean } = {}): Promise<void> {
    if (libraryRefreshInFlight.current) {
      if (force) {
        loadingVersion.current++
        libraryRefreshQueued.current = true
      }
      return libraryRefreshInFlight.current
    }
    const refresh = Promise.resolve().then(async () => {
      try {
        do {
          libraryRefreshQueued.current = false
          const version = ++loadingVersion.current
          const stateVersion = articleStateChanges.current.version
          setLibraryError("")
          try {
            const result = await listArticles()
            if (version === loadingVersion.current) setLibrary({
              ...result, articles: articleStateChanges.current.reconcile(result.articles, stateVersion),
            })
          } catch (error) {
            if (version === loadingVersion.current) setLibraryError(String(error))
          }
        } while (libraryRefreshQueued.current)
      } finally {
        libraryRefreshInFlight.current = null
      }
    })
    libraryRefreshInFlight.current = refresh
    return refresh
  }

  function chooseLocal(paths: string[]) {
    cancelPendingPaste()
    if (paths.length !== 1) {
      setInputError(tr("Import one subtitle file at a time"))
      return
    }
    if (!subtitleExtension.test(paths[0])) {
      setInputError(tr("Choose an SRT, VTT, or JSON subtitle file"))
      return
    }
    cancelPendingStart()
    inputVersion.current++
    draft.current = paths[0]
    setLocalPath(paths[0])
    setSource("")
    setInputError("")
    setScreen("create")
  }

  useEffect(() => { void refreshLibrary({ force: false }) }, [])
  useEffect(() => {
    const refreshOnResume = () => {
      if (document.visibilityState === "hidden") return
      if (screen !== "create" && screen !== "library") return
      if (jobsRef.current.some(task => task.job.status === "running" || task.job.status === "cancelling")) return
      const now = Date.now()
      if (now - lastFocusRefresh.current < 3000) return
      lastFocusRefresh.current = now
      void refreshLibrary({ force: false })
      if (screen === "create") setStorageVersion(current => current + 1)
    }
    window.addEventListener("focus", refreshOnResume)
    document.addEventListener("visibilitychange", refreshOnResume)
    return () => {
      window.removeEventListener("focus", refreshOnResume)
      document.removeEventListener("visibilitychange", refreshOnResume)
    }
  }, [screen])
  useEffect(() => {
    void restoreJournal()
    return () => { journalLoadVersion.current++ }
  }, [])
  useEffect(() => {
    if (!completionNotice.length) return
    const timeout = window.setTimeout(() => setCompletionNotice([]), 12_000)
    return () => window.clearTimeout(timeout)
  }, [completionNotice])
  useEffect(() => {
    if (!appNotice) return
    const timeout = window.setTimeout(() => setAppNotice(""), 10_000)
    return () => window.clearTimeout(timeout)
  }, [appNotice])
  useLayoutEffect(() => {
    const viewport = homeViewport.current ?? workspace.current
    if (viewport) viewport.scrollTop = returnScroll.current ?? 0
    if (libraryWorkspace && shelfViewport.current) {
      shelfViewport.current.scrollTop = shelfScroll.current
      if (screen === "library" && shelfReturnFocus.current) {
        const selected = shelfViewport.current.querySelector<HTMLButtonElement>(
          `[data-article-id="${CSS.escape(shelfReturnFocus.current)}"] .shelf-article-link`,
        )
        ;(selected ?? workspace.current?.querySelector<HTMLInputElement>(".shelf-search input"))?.focus({ preventScroll: true })
        shelfReturnFocus.current = undefined
      }
    }
    returnScroll.current = undefined
  }, [screen])

  useLayoutEffect(() => {
    const breakpoint = window.matchMedia("(min-width: 960px)")
    const chatBreakpoint = window.matchMedia("(min-width: 1240px)")
    const update = () => setWideReader(breakpoint.matches)
    const updateChat = () => setWideChat(chatBreakpoint.matches)
    update()
    updateChat()
    breakpoint.addEventListener("change", update)
    chatBreakpoint.addEventListener("change", updateChat)
    return () => {
      breakpoint.removeEventListener("change", update)
      chatBreakpoint.removeEventListener("change", updateChat)
    }
  }, [])

  useLayoutEffect(() => {
    if (!readerFocusModeActive && shelfViewport.current?.clientWidth)
      shelfViewport.current.scrollTop = shelfScroll.current
  }, [readerFocusModeActive, wideReader, wideChat, chatOpen])

  useLayoutEffect(() => {
    const id = shelfRevealArticle.current
    const list = shelfViewport.current
    if (screen !== "reader" || !libraryWorkspace || !id || !list?.clientWidth) return
    const row = list.querySelector(`[data-article-id="${CSS.escape(id)}"]`)
    if (!row) return
    row.scrollIntoView({ block: "nearest" })
    shelfScroll.current = list.scrollTop
    shelfRevealArticle.current = undefined
  }, [screen, article?.id, library, libraryWorkspace, readerFocusModeActive, wideReader, wideChat, chatOpen])

  function rememberShelfScroll() {
    const list = shelfViewport.current
    if (list?.clientWidth) shelfScroll.current = list.scrollTop
  }

  function changeChatOpen(open: boolean) {
    rememberShelfScroll()
    setChatOpen(open)
  }

  function resizeChatPanel(width: number) {
    const next = clampChatPanelWidth(width)
    setChatPanelWidth(next)
    try { localStorage.setItem(chatPanelWidthKey, String(next)) } catch { /* Keep the window preference in memory. */ }
  }

  function toggleReaderFocusMode() {
    if (!focusModeAvailable) return
    rememberShelfScroll()
    setReaderFocusMode(value => !value)
  }

  function exitReaderFocusMode() {
    setReaderFocusMode(false)
    focusModeButton.current?.focus({ preventScroll: true })
  }

  const resolvedAppTheme = resolveTheme(themeMode, systemDark)
  const effectiveReaderTheme = resolveEffectiveReaderTheme(reading.theme, resolvedAppTheme)
  const activeReaderTheme = readerTheme ?? effectiveReaderTheme
  const resolvedActiveTheme = screen === "reader"
    ? (activeReaderTheme === "dark" ? "dark" : "light")
    : resolvedAppTheme
  const activeReaderTone = screen === "reader" && activeReaderTheme === "sepia" ? "sepia" : ""
  useLayoutEffect(() => {
    const system = window.matchMedia("(prefers-color-scheme: dark)")
    const handleSystemChange = () => setSystemDark(system.matches)
    handleSystemChange()
    system.addEventListener("change", handleSystemChange)
    return () => system.removeEventListener("change", handleSystemChange)
  }, [])
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = resolvedActiveTheme
    if (activeReaderTone) document.documentElement.dataset.readerTone = activeReaderTone
    else delete document.documentElement.dataset.readerTone
  }, [resolvedActiveTheme, activeReaderTone])

  useEffect(() => {
    if (!preferencesReady) return
    let active = true
    for (const provider of providers) {
      const store = (result: { status?: ToolStatus; error?: string }) => {
        if (active) setToolChecks(current => ({
          ...current, [provider]: { preferences, tokenVersion: apiTokenVersion, ...result },
        }))
      }
      checkTool(provider, provider === "api" ? "" : preferences.paths[provider] ?? "").then(
        status => store({ status }), error => store({ error: String(error) }),
      )
    }
    return () => { active = false }
  }, [preferences, preferencesReady, apiTokenVersion])

  const chatToolCheck = toolChecks[chatProvider]
  const chatToolDetected = chatToolCheck?.preferences === preferences && Boolean(chatToolCheck.status?.executable)
  useEffect(() => {
    if (!chatOpen || !chatToolDetected || chatProvider === "api") return
    let active = true
    listCliModels(chatProvider, chatExecutable).then(
      catalog => {
        if (active && catalog.models.length) setChatCatalog({ provider: chatProvider, executable: chatExecutable, catalog })
      },
      () => { /* The picker can still use the CLI default or a manually entered model. */ },
    )
    return () => { active = false }
  }, [chatOpen, chatProvider, chatExecutable, chatToolDetected])

  useEffect(() => {
    if (!isTauri() || (screen !== "create" && screen !== "library")) return
    let active = true
    let unlisten: (() => void) | undefined
    getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (!active) return
      if (payload.type === "enter") setDragging(payload.paths.length > 0)
      if (payload.type === "drop") {
        setDragging(false)
        chooseLocal(payload.paths)
      }
      if (payload.type === "leave") setDragging(false)
    }).then(cleanup => {
      if (active) unlisten = cleanup
      else cleanup()
    }).catch(error => {
      if (active) console.error(tr("LinkRead file drop:"), error)
    })
    return () => {
      active = false
      unlisten?.()
    }
  }, [screen])

  async function showSettings(target?: SettingsTarget) {
    if (screen === "settings") {
      if (target) setSettingsTarget({ tab: target, nonce: ++settingsTargetNonce.current })
      return
    }
    const isCurrent = beginNavigation()
    if (screen === "reader") await flushReadingPositions()
    if (!isCurrent()) return
    rememberShelfScroll()
    setPreviousScreen(screen)
    setSettingsTarget(target ? { tab: target, nonce: ++settingsTargetNonce.current } : undefined)
    setDragging(false)
    setScreen("settings")
  }

  function handleStorageChanged(result: LibrarySwitchResult) {
    articleChat.reset()
    setChatOpen(false)
    setArticle(undefined)
    setPendingCue(undefined)
    setLibrary(undefined)
    setDetailsArticle(undefined)
    setExportArticle(undefined)
    setCompletionNotice([])
    setDetailsRevisions({})
    setPreviousScreen(current => current === "reader" ? "library" : current)
    setStorageVersion(current => current + 1)
    setAppNotice(storageSwitchNotice(result))
    void refreshLibrary()
  }

  function configure(next: Preferences): Promise<void> {
    return enqueuePreferencesWrite(async () => {
      if (isTauri()) {
        await persistNativeEnvelope({
          preferences: next,
          language: languageRef.current,
          theme: themeModeRef.current,
          reading: readingRef.current,
          updates: updatePreferencesRef.current,
        })
      } else {
        localStorage.setItem(storageKey, JSON.stringify(next))
      }
      if (JSON.stringify(next.youtubeCookies) !== JSON.stringify(preferencesRef.current.youtubeCookies)) {
        clearSubtitleDownloadErrors()
        setYoutubePrompt(undefined)
        if (source.trim()) forgetSourceReadiness(source.trim())
      }
      preferencesRef.current = next
      setPreferences(next)
    })
  }

  function goToLibrary() {
    runWithLeaveGuard(() => {
      const isCurrent = beginNavigation()
      function openShelf() {
        if (!isCurrent()) return
        if (screen === "create") {
          shelfScroll.current = 0
          setShelfSearch("")
        }
        setDragging(false)
        setScreen("library")
        void refreshLibrary({ force: false })
      }
      if (screen === "reader") {
        rememberShelfScroll()
        void flushReadingPositions().then(openShelf)
      } else openShelf()
    })
  }

  function setLink(value: string) {
    cancelPendingStart()
    cancelPendingPaste()
    inputVersion.current++
    draft.current = value
    setSource(value)
    setLocalPath(null)
    setInputError("")
  }

  async function pick() {
    if (picking.current) return
    cancelPendingPaste()
    const input = inputVersion.current, navigation = navigationVersion.current
    const current = () => inputVersion.current === input && navigationVersion.current === navigation
    setInputError("")
    picking.current = true
    try {
      const selected = await pickSubtitle()
      if (selected && current()) chooseLocal([selected])
    } catch (error) {
      if (current()) setInputError(String(error))
    } finally {
      picking.current = false
    }
  }

  async function paste({ clipboard, start, end }: ComposerPaste) {
    cancelPendingStart()
    inputVersion.current++
    const request = Symbol("subtitle paste")
    pasteRequest.current = request
    const current = () => pasteRequest.current === request
    setPasting(true)
    setInputError("")
    try {
      const files = clipboard ? Array.from(clipboard.files).slice(0, 2) : []
      let text = clipboard?.getData("text/plain") || ""
      let paths: string[] = []
      // Finder file copies may appear in WebKit as a plain filename or empty
      // paste data. In either case read the native file URLs on explicit paste.
      if (!clipboard || (nativePaste && !files.length && (!text
          || (!pastedSubtitlePath(text) && subtitleExtension.test(text.trim()))))) {
        const native = await readSubtitleClipboard()
        if (!current()) return
        paths = native.paths
        text = native.text || text
      }
      if (paths.length > 1 || files.length > 1) throw new Error(tr("Import one subtitle file at a time"))
      if (paths.length || (!files.length && pastedSubtitlePath(text))) {
        const path = await resolveSubtitlePath(paths[0] ?? text.trim())
        if (current()) chooseLocal([path])
        return
      }
      if (files.length) {
        const file = files[0]
        if (!subtitleExtension.test(file.name)) throw new Error(tr("Choose an SRT, VTT, or JSON subtitle file"))
        if (file.size > maxSubtitleBytes) throw new Error(tr("Pasted subtitles exceed 16 MB"))
        const contents = await file.arrayBuffer()
        if (!current()) return
        try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(contents) }
        catch { throw new Error(tr("Could not read the subtitle file. Use UTF-8 encoding.")) }
        const path = await savePastedSubtitle(file.name, text)
        if (current()) chooseLocal([path])
        return
      }
      if (text.length > maxSubtitleBytes) throw new Error(tr("Pasted subtitles exceed 16 MB"))
      const format = pastedSubtitleFormat(text)
      if (format) {
        const path = await savePastedSubtitle(tr("Pasted subtitles") + "." + format, text)
        if (current()) chooseLocal([path])
        return
      }
      if (!text) return
      try { setLink(normalizeVideoLink(text)) }
      catch {
        if (/[\r\n]/.test(text.trim())) {
          setInputError(tr("Paste a supported link or subtitles with timestamps."))
        } else if (!localPath) {
          setLink(source.slice(0, start) + text.trim() + source.slice(end))
        }
      }
    } catch (error) {
      if (current()) setInputError(error instanceof Error ? error.message : String(error))
    } finally {
      if (current()) cancelPendingPaste()
    }
  }

  function updateTask(id: string, update: (job: Job) => Job) {
    if (!jobsRef.current.some(task => task.id === id)) return
    const time = taskTimes.current.get(id)
    if (time) taskTimes.current.set(id, { ...time, updatedAt: Date.now() })
    changeJobs(current => current.map(task =>
      task.id === id ? { ...task, job: update(task.job) } : task,
    ))
  }

  /** Capture source and settings on submission; run jobs one at a time. */
  function enqueueTask(spec: ActiveGeneration, replaceId?: string) {
    if (!journalReady.current) throw new Error(tr("Restore task records before starting generation"))
    const id = crypto.getRandomValues(new Uint32Array(4)).join("-")
    const inputs = new Map(taskInputs.current), times = new Map(taskTimes.current)
    if (replaceId) { inputs.delete(replaceId); times.delete(replaceId) }
    inputs.set(id, spec)
    times.set(id, { createdAt: Date.now(), updatedAt: Date.now() })
    const next: TaskJob[] = [
      ...jobsRef.current.filter(task => task.id !== replaceId),
      { id, job: { ...spec.identity, previewId: spec.previewId, status: "queued", message: tr("Waiting for the previous task") } },
    ]
    // Refuse an oversized queue before mutating state; never silently discard older work.
    journalSnapshot(next, inputs, times)
    taskInputs.current = inputs
    taskTimes.current = times
    changeJobs(next)
    let releaseSettings: (() => void) | undefined
    taskQueue.current.enqueue({
      id,
      beforeStart: async () => {
        try { await persistJournal() } catch (failure) {
          throw { message: tr("Could not start because recovery information could not be saved. ") + String(failure),
            code: "task_journal", stage: null, retryable: true, action: "retry" }
        }
        releaseSettings = await settingsGate.current.admit(spec)
      },
      onStart: () => {
        requestId.current = id
        updateTask(id, () => ({
          ...spec.identity, previewId: spec.previewId, status: "running", step: 0,
          message: spec.previewId ? tr("Checking saved subtitles and work…") : tr("Reading subtitles…"), percent: 0,
          activity: recordProgress(undefined, { stage: "source", message: tr("Checking saved work"), completed: null, total: null }),
        }))
      },
      run: () => generateArticle(spec.input, spec.provider, spec.executable,
        event => {
          spec.identity = mergeArticleMetadata(spec.identity, event.metadata)
          if (event.previewId) spec.previewId = event.previewId
          updateTask(id, job => updateJob(job, event) ?? job)
        }, () => releaseSettings?.(), id, spec.localFile, spec.replace, spec.baseUrl, spec.model, spec.asr, spec.previewId, spec.pageLanguage, spec.youtubeCookies, spec.reasoningEffort),
      onSuccess: generated => {
        if (!spec.localFile) forgetSourceReadiness(spec.input)
        updateTask(id, () => ({ status: "done", article: generated }))
        taskInputs.current.delete(id)
        taskTimes.current.delete(id)
        setCompletedArticleIds(current => rememberCompletedArticle(current, generated.id))
        setCompletionNotice(current => [generated, ...current.filter(item => item.id !== generated.id)].slice(0, 5))
        void refreshLibrary()
      },
      onFailure: error => {
        const failure = normalizeGenerationFailure(error)
        if (!spec.localFile) {
          rememberSourceFailure(spec.input, failure)
          const prompt = failureToYoutubePrompt(
            spec.input,
            sourcePlatform(spec.input) === "youtube",
            hasYoutubeCookiesConfigured(spec.youtubeCookies),
            preferencesRef.current.asr.enabled,
            failure,
          )
          if (prompt) setYoutubePrompt(prompt)
        }
        if (failure.code !== "cancelled") markUnreviewed(id)
        updateTask(id, current => ({
          ...spec.identity,
          ...(current.status === "done" ? {} : current),
          status: failure.code === "cancelled" ? "cancelled" : "error",
          previewId: spec.previewId, message: failure.message, failure,
        }))
      },
      onFinish: () => {
        releaseSettings?.()
        if (requestId.current === id) requestId.current = null
      },
    })
  }

  async function start(overrideDownloaded?: DownloadedSubtitles) {
    if (submitting.current || pasteRequest.current) return
    const localFile = overrideDownloaded ? false : localPath !== null
    const input = overrideDownloaded ? overrideDownloaded.source : (localPath ?? source.trim())
    if (!input) return
    const downloaded = overrideDownloaded
      ?? (!localFile && subtitleDownload.downloaded && subtitleDownload.source === input ? subtitleDownload.downloaded : undefined)
    const version = inputVersion.current, navigation = navigationVersion.current
    const submission = Symbol("source submission")
    startSubmission.current = submission
    const current = () => startSubmission.current === submission
      && inputVersion.current === version && navigationVersion.current === navigation
    submitting.current = true
    try {
      // An active task may publish its archive while the native lookup is in
      // flight. Recheck after a task transition before deciding to create work.
      const taskState = () => jobsRef.current.map(task => `${task.id}:${task.job.status}`).join("|")
      let checked: Awaited<ReturnType<typeof checkDuplicate>> | undefined
      for (let attempt = 0; attempt < 3; attempt++) {
        const before = taskState()
        const result = await checkDuplicate(input, localFile, downloaded?.previewId)
        if (!current()) return
        if (before === taskState()) { checked = result; break }
      }
      if (!checked) { setInputError(tr("Tasks are updating. Try again shortly.")); return }
      // Finding saved work comes before model, ASR and source-readiness checks.
      // A protected/unavailable source can still have a perfectly readable archive.
      if (checked.article) { setInputError(""); await read(checked.article); return }
      const inQueue = matchingTask(checked.key)
      if (inQueue) { setInputError(""); openTasks(inQueue.id); return }
      if (!journalReady.current) { setInputError(journalLoading ? tr("Restoring task records…") : tr("Retry loading saved tasks first")); return }
      if (!localFile && !downloaded && sourceReadiness.blocked) {
        setInputError(tr("This source is unavailable. Import subtitles, view the source, or run the check again.")); return
      }
      const isYoutube = !localFile && sourcePlatform(input) === "youtube"
      const hasCookies = hasYoutubeCookiesConfigured(preferences.youtubeCookies)
      if (!localFile && !downloaded && isYoutube && !hasCookies) {
        const pendingPrompt = resolveYoutubeSubtitlePrompt({
          source: input,
          isYoutube: true,
          cookiesConfigured: false,
          asrEnabled: preferences.asr.enabled,
          code: subtitleDownload.failure?.code ?? sourceReadiness.result?.code,
          status: subtitleDownload.failure ? undefined : sourceReadiness.result?.status,
          message: subtitleDownload.failure?.message ?? sourceReadiness.result?.message,
        })
        if (pendingPrompt) { setYoutubePrompt(pendingPrompt); return }
      }
      if (!localFile && !downloaded && sourceReadiness.result?.status === "needs_asr" && !preferences.asr.enabled) { void showSettings("asr"); return }
      if (toolWarning) { void showSettings("ai"); return }
      enqueueTask({
        ...taskSettingsForGeneration(preferences, { isYoutube, pageLanguage: language.pageLanguage }),
        input,
        localFile,
        sourceKey: checked.key,
        replace: false,
        previewId: downloaded?.previewId,
        youtubeCookies: preferences.youtubeCookies ? { ...preferences.youtubeCookies } : undefined,
        identity: {
          ...(linkPreview.status === "ready" && linkPreview.source === input ? linkPreview.metadata : {}),
          ...(downloaded ? downloaded.metadata : {}),
          title: localFile ? input.split("/").pop()?.replace(subtitleExtension, "")
            : downloaded?.metadata.title
            || (linkPreview.status === "ready" && linkPreview.source === input ? linkPreview.metadata.title : undefined),
          platform: localFile ? "local" : downloaded?.metadata.platform ?? sourcePlatform(input),
        },
      })
      if (downloaded) forgetSubtitleDownload(input)
      // Do not discard a new draft if the user typed while duplicate lookup was running.
      if (draft.current === input || (overrideDownloaded && draft.current.trim() === input)) {
        inputVersion.current++
        draft.current = ""
        setSource("")
        setLocalPath(null)
      }
      if (overrideDownloaded) {
        setStandaloneDownload(undefined)
        setScreen("create")
      }
      setInputError("")
    } catch (failure) {
      if (current()) setInputError(String(failure))
    } finally {
      if (startSubmission.current === submission) {
        startSubmission.current = undefined
        submitting.current = false
      }
    }
  }

  async function cancel(id: string) {
    if (taskQueue.current.cancelWaiting(id)) {
      updateTask(id, current => ({
        ...taskInputs.current.get(id)?.identity,
        ...(current.status === "done" ? {} : current),
        status: "cancelled",
        message: tr("Removed from queue"),
      }))
      return
    }
    if (requestId.current !== id) return
    updateTask(id, job => job.status === "running"
      ? { ...job, status: "cancelling", message: tr("Cancelling…") } : job)
    try {
      await cancelGeneration(id)
    } catch (error) {
      if (requestId.current === id) {
        updateTask(id, job => job.status === "cancelling"
          ? { ...job, status: "running", message: String(error) } : job)
      }
    }
  }

  async function removeJob(id: string) {
    if (requestId.current === id || taskQueue.current.activeId === id) return
    if (!journalReady.current) throw new Error(tr("Restore task records first"))
    // Removing a failed/cancelled/interrupted task record preserves reusable
    // stage caches, previews and paid ASR results. Persist before mutating UI.
    try {
      await journalWriter.current.write(journalSnapshot(jobsRef.current.filter(task => task.id !== id)))
    } catch (failure) {
      setJournalError(tr("Could not save task records. ") + String(failure))
      throw new Error(tr("Could not remove task. The saved records are still available. ") + String(failure))
    }
    if (requestId.current === id || taskQueue.current.activeId === id) return
    taskQueue.current.cancelWaiting(id)
    taskInputs.current.delete(id)
    taskTimes.current.delete(id)
    changeJobs(current => current.filter(task => task.id !== id))
    setReviewedTasks(current => current.includes(id) ? saveReviewedTasks(current.filter(value => value !== id)) : current)
  }

  async function clearReviewed(ids: string[]) {
    if (!journalReady.current) throw new Error(tr("Restore task records first"))
    const eligible = new Set(reviewedTerminalTaskIds(jobsRef.current, reviewedTasksRef.current))
    const selected = new Set(ids.filter(id => eligible.has(id)))
    if (!selected.size) return
    try {
      await journalWriter.current.write(journalSnapshot(jobsRef.current.filter(task => !selected.has(task.id))))
    } catch (failure) {
      setJournalError(tr("Could not save task records. ") + String(failure))
      throw new Error(tr("Could not clear tasks. The saved records are still available. ") + String(failure))
    }
    const stillEligible = new Set(reviewedTerminalTaskIds(jobsRef.current, reviewedTasksRef.current))
    const removed = new Set([...selected].filter(id => stillEligible.has(id)))
    for (const id of removed) { taskInputs.current.delete(id); taskTimes.current.delete(id) }
    changeJobs(current => current.filter(task => !removed.has(task.id)))
    setReviewedTasks(current => saveReviewedTasks(current.filter(id => !removed.has(id))))
  }

  async function removeArticle(id: string) {
    const existing = library?.articles.find(item => item.id === id)
      ?? (existingArticle?.id === id ? existingArticle : undefined)
    await deleteArticle(id, existing?.readingKey)
    articleChat.forget(id)
    if (existing?.sourceUrl) forgetSubtitleDownload(existing.sourceUrl)
    setCompletionNotice(current => current.filter(item => item.id !== id))
    changeJobs(current => current.filter(task =>
      task.job.status !== "done" || task.job.article.id !== id))
    setLibrary(current => current
      ? { ...current, articles: current.articles.filter(item => item.id !== id) } : current)
    await refreshLibrary()
  }

  function changeArticleState(id: string, patch: ArticleStatePatch) {
    return articleStateWrites.current.run(id, async () => {
      const state = await updateArticleState(id, patch)
      articleStateChanges.current.record(id, state)
      setLibrary(current => current ? {
        ...current, articles: current.articles.map(item => withArticleState(item, id, state)),
      } : current)
      setArticle(current => current ? withArticleState(current, id, state) : current)
      changeJobs(current => current.map(task => task.job.status === "done"
        ? { ...task, job: { ...task.job, article: withArticleState(task.job.article, id, state) } } : task))
    })
  }

  async function showArticleDialog(selected: Article, kind: "details" | "export") {
    const isCurrent = beginNavigation()
    if (screen === "reader") await flushReadingPositions()
    if (!isCurrent()) return
    if (kind === "details") setDetailsArticle(selected)
    else setExportArticle(selected)
  }

  function articleDetailsSaved(updated: Article) {
    loadingVersion.current++
    const merged = articleStateChanges.current.reconcile([updated], 0)[0]
    setLibrary(current => current ? { ...current, articles: current.articles.map(item => item.id === merged.id ? merged : item) } : current)
    setArticle(current => current?.id === merged.id ? merged : current)
    setCompletionNotice(current => current.map(item => item.id === merged.id ? merged : item))
    changeJobs(current => current.map(task => task.job.status === "done" && task.job.article.id === merged.id
      ? { ...task, job: { ...task.job, article: merged } } : task))
    setDetailsRevisions(current => ({ ...current, [merged.id]: (current[merged.id] ?? 0) + 1 }))
  }

  async function regenerate(selected: Article) {
    if (submitting.current) return
    if (!journalReady.current) throw new Error(tr("Restore task records on the New Article page first"))
    if (toolWarning) throw new Error(toolWarning + tr(". Open Settings to continue"))
    submitting.current = true
    try {
      const title = selected.hasAnalysis === false ? tr("AI enrichment") : tr("Regenerate")
      const confirmed = await askConfirm({
        title,
        message: tr("{0} “{1}”?\n{2} will process the saved subtitles. Model charges may apply. The existing article is replaced after success.",
          title, selected.title, providerNames[preferences.provider]),
        confirmLabel: title,
      })
      if (!confirmed) return
      const input = await articleTranscriptPath(selected.id)
      const duplicate = await checkDuplicate(input, true)
      if (matchingTask(duplicate.key)) throw new Error(tr("This article is already queued or processing. Open the task center to see it."))
      enqueueTask({
        ...taskSettingsForGeneration(preferences, { isYoutube: false, pageLanguage: language.pageLanguage }),
        input, localFile: true,
        sourceKey: duplicate.key, replace: true,
        identity: selected, replacementArticleId: selected.id,
      })
    } finally {
      submitting.current = false
    }
  }

  async function retry(id: string) {
    if (submitting.current || !journalReady.current) return
    const original = taskInputs.current.get(id)
    const previous = jobsRef.current.find(task => task.id === id)?.job
    if (!original || !previous || !["error", "cancelled", "interrupted"].includes(previous.status)) return
    submitting.current = true
    try {
      const provider = preferences.provider
      const executable = provider === "api" ? "" : (preferences.paths[provider] ?? "")
      const currentTool = await checkTool(provider, executable)
      const unavailable = provider === "api"
        ? !preferences.api.baseUrl || !preferences.api.model
          || (!currentTool.keyAvailable && !isLoopbackBaseUrl(preferences.api.baseUrl))
        : !currentTool.executable || (provider === "claude" && !currentTool.keyAvailable)
      if (unavailable) throw { message: tr("Check the current AI provider settings before continuing."), code: "settings", stage: null, retryable: true, action: "settings" }
      const previewId = previous.status === "done" ? original.previewId : previous.previewId ?? original.previewId
      const duplicate = await checkDuplicate(original.input, original.localFile, previewId)
      const inQueue = duplicate.key !== null && [...taskInputs.current.entries()].some(([key, input]) =>
        key !== id && input.sourceKey === duplicate.key
        && (taskQueue.current.activeId === key || taskQueue.current.waitingIds.includes(key)))
      const replace = duplicate.article !== null || inQueue
      if (replace) {
        const confirmedReplace = await askConfirm({
          title: tr("Regenerate and replace"),
          message: duplicate.article
            ? tr("“{0}” is in your library. Regenerate and replace it?\nThe existing article is replaced after success.", duplicate.article.title)
            : tr("This source already has an active or queued task. Queue another version?\nIt will replace the earlier version after success."),
          confirmLabel: tr("Continue generation"),
        })
        if (!confirmedReplace) return
      }
      const isYoutube = !original.localFile && sourcePlatform(original.input) === "youtube"
      const nextSettings = taskSettingsForGeneration(preferences, { isYoutube, pageLanguage: original.pageLanguage })
      const subtitleLogin = previous.status === "error" && previous.failure?.code === "subtitle_login_required"
        && sourcePlatform(original.input) === "bilibili"
      if (!subtitleLogin && !original.localFile && !previewId && resumeNeedsAsrConfirmation(original.asr, nextSettings.asr)) {
        const confirmedAsr = await askConfirm({
          title: tr("Confirm transcription charges"),
          message: tr("Transcription settings have changed. Sources without usable subtitles may incur additional charges. Continue?"),
          confirmLabel: tr("Continue processing"),
        })
        if (!confirmedAsr) return
      }
      enqueueTask({ ...original, ...nextSettings,
        youtubeCookies: preferences.youtubeCookies ? { ...preferences.youtubeCookies } : undefined,
        sourceKey: duplicate.key, replace, previewId,
      }, id)
    } catch (error) {
      const failure = normalizeGenerationFailure(error)
      markUnreviewed(id)
      updateTask(id, current => current.status === "done" ? current
        : { ...current, status: "error", message: failure.message, failure })
    } finally { submitting.current = false }
  }

  function rememberReadingOrigin(completedArticleId?: string) {
    if (screen === "reader") return
    const scroll = (homeViewport.current ?? workspace.current)?.scrollTop ?? 0
    readingOrigin.current = { screen, scroll, tasks: taskCenterOpen, completedArticleId }
    if (screen === "library") rememberShelfScroll()
  }

  function returnFromReader() {
    const origin = readingOrigin.current
    if (origin.screen === "library") {
      rememberShelfScroll()
      if (!origin.tasks) shelfReturnFocus.current = article?.id
    } else {
      returnScroll.current = origin.scroll
    }
    setReaderFocusMode(false)
    setReaderTheme(undefined)
    setPendingCue(undefined)
    if (origin.screen === "settings") setSettingsTarget(undefined)
    setScreen(origin.screen)
    if (origin.tasks) {
      setTaskCenterFocusId(undefined)
      setTaskCenterCompletedId(origin.completedArticleId)
      setTaskCenterOpen(true)
    }
    if (origin.screen === "library") void refreshLibrary({ force: false })
  }

  async function removeShelfArticle(id: string) {
    if (screen !== "reader" || article?.id !== id) return removeArticle(id)
    const isCurrent = beginNavigation()
    await flushReadingPositions()
    await removeArticle(id)
    if (isCurrent()) returnFromReader()
  }

  function latestCompletion(id: string) {
    const current = jobsRef.current
    for (let index = current.length - 1; index >= 0; index--) {
      const task = current[index]
      if (task.job.status === "done" && task.job.article.id === id) return { id: task.id, article: task.job.article }
    }
  }

  async function read(selected: Article, { cue, positionFlushed = false, fromShelf = false }: ArticleOpenTarget & {
    positionFlushed?: boolean; fromShelf?: boolean
  } = {}) {
    runWithLeaveGuard(() => {
      void (async () => {
        const isCurrent = beginNavigation()
        if (screen === "reader" && !positionFlushed) await flushReadingPositions()
        if (!isCurrent()) return
        const nextArticle = articleStateChanges.current.reconcile([selected], 0)[0]
        const sameReaderArticle = screen === "reader" && article?.id === nextArticle.id
        rememberReadingOrigin(taskCenterOpen ? nextArticle.id : undefined)
        if (fromShelf) {
          shelfRevealArticle.current = undefined
        } else if (!sameReaderArticle) {
          if (screen === "create" || !filterArticles(shelfResults.matching, shelfFilters).some(item => item.id === nextArticle.id)) {
            setShelfSearch("")
            setShelfFilters(defaultShelfFilters)
            shelfScroll.current = 0
          }
          shelfRevealArticle.current = nextArticle.id
        }
        if (fromShelf && readingOrigin.current.tasks)
          readingOrigin.current = { screen: "library", scroll: 0, tasks: false }
        setTaskCenterOpen(false)
        setOpenedCompletion(latestCompletion(nextArticle.id)?.id)
        if (sameReaderArticle) setReaderSession(current => current + 1)
        if (article?.id !== nextArticle.id) setReaderFocusMode(false)
        setStandaloneDownload(undefined)
        setCompletionNotice(current => current.filter(item => item.id !== nextArticle.id))
        setArticle(nextArticle)
        setPendingCue(cue === undefined ? undefined : { id: nextArticle.id, cue })
        setRecentArticles(current => rememberArticle(current, nextArticle.id))
        setDragging(false)
        setScreen("reader")
      })()
    })
  }

  async function openDownloadedPreview(downloaded: DownloadedSubtitles) {
    runWithLeaveGuard(() => {
      void (async () => {
        const isCurrent = beginNavigation()
        if (screen === "reader") await flushReadingPositions()
        if (!isCurrent()) return
        rememberReadingOrigin()
        setReaderFocusMode(false)
        setTaskCenterOpen(false)
        setStandaloneDownload(downloaded)
        setPendingCue(undefined)
        setArticle({
          id: "preview-" + downloaded.previewId,
          previewId: downloaded.previewId,
          title: downloaded.metadata.title || tr("Transcript preview"),
          hasAnalysis: false,
          category: "",
          platform: downloaded.metadata.platform,
          updatedAt: Date.now(),
          sourceUrl: downloaded.metadata.sourceUrl ?? downloaded.source,
          author: downloaded.metadata.author ?? null,
          publishedAt: downloaded.metadata.publishedAt ?? null,
          durationMs: downloaded.metadata.durationMs ?? null,
          thumbnailUrl: downloaded.metadata.thumbnailUrl ?? null,
          readingKey: downloaded.readingKey,
        })
        setDragging(false)
        setScreen("reader")
      })()
    })
  }

  useEffect(() => {
    async function handleShortcut(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.altKey
          || quickOpen || taskCenterOpen || document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return
      if (event.key === "Escape") {
        // Settings and Reader own Escape.
      } else if (event.metaKey || event.ctrlKey) {
        const key = event.key.toLowerCase()
        if (key === "k") {
          if (nativePaste && event.metaKey) return
          event.preventDefault()
          showQuickOpen()
        } else if (event.key === ",") {
          if (nativePaste && event.metaKey) return
          event.preventDefault()
          showSettings()
        } else if (key === "o" && screen !== "settings") {
          if (nativePaste && event.metaKey) return
          event.preventDefault()
          const isCurrent = beginNavigation()
          if (screen === "reader") await flushReadingPositions()
          if (!isCurrent()) return
          setScreen("create")
          void pick()
        } else if (key === "n" && !event.shiftKey) {
          if (nativePaste && event.metaKey) return
          event.preventDefault()
          handleMenu("new-article")
        } else if (event.key === "1" && !event.shiftKey) {
          if (nativePaste && event.metaKey) return
          event.preventDefault()
          navigateTo("create")
        } else if (event.key === "2" && !event.shiftKey) {
          if (nativePaste && event.metaKey) return
          event.preventDefault()
          goToLibrary()
        } else if (key === "t" && event.shiftKey) {
          if (nativePaste && event.metaKey) return
          event.preventDefault()
          showTasks()
        }
      }
    }
    window.addEventListener("keydown", handleShortcut)
    return () => window.removeEventListener("keydown", handleShortcut)
  }, [screen, previousScreen, quickOpen, taskCenterOpen, nativePaste])

  function configurationFor(provider: Provider, modelOverride?: string): ArticleChatConfiguration {
    const check = toolChecks[provider]
    const current = check?.preferences === preferences && check.tokenVersion === apiTokenVersion ? check : undefined
    const { status, error } = current ?? {}
    const cli = provider === "api" ? undefined : preferences.cli?.[provider]
    const model = modelOverride ?? (provider === "api" ? preferences.api.model : cli?.model ?? "")
    const baseUrl = provider === "api" ? preferences.api.baseUrl : ""
    const toolWarning = !preferencesReady ? undefined : error || (provider === "api"
      ? !baseUrl || !model ? tr("Enter the API URL and model in Settings")
        : status && !status.keyAvailable && !isLoopbackBaseUrl(baseUrl) ? tr("Save an API token in Settings") : undefined
      : status && !status.executable ? tr("{0} not found", providerNames[provider])
      : status && !status.keyAvailable ? tr("ANTHROPIC_API_KEY is missing") : undefined)
    return { provider, providerLabel: providerNames[provider], model, baseUrl,
      executable: provider === "api" ? "" : preferences.paths[provider] ?? "",
      reasoningEffort: modelOverride === undefined ? cli?.reasoningEffort : undefined,
      ready: preferencesReady && Boolean(status), toolWarning }
  }
  const defaultChatConfiguration = configurationFor(preferences.provider)
  const toolWarning = defaultChatConfiguration.toolWarning
  const chatConfiguration = chatModelOverride ? configurationFor(chatProvider, chatModelOverride.model) : defaultChatConfiguration
  if (settingsRecovery) chatConfiguration.toolWarning = tr("The last save did not finish. Check your service URLs and keys, then save Settings again.")
  const cliModelCatalog = chatProvider === "api" ? undefined
    : chatCatalog?.provider === chatProvider && chatCatalog.executable === chatExecutable
      ? chatCatalog.catalog : builtinCliCatalog(chatProvider)

  const shelfActions = {
    library, error: libraryError, onRead: read, onRefresh: refreshLibrary,
    onDelete: removeArticle, onRegenerate: regenerate, onStateChange: changeArticleState,
    onEdit: (selected: Article) => { void showArticleDialog(selected, "details") },
    onExportMarkdown: (selected: Article) => { void showArticleDialog(selected, "export") },
  }
  const readerTask = screen === "reader" && article && !article.previewId
    ? jobs.find(task => taskInputs.current.get(task.id)?.replacementArticleId === article.id
      && ["queued", "running", "cancelling"].includes(task.job.status)) : undefined
  const completion = screen === "reader" && article && !article.previewId ? latestCompletion(article.id) : undefined
  const readerUpdate = completion && completion.id !== openedCompletion ? completion.article : undefined
  const suppressedId = screen === "reader" ? readerUpdate?.id : undefined
  const visibleCompletions = completionNotice.filter(item => item.id !== suppressedId)
  const readyArticle = visibleCompletions[0]
  const origin = readingOrigin.current
  const backLabel = origin.tasks ? tr("Tasks") : origin.screen === "create" ? tr("Home") : origin.screen === "settings" ? tr("Settings") : tr("Library")
  const groupedTasks = groupTasks(jobs)
  const unreadTaskIds = unreviewedTaskIds(jobs, reviewedTasks)

  const hasDownloadedSubtitles = !localPath && Boolean(subtitleDownload.downloaded && subtitleDownload.source === source.trim())
  const isYoutubeLink = !localPath && sourcePlatform(source.trim()) === "youtube"
  const youtubeCookiesConfigured = hasYoutubeCookiesConfigured(preferences.youtubeCookies)
  const currentYoutubePrompt = !localPath && !hasDownloadedSubtitles && isYoutubeLink
    ? resolveYoutubeSubtitlePrompt({
        source: source.trim(),
        isYoutube: true,
        cookiesConfigured: youtubeCookiesConfigured,
        asrEnabled: preferences.asr.enabled,
        code: subtitleDownload.failure?.code ?? sourceReadiness.result?.code,
        status: subtitleDownload.failure ? undefined : sourceReadiness.result?.status,
        message: subtitleDownload.failure?.message ?? sourceReadiness.result?.message,
      })
    : undefined
  const sourceNeedsYoutubeCookies = currentYoutubePrompt?.kind === "configure_cookies"
    || currentYoutubePrompt?.kind === "fix_cookies"
  const sourceNeedsAsr = !hasDownloadedSubtitles && !sourceNeedsYoutubeCookies
    && sourceReadiness.result?.status === "needs_asr" && !preferences.asr.enabled

  const activeTasks = activeTaskCount(jobs)
  const menuModalOpen = Boolean(
    update.dialogOpen || detailsArticle || exportArticle || pendingConfirm || closeConfirmOpen
    || youtubePrompt || quickOpen || taskCenterOpen,
  )
  const menuUpdateStatus = menuStatusForUpdate(update.status)
  const menuUpdatePhase = menuUpdateStatus.phase
  const menuUpdateVersion = menuUpdateStatus.version ?? null
  const menuUpdatePercent = menuUpdateStatus.percent ?? null

  useEffect(() => {
    if (!isTauri()) return
    void syncMenuContext({
      inReader: screen === "reader",
      modalOpen: menuModalOpen,
      activeTasks,
      update: {
        phase: menuUpdatePhase,
        version: menuUpdateVersion,
        percent: menuUpdatePercent,
      },
    }).catch(() => {})
  }, [screen, menuModalOpen, activeTasks, menuUpdatePhase, menuUpdateVersion, menuUpdatePercent])

  const home = screen === "create"
  const sidebarAvailable = home || (libraryWorkspace && !readerFocusModeActive)
  const personalMenu: PersonalMenuProps = {
    counts: library ? shelfCounts(library.articles, false) : undefined,
    version: update.currentVersion,
    theme: themeMode,
    onTheme: next => { if (next !== themeMode) void changeTheme(next).catch(() => {}) },
    onSettings: target => { void showSettings(target) },
    onOpenLibrary: isTauri() ? () => {
      void openLibraryFolder().catch(() => setAppNotice(tr("Could not open the library folder")))
    } : undefined,
    onUpdateAction: isTauri() ? () => update.check(true) : undefined,
    updateAvailable: update.status.kind === "available" || update.status.kind === "ready",
  }
  const reader = screen === "reader" && article && <Reader key={`${article.id}:${readerSession}`} article={article} onBack={returnFromReader} backLabel={backLabel}
    openCue={pendingCue?.id === article.id ? pendingCue.cue : undefined}
    onOpenCueHandled={() => setPendingCue(current => current === pendingCue ? undefined : current)}
    onRegenerate={regenerate} onDelete={removeArticle} onStateChange={changeArticleState}
    standalonePreview={standaloneDownload && article.previewId === standaloneDownload.previewId
      ? { onGenerate: () => { void start(standaloneDownload) } } : undefined}
    onNavigationStart={beginNavigation}
    onThemeChange={setReaderTheme}
    reading={reading}
    effectiveTheme={effectiveReaderTheme}
    onReadingChange={patch => { void changeReading(patch).catch(() => {}) }}
    onOpenReadingSettings={() => void showSettings("reading")}
    chat={!article.previewId ? {
      open: chatOpen, width: chatPanelWidth, configuration: chatConfiguration,
      defaultConfiguration: defaultChatConfiguration,
      providerChoices: [...cliTools.map(tool => tool.id), "api" as const].map(provider => configurationFor(provider)),
      cliModelCatalog, modelOverride: chatModelOverride,
      onChangeModelOverride: override => {
        setChatModelOverride(override)
        saveArticleChatOverride(override)
      },
      session: articleChatSession(articleChat.articleChats, article.id),
      answerMode: chatAnswerMode, useCliTools: chatUseCliTools,
      onChangeAnswerMode: mode => {
        setChatAnswerMode(mode)
        saveArticleChatMode(mode)
      },
      onToggleUseCliTools: () => {
        const enabled = !chatUseCliTools
        setChatUseCliTools(enabled)
        saveArticleChatUseCliTools(enabled)
      },
      onOpenChange: changeChatOpen, onResize: resizeChatPanel,
      onDraft: text => articleChat.draft(article.id, text),
      onAttach: (context, text) => articleChat.attach(article.id, context, text),
      onAsk: (question, context) => articleChat.ask(article.id, question, context, chatConfiguration, chatAnswerMode, chatUseCliTools),
      onStop: requestId => articleChat.stop(article.id, requestId),
      onClear: () => articleChat.clear(article.id),
      onReload: () => { void loadArticleChat(article.id, true) },
      onOpenAiSettings: () => { void showSettings("ai") },
    } : undefined}
    onToggleFocusMode={focusModeAvailable ? toggleReaderFocusMode : undefined}
    onExitFocusMode={readerFocusModeActive ? exitReaderFocusMode : undefined}
    toolbarSlots={{ leading: readerLeadingSlot, center: readerCenterSlot, actions: readerActionsSlot }}
    youtubeCookies={preferences.youtubeCookies}
    onViewRegeneration={readerTask ? () => openTasks(readerTask.id) : undefined}
    onOpenUpdated={readerUpdate ? () => void read(readerUpdate, { positionFlushed: true }) : undefined}
    onEdit={shelfActions.onEdit} onExportMarkdown={shelfActions.onExportMarkdown} detailsRevision={detailsRevisions[article.id]} />

  return (
    <div className="app-shell" data-chat-open={Boolean(chatArticleId)}>
      <TitleBar
        screen={screen}
        taskCount={activeTasks}
        unreadTasks={unreadTaskIds.length}
        sidebarAvailable={sidebarAvailable}
        personalMenu={screen !== "settings" && <PersonalMenu key={screen} compact {...personalMenu} />}
        updateStatus={update.status}
        onUpdateAction={update.openDialog}
        onNavigate={next => {
          if (next === "library") goToLibrary()
          else navigateTo("create")
        }}
        settingsBackLabel={tr(previousScreen === "reader" ? "Reader" : previousScreen === "library" ? "Library" : "Home")}
        onBackFromSettings={() => navigateTo(previousScreen)}
        onTasks={showTasks}
        onQuickOpen={showQuickOpen}
        readerLeadingRef={setReaderLeadingSlot}
        readerCenterRef={setReaderCenterSlot}
        readerActionsRef={setReaderActionsSlot}
        focusMode={libraryWorkspace && screen === "reader" ? {
          enabled: readerFocusModeActive,
          toggle: toggleReaderFocusMode,
          buttonRef: focusModeButton,
        } : undefined}
      />
      <main ref={workspace} className={home ? "workspace workspace-home" : screen === "reader" || libraryWorkspace ? "workspace workspace-reader" : "workspace"}>
        {home || libraryWorkspace ? (
          <div className="library-workspace" data-home={home} data-reading={screen === "reader"} data-panes-hidden={readerFocusModeActive}
            data-chat-open={Boolean(chatArticleId)}
            style={{ "--library-list-width": `${libraryListWidth}px` } as CSSProperties}>
            {sidebarAvailable && <LibraryNavigation matching={shelfResults.matching} home={home} onHome={() => navigateTo("create")} onCreate={() => openNewArticle()}
              filters={home ? defaultShelfFilters : shelfFilters}
              onFilters={filters => {
                setShelfFilters(filters)
                if (home) goToLibrary()
              }}
              footer={<PersonalMenu key={screen} {...personalMenu} />} />}
            {home && <div className="home-viewport" ref={homeViewport}>
                <Home {...shelfActions} linkPreview={linkPreview} source={source} setSource={setLink} localPath={localPath}
                  nativePaste={nativePaste} pasting={pasting} onPaste={paste}
                  onPick={pick} onClear={() => setLink("")} onStart={() => void start()} busy={busy} jobs={jobs}
                  reviewedTaskIds={reviewedTasks} onDismissTaskFailure={id => markReviewed([id])}
                  onCancel={cancel} onRetry={retry} onRemove={removeJob} toolWarning={toolWarning}
                  preferencesReady={preferencesReady} inputError={inputError}
                  journalLoading={journalLoading} journalError={journalError} onRetryJournal={retryJournal}
                  onTasks={showTasks} taskSummary={{ queued: groupedTasks.queued.length, attention: groupedTasks.attention.length, unread: unreadTaskIds.length }} resume={resume}
                  existingArticle={existingArticle} existingTask={Boolean(existingTask)}
                  onViewExistingTask={() => openTasks(existingTask?.id)}
                  sourceBlocked={!hasDownloadedSubtitles && sourceReadiness.blocked}
                  sourceNeedsYoutubeCookies={sourceNeedsYoutubeCookies}
                  sourceNeedsAsr={sourceNeedsAsr}
                  youtubeCookiesConfigured={youtubeCookiesConfigured}
                  asrEnabled={preferences.asr.enabled}
                  focusComposerNonce={focusComposerNonce}
                  sourceReadiness={sourceReadiness.eligible ? <SourceReadinessPanel state={sourceReadiness}
                    subtitleDownload={subtitleDownload} isYoutube={isYoutubeLink}
                    youtubeCookiesConfigured={youtubeCookiesConfigured}
                    onPreviewDownloaded={downloaded => { void openDownloadedPreview(downloaded) }}
                    onExportDownloaded={async (previewId, format: SubtitleExportFormat) => { await exportSubtitles(previewId, format, true) }}
                    onYoutubeSettings={() => void showSettings("youtube")}
                    onImport={pick} onOpenSource={() => { void openVideo(sourceReadiness.source).catch(error => setInputError(String(error))) }}
                    onSettings={() => void showSettings("asr")} asrEnabled={preferences.asr.enabled} /> : undefined}
                  onSettings={target => void showSettings(target ?? "ai")} onLibrary={goToLibrary} dragging={dragging} />
            </div>}
            {libraryWorkspace && <Bookshelf {...shelfActions} {...shelfResults} search={shelfSearch} onSearch={setShelfSearch} filters={shelfFilters}
              selectedId={screen === "reader" ? article?.id : undefined} scrollRef={shelfViewport}
              onScroll={rememberShelfScroll} onDelete={removeShelfArticle}
              onRead={(selected, target) => {
                if (screen !== "reader" || selected.id !== article?.id || target?.cue !== undefined) void read(selected, { ...target, fromShelf: true })
              }}
              onFilters={setShelfFilters} onCreate={() => openNewArticle()} />}
            {reader && <LibrarySplitter width={libraryListWidth} onResize={setLibraryListWidth} />}
            {reader}
          </div>
        ) : reader}
        {screen === "settings" && (
          <Settings preferences={preferences} onSave={configure} leaveGuard={settingsLeaveGuard} target={settingsTarget?.tab} targetNonce={settingsTarget?.nonce}
            language={language} onLanguageChange={changeLanguage} languageError={languageError}
            theme={themeMode} onThemeChange={changeTheme} resolvedAppTheme={resolvedAppTheme}
            reading={reading} onReadingChange={changeReading}
            updatePreferences={updatePreferences} onUpdatePreferencesChange={changeUpdatePreferences}
            updates={update}
            updateInstallBlocker={busy || submitting.current ? "tasks" : journalLoading ? "journal" : undefined}
            unifiedHeader
            busy={busy} storageVersion={storageVersion}
            onStorageChanged={handleStorageChanged} onSyncRefresh={refreshLibrary}
            onTokenChanged={() => setApiTokenVersion(current => current + 1)}
            settingsGate={settingsGate.current} settingsRecovery={settingsRecovery}
            onBack={() => navigateTo(previousScreen)} />
        )}
      </main>
      {detailsArticle && <ArticleDetailsDialog key={detailsArticle.id} article={detailsArticle} onSaved={articleDetailsSaved} onClose={() => setDetailsArticle(undefined)} />}
      {exportArticle && <MarkdownExportDialog key={exportArticle.id} article={exportArticle} onClose={() => setExportArticle(undefined)} />}
      {youtubePrompt && screen === "create" && !detailsArticle && !exportArticle && !pendingConfirm && !closeConfirmOpen && !quickOpen && !taskCenterOpen && (
        <YoutubeSubtitleDialog
          prompt={youtubePrompt}
          onConfigureCookies={() => { setYoutubePrompt(undefined); setTaskCenterOpen(false); void showSettings("youtube") }}
          onConfigureAsr={() => { setYoutubePrompt(undefined); setTaskCenterOpen(false); void showSettings("asr") }}
          onImportSubtitles={() => { setYoutubePrompt(undefined); setTaskCenterOpen(false); setScreen("create"); void pick() }}
          onClose={() => setYoutubePrompt(undefined)} />
      )}
      {update.dialogOpen && !pendingConfirm && !closeConfirmOpen && (
        <AppUpdateDialog
          status={update.status}
          currentVersion={update.currentVersion}
          blocker={getUpdateInstallBlocker()}
          onClose={update.dismissDialog}
          onCheck={() => update.check(true)}
          onDownload={() => void update.download()}
          onInstall={() => void update.install()}
        />
      )}
      {taskCenterOpen && <TaskCenter jobs={jobs} reviewedIds={reviewedTasks} onReviewed={markReviewed}
        completed={completedArticles(library?.articles ?? [], completedArticleIds)}
        initialTaskId={taskCenterFocusId}
        initialCompletedArticleId={taskCenterCompletedId}
        youtubeCookiesConfigured={youtubeCookiesConfigured}
        asrEnabled={preferences.asr.enabled}
        onClose={() => setTaskCenterOpen(false)} onCancel={cancel} onRetry={retry} onRemove={removeJob}
        onOpenArticle={selected => void read(selected)}
        onSettings={target => { setTaskCenterOpen(false); void showSettings(target) }} onClearReviewed={clearReviewed}
        journalError={journalError} onRetryJournal={retryJournal} />}
      {quickOpen && <QuickOpen library={library} error={libraryError} recent={recentArticles}
        onClose={() => setQuickOpen(false)} onRefresh={refreshLibrary}
        onRead={(selected, target) => { setQuickOpen(false); void read(selected, target) }}
        onCreateFromLink={url => { setQuickOpen(false); openNewArticle(url) }}
        onLibrary={query => {
          runWithLeaveGuard(() => {
            setQuickOpen(false)
            const isCurrent = beginNavigation()
            void (async () => {
              if (screen === "reader") await flushReadingPositions()
              if (!isCurrent()) return
              shelfScroll.current = 0
              setShelfSearch(query)
              setShelfFilters(defaultShelfFilters)
              setScreen("library")
            })()
          })
        }} />}
      {pendingConfirm && (
        <ConfirmDialog
          title={pendingConfirm.title}
          message={pendingConfirm.message}
          confirmLabel={pendingConfirm.confirmLabel}
          danger={pendingConfirm.danger}
          onConfirm={() => {
            const current = pendingConfirm
            setPendingConfirm(undefined)
            current.resolve(true)
          }}
          onCancel={() => {
            const current = pendingConfirm
            setPendingConfirm(undefined)
            current.resolve(false)
          }}
        />
      )}
      {closeConfirmOpen && (
        <ConfirmDialog
          title={tr("Quit LinkRead")}
          message={tr("Tasks are still running.\nIf you quit, running generations are interrupted, but completed stage caches are kept. Close the window anyway?")}
          confirmLabel={tr("Close anyway")}
          danger
          onConfirm={async () => {
            setCloseConfirmOpen(false)
            await finalizeWindowClose()
          }}
          onCancel={() => setCloseConfirmOpen(false)}
        />
      )}
      {dragging && (screen === "create" || screen === "library") && (
        <div className="drop-overlay" role="status" aria-live="polite">
          <div className="drop-overlay-card">
            <FileUp size={28} strokeWidth={1.7} aria-hidden="true" />
            <strong>{tr("Drop to import subtitle file")}</strong>
            <span>{tr("Supports SRT, VTT, and JSON subtitle files")}</span>
          </div>
        </div>
      )}
      <ToastBanner
        readyArticle={readyArticle}
        extraCompletedCount={Math.max(0, visibleCompletions.length - 1)}
        notice={appNotice}
        onOpenArticle={selected => void read(selected)}
        onDismissCompleted={() => setCompletionNotice([])}
        onDismissNotice={() => setAppNotice("")}
      />
    </div>
  )
}

const root = createRoot(document.getElementById("root")!)
function renderApp(platform: Platform) {
  document.documentElement.dataset.platform = platform
  root.render(<App platform={platform} />)
}

const initialPlatform = detectPlatform()
renderApp(initialPlatform)
if (isTauri()) {
  void invoke<unknown>("runtime_platform").then(runtime_platform => {
    if (typeof runtime_platform !== "string" || !runtime_platform) return
    const platform = detectPlatform({ runtime_platform })
    if (platform !== initialPlatform) renderApp(platform)
  }).catch(() => {})
}
