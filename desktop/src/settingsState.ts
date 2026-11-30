import { tr } from "./language.ts"
import type { Provider } from "./api"
import type { AsrOptions } from "./asrSettings"
import {
  defaultCliPreferences, isValidCliModel, isValidReasoningEffort,
  type CliModelSettings, type CliPreferences, type CliProvider, type CliReasoningEffort,
} from "./cliModels.ts"
import { isSupportedYoutubeBrowser, type YoutubeCookieOptions } from "./youtubeCookies.ts"

export type Preferences = {
  provider: Provider
  paths: { codex: string; claude: string }
  cli?: CliPreferences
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
  if (state.instantSaveState === "saving") return { text: tr("正在保存…"), saved: false }
  if (state.hasInstantError) return { text: "", saved: false }
  if (state.instantSaveState === "saved") return { text: tr("已自动保存"), saved: true }
  return { text: tr("自动保存"), saved: false }
}

export function formSaveBarState(state: {
  tab: FormSettingsTabId
  dirty: boolean
  tabDirty: boolean
  loading: boolean
  saving: boolean
  testing: boolean
  asrTesting: boolean
  savedNotice: boolean
}): {
  statusText: string
  statusSaved: boolean
} {
  const statusText = state.loading ? tr("正在读取配置…")
    : state.saving ? tr("正在保存…")
    : state.asrTesting ? tr("正在测试转写…")
    : state.testing ? tr("正在测试连接…")
    : state.dirty ? (state.tabDirty ? tr("有未保存的修改") : tr("其他标签页有未保存的修改"))
    : state.savedNotice ? tr("设置已保存")
    : ""
  return { statusText, statusSaved: state.savedNotice && !state.dirty }
}

export type SettingsDraft = { preferences: Preferences; apiToken: string; asrToken: string }
export type SettingsField = "provider" | "codex-path" | "claude-path"
  | "codex-model" | "claude-model" | "codex-effort" | "claude-effort"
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

function normalizedCliEntry(value?: Partial<CliModelSettings>): CliModelSettings {
  return {
    model: clean(value?.model ?? ""),
    reasoningEffort: clean(value?.reasoningEffort ?? "").toLowerCase() as CliReasoningEffort,
  }
}

function normalizedCli(value?: Partial<CliPreferences>): CliPreferences {
  const fallback = defaultCliPreferences()
  return {
    codex: normalizedCliEntry(value?.codex ?? fallback.codex),
    claude: normalizedCliEntry(value?.claude ?? fallback.claude),
  }
}

function hasCliValues(value: CliPreferences): boolean {
  return Boolean(value.codex.model || value.codex.reasoningEffort || value.claude.model || value.claude.reasoningEffort)
}

export function normalizeSettingsDraft(value: SettingsDraft): SettingsDraft {
  const cli = normalizedCli(value.preferences.cli)
  return {
    preferences: {
      provider: value.preferences.provider,
      paths: { codex: clean(value.preferences.paths.codex), claude: clean(value.preferences.paths.claude) },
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
  const name = field === "api-token" ? tr("AI API 密钥") : tr("语音 API 密钥")
  if (required && !value) throw new SettingsValidationError(field, tr("请填写{0}", name))
  if (bytes(value) > 8192 || controls.test(value)) {
    throw new SettingsValidationError(field, tr("{0}不能超过 8192 字节或包含控制字符", name))
  }
}

function validatePath(value: string, field: "codex-path" | "claude-path" | "ffmpeg-path") {
  if (value && (!value.startsWith("/") || bytes(value) > 4096 || controls.test(value))) {
    const name = field === "ffmpeg-path" ? "FFmpeg" : field === "codex-path" ? "Codex" : "Claude Code"
    throw new SettingsValidationError(field, tr("请填写 {0} 程序的完整路径，或留空自动查找", name))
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
  const message = tr("请输入 HTTPS API 根地址（本机 localhost 可用 HTTP），不要包含账号、查询参数或 /chat/completions")
  const url = parsedUrl(normalized.baseUrl, "api-url", message)
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname.toLowerCase())
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) || !url.hostname
    || url.username || url.password || /[?#]/.test(normalized.baseUrl)
    || url.pathname.replace(/\/+$/, "").endsWith("/chat/completions")) {
    throw new SettingsValidationError("api-url", message)
  }
  if (!normalized.model || bytes(normalized.model) > 256 || controls.test(normalized.model)) {
    throw new SettingsValidationError("api-model", tr("请填写有效的模型名称（最多 256 字节）"))
  }
  validateToken(clean(token), "api-token", !(url.protocol === "http:" && loopback))
  return normalized
}

export function validateAsrConfiguration(value: AsrOptions, token: string): AsrOptions {
  const asr = normalizedAsr(value)
  validatePath(asr.ffmpegPath, "ffmpeg-path")
  const message = tr("请填写百炼原生 /api/v1 接口地址")
  const url = parsedUrl(asr.baseUrl, "asr-url", message)
  if (url.protocol !== "https:" || url.username || url.password || url.port
    || /[?#]/.test(asr.baseUrl) || url.pathname.replace(/\/+$/, "") !== "/api/v1"
    || !(url.hostname === "dashscope.aliyuncs.com" || url.hostname === "dashscope-intl.aliyuncs.com"
      || url.hostname.endsWith(".cn-beijing.maas.aliyuncs.com"))) {
    throw new SettingsValidationError("asr-url", message)
  }
  if (asr.model !== "paraformer-v2") {
    throw new SettingsValidationError("asr-model", tr("当前语音服务使用 paraformer-v2 模型"))
  }
  if (!Number.isInteger(asr.maxMinutes) || asr.maxMinutes < 1 || asr.maxMinutes > 720) {
    throw new SettingsValidationError("asr-max-minutes", tr("转写上限需要在 1–720 分钟之间"))
  }
  if (![0, 5, 10, 15].includes(asr.chunkMinutes)) {
    throw new SettingsValidationError("asr-chunk-minutes", tr("请选择整段转写，或每 5、10、15 分钟分片"))
  }
  validateToken(clean(token), "asr-token", true)
  return asr
}

function validateCliConfiguration(provider: CliProvider, entry: CliModelSettings) {
  if (entry.model && !isValidCliModel(entry.model)) {
    throw new SettingsValidationError(`${provider}-model`, tr("请填写有效的模型名称（最多 256 字节）"))
  }
  if (!isValidReasoningEffort(provider, entry.reasoningEffort)) {
    throw new SettingsValidationError(`${provider}-effort`, tr("请选择有效的思考深度"))
  }
}

/** Validate the complete draft before any credential or preference is written. */
export function validateSettingsDraft(value: SettingsDraft): SettingsDraft {
  const next = normalizeSettingsDraft(value)
  const { preferences, apiToken, asrToken } = next
  if (!["api", "codex", "claude"].includes(preferences.provider)) {
    throw new SettingsValidationError("provider", tr("请选择 AI 工具"))
  }
  if (preferences.provider !== "api") {
    validatePath(preferences.paths[preferences.provider], `${preferences.provider}-path`)
    const cli = normalizedCli(preferences.cli)
    validateCliConfiguration(preferences.provider, cli[preferences.provider])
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
      throw new SettingsValidationError("youtube-cookie-mode", tr("请选择有效的 YouTube 认证方式"))
    }
    if (yc.mode === "browser" && !isSupportedYoutubeBrowser(yc.browser)) {
      throw new SettingsValidationError("youtube-cookie-browser", tr("请选择受支持的浏览器"))
    }
    if (yc.mode === "file" && !yc.filePath) {
      throw new SettingsValidationError("youtube-cookie-file", tr("请选择本地 cookies.txt 文件"))
    }
    if (yc.filePath && (!yc.filePath.startsWith("/") || bytes(yc.filePath) > 4096 || controls.test(yc.filePath))) {
      throw new SettingsValidationError("youtube-cookie-file", tr("请填写有效的 cookies.txt 完整路径"))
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
  let stage = tr("设置")
  try {
    if (next.apiToken !== before.apiToken) {
      stage = tr("AI API 密钥")
      if (next.apiToken) await ports.saveApiToken(next.apiToken)
      else await ports.deleteApiToken()
      undo.push(() => originalApiToken ? ports.saveApiToken(originalApiToken) : ports.deleteApiToken())
    }
    if (next.asrToken !== before.asrToken) {
      stage = tr("语音 API 密钥")
      if (next.asrToken) await ports.saveAsrToken(next.asrToken)
      else await ports.deleteAsrToken()
      undo.push(() => originalAsrToken ? ports.saveAsrToken(originalAsrToken) : ports.deleteAsrToken())
    }
    stage = tr("设置")
    await ports.savePreferences(next.preferences)
    return next
  } catch {
    let rollbackFailed = false
    for (const restore of undo.reverse()) {
      try { await restore() } catch { rollbackFailed = true }
    }
    if (rollbackFailed) {
      throw new SettingsSaveError(tr("保存{0}失败，且部分密钥未能恢复。请重新读取配置后再试。", stage), true)
    }
    throw new SettingsSaveError(tr("保存{0}失败，{1}。请重试。", stage, undo.length ? tr("已恢复原有密钥") : tr("原有设置未更改")))
  }
}

/** Entry a section-list key moves to, or undefined when the key is not one of them. */
export function neighborSettingsTab(
  order: ReadonlyArray<SettingsTabId>, current: SettingsTabId, key: string,
): SettingsTabId | undefined {
  const index = order.indexOf(current)
  if (index < 0) return undefined
  if (key === "Home") return order[0]
  if (key === "End") return order[order.length - 1]
  const step = key === "ArrowDown" || key === "ArrowRight" ? 1 : key === "ArrowUp" || key === "ArrowLeft" ? -1 : 0
  return step ? order[(index + step + order.length) % order.length] : undefined
}
