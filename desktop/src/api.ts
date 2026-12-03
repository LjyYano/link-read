import { tr, locale, translateDetail, type PageLanguage, type Locale } from "./language.ts"
import { Channel, invoke as invokeNative, type InvokeArgs } from "@tauri-apps/api/core"
import type { Provider } from "./aiTools"
import type { AsrOptions } from "./asrSettings"
import type { CliModelCatalog, CliProvider, CliReasoningEffort } from "./cliModels"
import type { TaskJournal } from "./taskJournal"
import type { YoutubeCookieOptions } from "./youtubeCookies"

function invoke<T>(command: string, args?: InvokeArgs): Promise<T> {
  return invokeNative<T>(command, args).catch(error => {
    if (typeof error === "string") throw translateDetail(error)
    throw error
  })
}

export const setNativeLanguage = (language: Locale) => invoke<void>("set_ui_language", { language })

export type MenuUpdateStatusPayload = {
  phase: "idle" | "checking" | "available" | "downloading" | "ready" | "installing"
  version?: string | null
  percent?: number | null
}

export type MenuContextPatch = {
  inReader?: boolean
  modalOpen?: boolean
  activeTasks?: number
  update?: MenuUpdateStatusPayload
}

export const syncMenuContext = (patch: MenuContextPatch) =>
  invokeNative<void>("sync_menu_context", { patch })

export type UpdateReleaseInfo = {
  currentVersion: string
  version: string
  notes?: string | null
  pubDate?: string | null
  sizeBytes?: number | null
}

export type UpdateStartupInfo = {
  currentVersion: string
  configured: boolean
  readyUpdate: UpdateReleaseInfo | null
}

export type UpdateDownloadProgress = {
  downloadedBytes: number
  totalBytes: number | null
  percent: number | null
}

export type AppUpdateCheck =
  | { status: "unconfigured"; currentVersion: string }
  | { status: "current"; currentVersion: string }
  | { status: "available"; currentVersion: string; version: string; notes?: string | null; pubDate?: string | null }
  | { status: "ready"; currentVersion: string; version: string; notes?: string | null; pubDate?: string | null; sizeBytes?: number | null }

export const getAppUpdateInfo = () => invokeNative<UpdateStartupInfo>("get_app_update_info")
export const checkAppUpdate = () => invokeNative<AppUpdateCheck>("check_app_update")
export const downloadAppUpdate = (
  version: string,
  onProgress: (progress: UpdateDownloadProgress) => void,
) => {
  const progress = new Channel<UpdateDownloadProgress>(onProgress)
  return invokeNative<UpdateReleaseInfo>("download_app_update", { version, progress })
}
export const installAppUpdate = (version: string) => invokeNative<void>("install_app_update", { version })

export type { Provider } from "./aiTools"
export type ExportFormat = "html" | "markdown"
export type SubtitleExportFormat = "srt" | "vtt"
export type MarkdownExportOptions = { content: "readable" | "full"; includeTimestamped: boolean }
export type ArticleDetails = {
  title: string; category: string; originalTitle: string; originalCategory: string
  titleOverridden: boolean; categoryOverridden: boolean
  linkedSourceUrl?: string
  linkedThumbnailUrl?: string
  subtitleTitle?: string
}
export type ArticleState = { isRead: boolean; isStarred: boolean }
export type ArticleStatePatch = Partial<ArticleState>

export type Article = {
  id: string
  title: string
  category: string
  tags?: string[]
  hasAnalysis?: boolean
  platform: "bilibili" | "youtube" | "apple_podcasts" | "local"
  sourceUrl: string | null
  updatedAt: number
  author: string | null
  publishedAt: string | null
  durationMs: number | null
  thumbnailUrl: string | null
  localCover?: string | null
  isRead?: boolean
  isStarred?: boolean
  previewId?: string
  readingKey?: string
}

export type RequestActivity = {
  sequence: number; id: string; stage: "analysis" | "polish" | "publication" | "translation" | null
  phase: "queued" | "running" | "received" | "validating" | "complete" | "cache" | "failed"
  active: number; queued: number; validating: number; completed: number; cacheHits: number
}

export type GenerationFailure = {
  message: string; code: string; stage?: string | null; retryable: boolean
  action: "retry" | "settings" | "setup" | "source" | "details"
}

export type ArticleChatCitation = {
  id: number
  startSegmentIndex: number
  endSegmentIndex: number
  startMs: number
  endMs: number | null
  timeLabel: string
  quote: string
  chapterTitle: string | null
}

export type ArticleChatContext = {
  kind: "selection" | "concept"
  label: string
  text?: string | null
  startSegmentIndex?: number | null
  endSegmentIndex?: number | null
  timeLabel?: string | null
}

export type ArticleChatMode = "web" | "article"

export type ArticleChatMessage = {
  id: string
  role: "user" | "assistant"
  content: string
  createdAt: number
  context: ArticleChatContext | null
  citations: ArticleChatCitation[]
  followUps: string[]
  provider: string | null
  model: string | null
  contextMode: "full" | "windowed" | null
  answerMode?: ArticleChatMode | null
  usedCliTools?: boolean | null
}

export type ArticleChatData = {
  articleId: string
  messages: ArticleChatMessage[]
  suggestedQuestions: string[]
  hasAnalysis: boolean
}

export type ArticleChatAnswer = Pick<ArticleChatData, "articleId" | "messages" | "suggestedQuestions"> & {
  userMessage: ArticleChatMessage
  assistantMessage: ArticleChatMessage
}
export type ArticleChatDelta = { text: string }

export const loadArticleChat = (id: string) => invoke<ArticleChatData>("load_article_chat", { id, uiLanguage: locale() })
export const clearArticleChat = (id: string) => invoke<void>("clear_article_chat", { id })
export const askArticleChat = (params: {
  requestId: string; id: string; question: string; context?: ArticleChatContext
  provider: Provider; executable: string; baseUrl: string; model: string; reasoningEffort?: CliReasoningEffort
  answerMode?: ArticleChatMode; useCliTools?: boolean
}, onDelta?: (text: string) => void) => invokeNative<ArticleChatAnswer>("ask_article_chat", {
  ...params, uiLanguage: locale(),
  ...(onDelta ? { onDelta: new Channel<ArticleChatDelta>(({ text }) => onDelta(text)) } : {}),
})
export const cancelArticleChat = (requestId: string) => invoke<void>("cancel_article_chat", { requestId })

export type UserHighlightColor = "amber" | "blue" | "green" | "rose"
export type UserHighlight = {
  id: string; quote: string; note: string; color: UserHighlightColor
  startSegmentIndex: number | null; endSegmentIndex: number | null; timeLabel: string | null
  createdAt: number; updatedAt: number
}
export type UserHighlights = { articleId: string; highlights: UserHighlight[] }
type UserHighlightMutation = UserHighlights & { highlight: UserHighlight }
type UserHighlightPatch = { note?: string; color?: UserHighlightColor }

export const loadUserHighlights = (id: string) => invoke<UserHighlights>("load_user_highlights", { id })
export const addUserHighlight = (id: string, quote: string, options: UserHighlightPatch & {
  startSegmentIndex?: number | null; endSegmentIndex?: number | null
}) => invoke<UserHighlightMutation>("add_user_highlight", { id, quote, ...options })
export const updateUserHighlight = (id: string, highlightId: string, patch: UserHighlightPatch) =>
  invoke<UserHighlightMutation>("update_user_highlight", { id, highlightId, ...patch })
export const deleteUserHighlight = (id: string, highlightId: string) =>
  invoke<UserHighlights>("delete_user_highlight", { id, highlightId })

export function normalizeGenerationFailure(error: unknown): GenerationFailure {
  if (error && typeof error === "object" && "message" in error) {
    const value = error as Partial<GenerationFailure>
    const action = ["retry", "settings", "setup", "source", "details"].includes(value.action ?? "")
      ? value.action! : "details"
    return { message: String(value.message), code: typeof value.code === "string" ? value.code : "unknown",
      stage: typeof value.stage === "string" ? value.stage : null, retryable: value.retryable === true, action }
  }
  const message = String(error)
  const cancelled = ["Generation cancelled", "Generation was cancelled", "已取消生成", "生成已取消"].includes(message)
  return { message, code: cancelled ? "cancelled" : "unknown", stage: null,
    retryable: true, action: "retry" }
}

export type Progress = {
  stage: string
  message: string
  completed: number | null
  total: number | null
  metadata?: ArticleMetadata | null
  previewId?: string | null
  request?: RequestActivity | null
}

export type ArticleMetadata = Pick<Article, "title" | "platform" | "sourceUrl" | "author" | "publishedAt" | "durationMs" | "thumbnailUrl">

export type Library = { articles: Article[]; unavailable: number }
export type LibrarySearchHit = {
  articleId: string
  matchKind: "title" | "tag" | "keyword" | "summary" | "transcript" | "highlight"
  snippet: string
  startSegmentIndex: number | null
  timeLabel: string | null
}
export type LibrarySearchResult = { query: string; hits: LibrarySearchHit[] }
export type ArticleOpenTarget = { cue?: number }
export type Duplicate = { key: string | null; article: Article | null }
export type ToolStatus = { executable: string | null; keyAvailable: boolean }

export { providerNames } from "./aiTools.ts"
export const platformNames = { youtube: "YouTube", bilibili: "Bilibili", get apple_podcasts() { return tr("Apple Podcasts") }, get local() { return tr("Local subtitles") } }

export function generateArticle(
  source: string,
  provider: Provider,
  executable: string,
  onProgress: (event: Progress) => void,
  onCredentialsRead: () => void,
  requestId: string,
  localFile: boolean,
  replace = false,
  baseUrl = "",
  model = "",
  asr?: AsrOptions,
  resumePreview?: string,
  pageLanguage: PageLanguage = "original",
  youtubeCookies?: YoutubeCookieOptions,
  reasoningEffort?: CliReasoningEffort,
) {
  const progress = new Channel<Progress>(onProgress)
  const credentialsRead = new Channel<null>(onCredentialsRead)
  return invokeNative<Article>("generate", { source, provider, executable, progress, requestId, localFile, replace, baseUrl, model, asr,
    resumePreview, pageLanguage, credentialsRead,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(youtubeCookies && youtubeCookies.mode !== "none" ? { youtubeCookies } : {}) })
}

export const cancelGeneration = (requestId: string) => invoke("cancel_generation", { requestId })
export const listArticles = () => invoke<Library>("list_articles")
export const searchLibrary = (query: string, limit?: number) =>
  invoke<LibrarySearchResult>("search_library", { query, limit })
export const checkTool = (provider: Provider, executable: string) =>
  invoke<ToolStatus>("check_tool", { provider, executable })
export const listCliModels = (provider: CliProvider, executable = "") =>
  invoke<CliModelCatalog>("list_cli_models", { provider, executable })
export const exportArticle = (id: string, format: ExportFormat, options?: MarkdownExportOptions) =>
  invoke<boolean>("export_article", { id, format, uiLanguage: locale(), ...(options ? { options } : {}) })
export const exportSubtitles = (id: string, format: SubtitleExportFormat, preview = false) =>
  invoke<boolean>("export_subtitles", { id, format, preview, uiLanguage: locale() })
export type YoutubeCookieTestResult = {
  ok: boolean
  message: string
  code?: string | null
  isDev?: boolean
}
export type PrivacySettingsPane = "full_disk_access" | "privacy"

export const pickCookiesFile = () => invoke<string | null>("pick_cookies_file", { uiLanguage: locale() })
export const testYoutubeCookies = (options: YoutubeCookieOptions) =>
  invoke<YoutubeCookieTestResult>("test_youtube_cookies", { options })
export const openPrivacySettings = (pane: PrivacySettingsPane) =>
  invoke<void>("open_privacy_settings", { pane })
export const getArticleDetails = (id: string) => invoke<ArticleDetails>("get_article_details", { id })
export const updateArticleDetails = (id: string, title: string | null, category: string | null, sourceUrl?: string) =>
  invoke<Article>("update_article_details", { id, title, category, ...(sourceUrl === undefined ? {} : { sourceUrl }) })
export const openVideo = (source: string) => invoke("open_video", { source })
export const openExternal = (url: string) => invoke("open_external", { url })
export const pickSubtitle = () => invoke<string | null>("pick_subtitle", { uiLanguage: locale() })
export const readSubtitleClipboard = () => invoke<{ paths: string[]; text: string }>("read_subtitle_clipboard")
export const resolveSubtitlePath = (path: string) => invoke<string>("resolve_subtitle_path", { path })
export const savePastedSubtitle = (name: string, text: string) => invoke<string>("save_pasted_subtitle", { name, text })
export const openArticle = (id: string) => invoke("open_article", { id })
export const revealArticle = (id: string) => invoke("reveal_article", { id })

export const checkDuplicate = (source: string, localFile: boolean, resumePreview?: string) =>
  invoke<Duplicate>("check_duplicate", { source, localFile, resumePreview })

export const deleteArticle = (id: string, readingKey?: string | null) =>
  invoke<void>("delete_article", { id, ...(readingKey ? { readingKey } : {}) })
export const deleteTaskData = (options: {
  source?: string | null
  localFile?: boolean
  sourceKey?: string | null
  previewId?: string | null
}) => invoke<void>("delete_task_data", {
  ...(options.source ? { source: options.source } : {}),
  ...(options.localFile !== undefined ? { localFile: options.localFile } : {}),
  ...(options.sourceKey ? { sourceKey: options.sourceKey } : {}),
  ...(options.previewId ? { previewIdValue: options.previewId } : {}),
})
export const updateArticleState = (id: string, patch: ArticleStatePatch) =>
  invoke<ArticleState>("update_article_state", { id, ...patch })
export type PreparedArticle = { revision: string; readingKey: string }
export const prepareArticle = (id: string) => invoke<PreparedArticle>("prepare_article", { id })
type ShownotesResult = { status: "empty" } | ({ status: "updated" } & PreparedArticle)
export const refreshShownotes = (id: string, youtubeCookies?: YoutubeCookieOptions) =>
  invoke<ShownotesResult>("refresh_shownotes", {
    id,
    ...(youtubeCookies && youtubeCookies.mode !== "none" ? { youtubeCookies } : {}),
  })
export const preparePreview = (id: string) => invoke<PreparedArticle & { article: Article }>("prepare_preview", { id })
export const loadTaskJournal = () => invoke<unknown>("load_task_journal")
export const saveTaskJournal = (journal: TaskJournal) => invoke<void>("save_task_journal", { journal })
export const loadPreferencesNative = () => invoke<unknown>("load_preferences")
export const savePreferencesNative = (preferences: unknown) => invoke<void>("save_preferences", { preferences })
export const listSystemFonts = () => invoke<string[]>("list_system_fonts")
export const pickExecutable = (title: string) => invoke<string | null>("pick_executable", { title, uiLanguage: locale() })
export const loadReadingPosition = (key: string) => invoke<unknown>("load_reading_position", { key })
export const saveReadingPosition = (key: string, position: unknown) => invoke<void>("save_reading_position", { key, position })
export type SyncedReadingPosition = {
  readingKey: string
  activeTab: "summary" | "mindmap" | "transcript" | "keywords" | "highlights" | "shownotes"
  updatedAt: number
}
export const listReadingPositions = () => invoke<SyncedReadingPosition[]>("list_reading_positions")

export type StorageMode = "default" | "icloud" | "custom"
export type StorageLocationStatus = {
  mode: StorageMode
  activePath: string
  defaultPath: string
  icloudPath: string | null
  icloudAvailable: boolean
  customPath: string | null
  isInIcloudDrive: boolean
  envOverride: boolean
  articleCount: number
}
export type LibraryTargetInspection = {
  mode: StorageMode
  currentPath: string
  targetPath: string
  sameLocation: boolean
  currentArticleCount: number
  currentPositionCount: number
  targetExists: boolean
  targetArticleCount: number
  targetOtherEntries: number
  isIcloudTarget: boolean
}
export type LibrarySwitchResult = {
  status: StorageLocationStatus
  migratedArticles: number
  skippedArticles: number
  migratedPositions: number
  previousPath: string
}
export type IcloudSyncResult = {
  triggered: boolean
  pendingPlaceholders: number
}

export const getStorageLocation = () => invoke<StorageLocationStatus>("get_storage_location")
export const pickLibraryFolder = () => invoke<string | null>("pick_library_folder", { uiLanguage: locale() })
export const inspectLibraryTarget = (mode: StorageMode, customPath?: string | null) =>
  invoke<LibraryTargetInspection>("inspect_library_target", {
    mode,
    ...(customPath ? { customPath } : {}),
  })
export const switchLibraryLocation = (mode: StorageMode, migrate: boolean, customPath?: string | null) =>
  invoke<LibrarySwitchResult>("switch_library_location", {
    mode,
    migrate,
    ...(customPath ? { customPath } : {}),
  })
export const openLibraryFolder = () => invoke<void>("open_library_folder")
export const syncIcloudLibrary = () => invoke<IcloudSyncResult>("sync_icloud_library")

// Token lives in a private app-data file (mode 0600), not Keychain or localStorage.
// It is only loaded into the Settings form on explicit navigation to that screen.
export const loadApiToken = () => invoke<string | null>("load_api_token")
export const saveApiToken = (token: string) => invoke<void>("save_api_token", { token })
export const deleteApiToken = () => invoke<void>("delete_api_token")
export const testApiConnection = (baseUrl: string, model: string, token: string) =>
  invoke<{ ok: boolean; message: string }>("test_api_connection", { baseUrl, model, token })

export const previewVideo = (source: string) => invoke<ArticleMetadata>("preview_video", { source })
export type SourceCheck = {
  source: string
  status: "captions" | "needs_asr" | "blocked" | "unknown"
  code: string
  message: string
  checkedAt: number
  origin?: "check" | "generation"
}
export type DownloadedSubtitles = {
  previewId: string
  source: string
  sourceKey: string
  readingKey: string
  language: string | null
  segmentCount: number
  metadata: ArticleMetadata
}
export const checkSource = (source: string, youtubeCookies?: YoutubeCookieOptions) =>
  invoke<SourceCheck>("check_source", {
    source,
    ...(youtubeCookies && youtubeCookies.mode !== "none" ? { youtubeCookies } : {}),
  })
export const downloadSubtitles = (source: string, youtubeCookies?: YoutubeCookieOptions) =>
  invoke<DownloadedSubtitles>("download_subtitles", {
    source,
    ...(youtubeCookies && youtubeCookies.mode !== "none" ? { youtubeCookies } : {}),
  })
export const loadAsrToken = () => invoke<string | null>("load_asr_token")
export const saveAsrToken = (token: string) => invoke<void>("save_asr_token", { token })
export const deleteAsrToken = () => invoke<void>("delete_asr_token")
export const testAsrConnection = (options: AsrOptions, token: string) =>
  invoke<{ ok: boolean; message: string }>("test_asr_connection", { options, token })

export type FfmpegStatus = {
  state: "ready" | "missing" | "invalid"
  path: string | null
  version: string | null
  message: string
}
export const checkFfmpeg = (path = "") => invoke<FfmpegStatus>("check_ffmpeg", { path })
export const locateFfmpeg = () => invoke<FfmpegStatus | null>("locate_ffmpeg", { uiLanguage: locale() })

export const articleTranscriptPath = (id: string) => invoke<string>("article_transcript_path", { id })
