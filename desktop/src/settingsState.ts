import { tr } from "./language.ts"
import type { Provider, ToolStatus } from "./api"
import { defaultAsr, loadAsrOptions, type AsrOptions } from "./asrSettings.ts"
import { cliTools, isProvider, providerNames } from "./aiTools.ts"
import {
  defaultCliModelSettings, defaultCliPreferences, isValidCliModel, isValidReasoningEffort, loadCliPreferences,
  type CliModelSettings, type CliPreferences, type CliProvider, type CliReasoningEffort, type ExtraCliProvider,
} from "./cliModels.ts"
import { defaultYoutubeCookies, isSupportedYoutubeBrowser, loadYoutubeCookies, type YoutubeCookieOptions } from "./youtubeCookies.ts"

export type { ExtraCliProvider } from "./cliModels.ts"

export type Preferences = {
  provider: Provider
  paths: { codex: string; claude: string } & Partial<Record<ExtraCliProvider, string>>
  cli?: { codex: CliModelSettings; claude: CliModelSettings } & Partial<Record<ExtraCliProvider, CliModelSettings>>
  api: { baseUrl: string; model: string }
  asr: AsrOptions
  youtubeCookies?: YoutubeCookieOptions
}

export type SettingsTabId = "general" | "reading" | "ai" | "asr" | "youtube"
export type FormSettingsTabId = "ai" | "asr" | "youtube"
export type InstantSaveState = "idle" | "saving" | "saved"

export function isInstantSettingsTab(tab: SettingsTabId): boolean {
  return tab === "general" || tab === "reading"
}

export function instantSaveStatus(state: {
  instantSaveState: InstantSaveState
  hasInstantError: boolean
}): { text: string; saved: boolean } {
  if (state.instantSaveState === "saving") return { text: tr("Saving settings…"), saved: false }
  if (state.hasInstantError) return { text: "", saved: false }
  if (state.instantSaveState === "saved") return { text: tr("Saved automatically"), saved: true }
  return { text: tr("Auto-saves"), saved: false }
}

export function formSaveBarState(state: {
  tab: FormSettingsTabId
  dirty: boolean
  tabDirty: boolean
  loading: boolean
  saving: boolean
  testing: boolean
  asrTesting: boolean
  savedNoticeTab: FormSettingsTabId | null
}): {
  statusText: string
  statusSaved: boolean
} {
  const saved = state.savedNoticeTab === state.tab && !state.dirty
  const statusText = state.loading ? tr("Loading settings…")
    : state.saving ? tr("Saving settings…")
    : state.asrTesting ? tr("Testing transcription…")
    : state.testing ? tr("Testing connection…")
    : state.dirty ? (state.tabDirty ? tr("Unsaved changes") : tr("Unsaved changes on another tab"))
    : saved ? tr("Settings saved")
    : ""
  return { statusText, statusSaved: saved && !state.loading && !state.saving && !state.testing && !state.asrTesting }
}

export type SettingsDraft = { preferences: Preferences; apiToken: string; asrToken: string }
export type SettingsField = "provider" | `${CliProvider}-path` | `${CliProvider}-model` | `${CliProvider}-effort`
  | "api-url" | "api-model" | "api-token" | "asr-token" | "asr-url" | "asr-model"
  | "asr-max-minutes" | "asr-chunk-minutes" | "ffmpeg-path"
  | "youtube-cookie-mode" | "youtube-cookie-browser" | "youtube-cookie-file"

export class SettingsValidationError extends Error {
  readonly field: SettingsField
  constructor(field: SettingsField, message: string) {
    super(message)
    this.name = "SettingsValidationError"
    this.field = field
  }
}

export class SettingsSaveError extends Error {
  readonly rollbackFailed: boolean
  constructor(message: string, rollbackFailed = false) {
    super(message)
    this.name = "SettingsSaveError"
    this.rollbackFailed = rollbackFailed
  }
}

const controls = /[\u0000-\u001f\u007f-\u009f]/
const bytes = (value: string) => new TextEncoder().encode(value).byteLength

// Keep invalid control characters visible to validation and dirty-state checks.
// Ordinary surrounding spaces from a paste can still be normalized safely.
const clean = (value: string) => controls.test(value) ? value : value.trim()
const cleanUrl = (value: string) => clean(value).replace(/\/+$/, "")

function normalizedAsr(value: AsrOptions): AsrOptions {
  return {
    enabled: value.enabled,
    reuseToken: value.reuseToken,
    baseUrl: cleanUrl(value.baseUrl),
    model: clean(value.model),
    maxMinutes: value.maxMinutes,
    chunkMinutes: value.chunkMinutes,
    ffmpegPath: clean(value.ffmpegPath),
  }
}

function normalizedYoutubeCookies(value: YoutubeCookieOptions): YoutubeCookieOptions {
  return {
    mode: value.mode,
    browser: clean(value.browser).toLowerCase() as YoutubeCookieOptions["browser"],
    filePath: clean(value.filePath),
  }
}

export function defaultPreferences(): Preferences {
  return {
    provider: "codex",
    paths: { codex: "", claude: "" },
    cli: defaultCliPreferences(),
    api: { baseUrl: "", model: "" },
    asr: { ...defaultAsr },
    youtubeCookies: { ...defaultYoutubeCookies },
  }
}

/** Saved paths for registry CLI tools beyond the required codex and claude entries. */
export function loadExtraCliPaths(raw: unknown): Partial<Record<ExtraCliProvider, string>> {
  const result: Partial<Record<ExtraCliProvider, string>> = {}
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return result
  const obj = raw as Record<string, unknown>
  for (const tool of cliTools) {
    const id = tool.id
    if (id === "codex" || id === "claude") continue
    const value = obj[id]
    if (typeof value === "string") (result as Record<string, string>)[id] = value
  }
  return result
}

export function normalizePreferences(raw: unknown): Preferences {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return defaultPreferences()
  const saved = raw as Record<string, unknown>
  const paths = saved.paths && typeof saved.paths === "object" ? saved.paths as Record<string, unknown> : undefined
  const api = saved.api && typeof saved.api === "object" ? saved.api as Record<string, unknown> : undefined
  return {
    asr: loadAsrOptions(saved.asr as Partial<Preferences["asr"]> | undefined),
    youtubeCookies: loadYoutubeCookies(saved.youtubeCookies),
    provider: isProvider(saved.provider) ? saved.provider : "codex",
    paths: {
      codex: typeof paths?.codex === "string" ? paths.codex : "",
      claude: typeof paths?.claude === "string" ? paths.claude : "",
      ...loadExtraCliPaths(paths),
    },
    cli: loadCliPreferences(saved.cli),
    api: {
      baseUrl: typeof api?.baseUrl === "string" ? api.baseUrl : "",
      model: typeof api?.model === "string" ? api.model : "",
    },
  }
}

function normalizedCliEntry(value?: Partial<CliModelSettings>): CliModelSettings {
  return {
    model: clean(value?.model ?? ""),
    reasoningEffort: clean(value?.reasoningEffort ?? "").toLowerCase() as CliReasoningEffort,
  }
}

function normalizedCli(value?: Partial<CliPreferences>): CliPreferences {
  const fallback = defaultCliPreferences()
  const result: Record<string, CliModelSettings> = {}
  for (const tool of cliTools) {
    const id = tool.id as CliProvider
    if (id === "codex" || id === "claude") {
      result[id] = normalizedCliEntry(value?.[id] ?? fallback[id])
      continue
    }
    // Extra registry tools survive only with a non-empty model or effort;
    // unknown keys and empty entries are dropped.
    const entry = value?.[id]
    if (entry === undefined) continue
    const normalized = normalizedCliEntry(entry)
    if (normalized.model || normalized.reasoningEffort) result[id] = normalized
  }
  return result as CliPreferences
}

function hasCliValues(value: CliPreferences): boolean {
  return cliTools.some(tool => {
    const entry = value[tool.id as CliProvider]
    return Boolean(entry?.model || entry?.reasoningEffort)
  })
}

function normalizedPaths(value: Preferences["paths"]): Preferences["paths"] {
  const source = value as Record<string, unknown>
  const result: Record<string, string> = {
    codex: clean(value.codex),
    claude: clean(value.claude),
  }
  for (const tool of cliTools) {
    const id = tool.id
    if (id === "codex" || id === "claude") continue
    // Extra registry tools survive only with a non-empty cleaned path;
    // unknown keys are dropped.
    const path = source[id]
    if (typeof path === "string") {
      const cleaned = clean(path)
      if (cleaned) result[id] = cleaned
    }
  }
  return result as Preferences["paths"]
}

export function normalizeSettingsDraft(value: SettingsDraft): SettingsDraft {
  const cli = normalizedCli(value.preferences.cli)
  return {
    preferences: {
      provider: value.preferences.provider,
      paths: normalizedPaths(value.preferences.paths),
      ...(value.preferences.cli !== undefined || hasCliValues(cli) ? { cli } : {}),
      api: { baseUrl: cleanUrl(value.preferences.api.baseUrl), model: clean(value.preferences.api.model) },
      asr: normalizedAsr(value.preferences.asr),
      ...(value.preferences.youtubeCookies !== undefined
        ? { youtubeCookies: normalizedYoutubeCookies(value.preferences.youtubeCookies) } : {}),
    },
    apiToken: clean(value.apiToken),
    asrToken: clean(value.asrToken),
  }
}

function canonicalDraftForComparison(value: SettingsDraft): SettingsDraft {
  const normalized = normalizeSettingsDraft(value)
  const prefs = normalized.preferences
  return {
    preferences: {
      provider: prefs.provider,
      paths: prefs.paths,
      cli: normalizedCli(prefs.cli),
      api: prefs.api,
      asr: prefs.asr,
      ...(prefs.youtubeCookies !== undefined ? { youtubeCookies: prefs.youtubeCookies } : {}),
    },
    apiToken: normalized.apiToken,
    asrToken: normalized.asrToken,
  }
}

export function settingsDraftEqual(a: SettingsDraft, b: SettingsDraft): boolean {
  return JSON.stringify(canonicalDraftForComparison(a)) === JSON.stringify(canonicalDraftForComparison(b))
}

export function dirtySettingsTabs(a: SettingsDraft, b: SettingsDraft): Record<FormSettingsTabId, boolean> {
  const left = canonicalDraftForComparison(a)
  const right = canonicalDraftForComparison(b)
  return {
    ai: JSON.stringify([left.preferences.provider, left.preferences.paths, left.preferences.cli, left.preferences.api, left.apiToken])
      !== JSON.stringify([right.preferences.provider, right.preferences.paths, right.preferences.cli, right.preferences.api, right.apiToken]),
    asr: JSON.stringify([left.preferences.asr, left.asrToken])
      !== JSON.stringify([right.preferences.asr, right.asrToken]),
    youtube: JSON.stringify(left.preferences.youtubeCookies ?? null)
      !== JSON.stringify(right.preferences.youtubeCookies ?? null),
  }
}

function validateToken(value: string, field: "api-token" | "asr-token", required: boolean) {
  const name = field === "api-token" ? tr("AI API key") : tr("Speech API key")
  if (required && !value) throw new SettingsValidationError(field, tr("Fill in {0}", name))
  if (bytes(value) > 8192 || controls.test(value)) {
    throw new SettingsValidationError(field, tr("{0} must be at most 8192 bytes and contain no control characters", name))
  }
}

function validatePath(value: string, field: `${CliProvider}-path` | "ffmpeg-path") {
  if (value && (!value.startsWith("/") || bytes(value) > 4096 || controls.test(value))) {
    const name = field === "ffmpeg-path" ? "FFmpeg" : providerNames[field.replace(/-path$/, "") as CliProvider]
    throw new SettingsValidationError(field, tr("Enter the absolute path to {0} or leave blank to find it automatically", name))
  }
}

function parsedUrl(value: string, field: "api-url" | "asr-url", message: string): URL {
  if (controls.test(value)) throw new SettingsValidationError(field, message)
  try { return new URL(value) } catch { throw new SettingsValidationError(field, message) }
}

export function isLoopbackBaseUrl(rawUrl: string): boolean {
  try {
    const url = new URL(cleanUrl(rawUrl))
    const host = url.hostname.toLowerCase()
    return url.protocol === "http:"
      && (host === "localhost" || host === "127.0.0.1" || host === "[::1]")
  } catch {
    return false
  }
}

export function validateApiConfiguration(api: Preferences["api"], token: string): Preferences["api"] {
  const normalized = { baseUrl: cleanUrl(api.baseUrl), model: clean(api.model) }
  const message = tr("Enter an HTTPS API base URL (HTTP is allowed on localhost). Omit credentials, query parameters, and /chat/completions.")
  const url = parsedUrl(normalized.baseUrl, "api-url", message)
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname.toLowerCase())
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) || !url.hostname
    || url.username || url.password || /[?#]/.test(normalized.baseUrl)
    || url.pathname.replace(/\/+$/, "").endsWith("/chat/completions")) {
    throw new SettingsValidationError("api-url", message)
  }
  if (!normalized.model || bytes(normalized.model) > 256 || controls.test(normalized.model)) {
    throw new SettingsValidationError("api-model", tr("Enter a valid model name (up to 256 bytes)"))
  }
  validateToken(clean(token), "api-token", !(url.protocol === "http:" && loopback))
  return normalized
}

export function validateAsrConfiguration(value: AsrOptions, token: string): AsrOptions {
  const asr = normalizedAsr(value)
  validatePath(asr.ffmpegPath, "ffmpeg-path")
  const message = tr("Enter the native Model Studio /api/v1 URL")
  const url = parsedUrl(asr.baseUrl, "asr-url", message)
  if (url.protocol !== "https:" || url.username || url.password || url.port
    || /[?#]/.test(asr.baseUrl) || url.pathname.replace(/\/+$/, "") !== "/api/v1"
    || !(url.hostname === "dashscope.aliyuncs.com" || url.hostname === "dashscope-intl.aliyuncs.com"
      || url.hostname.endsWith(".cn-beijing.maas.aliyuncs.com"))) {
    throw new SettingsValidationError("asr-url", message)
  }
  if (asr.model !== "paraformer-v2") {
    throw new SettingsValidationError("asr-model", tr("The speech service uses the paraformer-v2 model"))
  }
  if (!Number.isInteger(asr.maxMinutes) || asr.maxMinutes < 1 || asr.maxMinutes > 720) {
    throw new SettingsValidationError("asr-max-minutes", tr("The transcription limit must be between 1 and 720 minutes"))
  }
  if (![0, 5, 10, 15].includes(asr.chunkMinutes)) {
    throw new SettingsValidationError("asr-chunk-minutes", tr("Select whole audio or 5-, 10-, or 15-minute chunks"))
  }
  validateToken(clean(token), "asr-token", true)
  return asr
}

function validateCliConfiguration(provider: CliProvider, entry: CliModelSettings) {
  if (entry.model && !isValidCliModel(entry.model)) {
    throw new SettingsValidationError(`${provider}-model`, tr("Enter a valid model name (up to 256 bytes)"))
  }
  if (!isValidReasoningEffort(provider, entry.reasoningEffort)) {
    throw new SettingsValidationError(`${provider}-effort`, tr("Select a valid effort level"))
  }
}

/** Validate the complete draft before any credential or preference is written. */
export function validateSettingsDraft(value: SettingsDraft): SettingsDraft {
  const next = normalizeSettingsDraft(value)
  const { preferences, apiToken, asrToken } = next
  if (!isProvider(preferences.provider)) {
    throw new SettingsValidationError("provider", tr("Select an AI provider"))
  }
  if (preferences.provider !== "api") {
    validatePath(preferences.paths[preferences.provider] ?? "", `${preferences.provider}-path`)
    const cli = normalizedCli(preferences.cli)
    validateCliConfiguration(preferences.provider, cli[preferences.provider] ?? defaultCliModelSettings)
  }
  validatePath(preferences.asr.ffmpegPath, "ffmpeg-path")
  // Even dormant credentials are written when explicitly changed, so validate
  // them before the first write, not only when their provider is selected.
  const apiTokenRequired = preferences.provider === "api" && !isLoopbackBaseUrl(preferences.api.baseUrl)
  validateToken(apiToken, "api-token", apiTokenRequired)
  validateToken(asrToken, "asr-token", false)
  if (preferences.provider === "api") validateApiConfiguration(preferences.api, apiToken)
  if (preferences.asr.enabled) {
    if (preferences.asr.reuseToken) validateToken(apiToken, "api-token", true)
    validateAsrConfiguration(preferences.asr, preferences.asr.reuseToken ? apiToken : asrToken)
  }
  if (preferences.youtubeCookies) {
    const yc = preferences.youtubeCookies
    if (!["none", "browser", "file"].includes(yc.mode)) {
      throw new SettingsValidationError("youtube-cookie-mode", tr("Select a valid YouTube cookie method"))
    }
    if (yc.mode === "browser" && !isSupportedYoutubeBrowser(yc.browser)) {
      throw new SettingsValidationError("youtube-cookie-browser", tr("Select a supported browser"))
    }
    if (yc.mode === "file" && !yc.filePath) {
      throw new SettingsValidationError("youtube-cookie-file", tr("Select a local cookies.txt file"))
    }
    if (yc.filePath && (!yc.filePath.startsWith("/") || bytes(yc.filePath) > 4096 || controls.test(yc.filePath))) {
      throw new SettingsValidationError("youtube-cookie-file", tr("Enter a valid absolute path to cookies.txt"))
    }
  }
  return next
}

export type SettingsSavePorts = {
  saveApiToken: (token: string) => Promise<void>
  deleteApiToken: () => Promise<void>
  saveAsrToken: (token: string) => Promise<void>
  deleteAsrToken: () => Promise<void>
  // This callback must write preferences before publishing application state;
  // if persistence fails it must throw without applying the new preferences.
  savePreferences: (preferences: Preferences) => void | Promise<void>
}

/**
 * Compensate completed credential writes if a later write fails. Secrets never
 * enter preferences, exception messages, or logs. This is failure recovery for
 * the existing private files and local preferences, not a crash-safe database.
 */
export async function saveSettingsDraft(
  value: SettingsDraft, previous: SettingsDraft, ports: SettingsSavePorts,
): Promise<SettingsDraft> {
  const next = validateSettingsDraft(value)
  const before = normalizeSettingsDraft(previous)
  const originalApiToken = previous.apiToken
  const originalAsrToken = previous.asrToken
  if (settingsDraftEqual(next, before)) return next
  const undo: Array<() => Promise<void>> = []
  let stage = tr("Settings")
  try {
    if (next.apiToken !== before.apiToken) {
      stage = tr("AI API key")
      if (next.apiToken) await ports.saveApiToken(next.apiToken)
      else await ports.deleteApiToken()
      undo.push(() => originalApiToken ? ports.saveApiToken(originalApiToken) : ports.deleteApiToken())
    }
    if (next.asrToken !== before.asrToken) {
      stage = tr("Speech API key")
      if (next.asrToken) await ports.saveAsrToken(next.asrToken)
      else await ports.deleteAsrToken()
      undo.push(() => originalAsrToken ? ports.saveAsrToken(originalAsrToken) : ports.deleteAsrToken())
    }
    stage = tr("Settings")
    await ports.savePreferences(next.preferences)
    return next
  } catch {
    let rollbackFailed = false
    for (const restore of undo.reverse()) {
      try { await restore() } catch { rollbackFailed = true }
    }
    if (rollbackFailed) {
      throw new SettingsSaveError(tr("Could not save {0} or fully restore the previous keys. Reload Settings and try again.", stage), true)
    }
    throw new SettingsSaveError(tr("Could not save {0}. {1}. Try again.", stage, undo.length ? tr("Previous keys restored") : tr("Previous settings saved")))
  }
}

/** Entry a section-list key moves to, or undefined when the key is not one of them. */
export function neighborSettingsTab<T extends string>(
  order: ReadonlyArray<T>, current: T, key: string,
): T | undefined {
  const index = order.indexOf(current)
  if (index < 0) return undefined
  if (key === "Home") return order[0]
  if (key === "End") return order[order.length - 1]
  const step = key === "ArrowDown" || key === "ArrowRight" ? 1 : key === "ArrowUp" || key === "ArrowLeft" ? -1 : 0
  return step ? order[(index + step + order.length) % order.length] : undefined
}

/** The check stored for one CLI tool, made for `key`: the program path the draft held when it ran. */
export type ToolCheck = { key: string; status?: ToolStatus; failed?: boolean }
export type ToolChecks = Partial<Record<CliProvider, ToolCheck>>

/** The result that is on screen for a tool: only one made for the path currently in the draft. */
export function visibleToolCheck(checks: ToolChecks, id: CliProvider, path: string): ToolStatus | undefined {
  const check = checks[id]
  return check?.key === path ? check.status : undefined
}

/** The custom API has an address, a model and a key; a loopback address needs no key. */
export function apiConfigComplete(api: Preferences["api"], token: string): boolean {
  const baseUrl = typeof api?.baseUrl === "string" ? api.baseUrl.trim() : ""
  const model = typeof api?.model === "string" ? api.model.trim() : ""
  const key = typeof token === "string" ? token.trim() : ""
  return Boolean(baseUrl && model && (key || isLoopbackBaseUrl(baseUrl)))
}
