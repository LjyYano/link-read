import { isPageLanguage, tr } from "./language.ts"
import type { PageLanguage } from "./language.ts"
import type { ArticleMetadata, GenerationFailure, Provider } from "./api"
import { isProvider } from "./aiTools.ts"
import type { AsrOptions } from "./asrSettings"
import { isAnyReasoningEffort, type CliReasoningEffort } from "./cliModels.ts"
import type { Lane, TaskActivity } from "./taskProgress"

export const taskJournalLimit = 50
export const taskJournalMaxBytes = 1024 * 1024
export type StoredTaskStatus = "queued" | "running" | "cancelling" | "error" | "cancelled" | "interrupted"
export type TaskSettings = {
  provider: Provider
  executable: string
  baseUrl: string
  model: string
  reasoningEffort?: CliReasoningEffort
  asr: AsrOptions
  pageLanguage?: PageLanguage
}
export type GenerationInput = TaskSettings & {
  input: string
  localFile: boolean
  sourceKey: string | null
  replace: boolean
  identity: Partial<ArticleMetadata>
  previewId?: string
}
export type StoredProgress = { step: number; percent: number; message: string; activity?: TaskActivity }
export type StoredTask = {
  id: string
  createdAt: number
  updatedAt: number
  status: StoredTaskStatus
  input: { source: string; localFile: boolean; sourceKey: string | null; replaceRequested: boolean }
  settings: TaskSettings
  metadata: Partial<ArticleMetadata>
  progress: StoredProgress
  previewId?: string
  failure?: GenerationFailure
}
export type TaskJournal = { version: 1; tasks: StoredTask[] }
export type JournalJob = Partial<ArticleMetadata> & {
  status: StoredTaskStatus
  message: string
  step?: number
  percent?: number
  activity?: TaskActivity
  previewId?: string
  failure?: GenerationFailure
}
export type RestoredTask = {
  id: string
  createdAt: number
  updatedAt: number
  input: GenerationInput
  job: JournalJob & { status: "interrupted" | "error" | "cancelled" }
}
const lanes: Lane[] = ["extract", "audio", "upload", "asr", "analysis", "polish", "publication", "translation", "render"]
const statuses = new Set<StoredTaskStatus>(["queued", "running", "cancelling", "error", "cancelled", "interrupted"])

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(tr("Saved task records are invalid. Retry loading them."))
  return value as Record<string, unknown>
}
function text(value: unknown, max: number, label: string, truncate = false): string {
  if (typeof value !== "string" || value.includes("\0") || (!truncate && value.length > max)) {
    throw new Error(tr("Invalid or oversized {0} in the saved task", label))
  }
  return truncate ? value.slice(0, max) : value
}
function number(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(tr("Invalid {0} in the saved task", label))
  }
  return value
}
function boolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new Error(tr("Invalid {0} in the saved task", label))
  return value
}
function endpoint(value: unknown): string {
  const result = text(value, 2048, tr("service URL"))
  if (!result) return result
  try {
    const url = new URL(result)
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
        || url.username || url.password || url.search || url.hash) throw new Error()
  } catch { throw new Error(tr("The saved service URL is invalid. Remove credentials and query parameters.")) }
  return result
}
function settings(value: unknown): TaskSettings {
  const source = record(value), asr = record(source.asr)
  const language = source.pageLanguage
  if (language !== undefined && !isPageLanguage(language)) {
    throw new Error(tr("Invalid page language in saved task"))
  }
  const effort = source.reasoningEffort
  if (effort !== undefined && (typeof effort !== "string" || !isAnyReasoningEffort(effort))) {
    throw new Error(tr("Invalid effort level in task journal"))
  }
  if (!isProvider(source.provider)) throw new Error(tr("Invalid AI provider in saved task"))
  const chunkMinutes = number(asr.chunkMinutes, 0, 15, tr("ASR chunk length"))
  if (![0, 5, 10, 15].includes(chunkMinutes)) throw new Error(tr("Invalid ASR chunk length in saved task"))
  const ffmpegPath = asr.ffmpegPath === undefined ? "" : text(asr.ffmpegPath, 4096, tr("FFmpeg path"))
  if ((ffmpegPath && !ffmpegPath.startsWith("/")) || /[\u0000-\u001f\u007f]/.test(ffmpegPath)) {
    throw new Error(tr("Invalid FFmpeg path in saved task"))
  }
  return {
    provider: source.provider as Provider, executable: text(source.executable, 4096, tr("executable path")),
    ...(language !== undefined ? { pageLanguage: language } : {}),
    baseUrl: endpoint(source.baseUrl), model: text(source.model, 256, tr("model name")),
    ...(effort ? { reasoningEffort: effort } : {}),
    asr: { enabled: boolean(asr.enabled, tr("transcription setting")), reuseToken: boolean(asr.reuseToken, tr("token reuse setting")),
      baseUrl: endpoint(asr.baseUrl), model: text(asr.model, 256, tr("ASR model name")),
      maxMinutes: number(asr.maxMinutes, 1, 720, tr("ASR duration limit")), chunkMinutes,
      ffmpegPath },
  }
}
function metadata(value: unknown): Partial<ArticleMetadata> {
  const source = record(value), result: Partial<ArticleMetadata> = {}
  if (source.platform !== undefined) {
    if (!["bilibili", "youtube", "apple_podcasts", "local"].includes(String(source.platform))) throw new Error(tr("Invalid source platform in saved task"))
    result.platform = source.platform as ArticleMetadata["platform"]
  }
  for (const key of ["title", "author", "publishedAt", "sourceUrl", "thumbnailUrl"] as const) {
    const value = source[key]
    if (value === undefined) continue
    if (value === null && key !== "title") result[key] = null
    else result[key] = text(value, key.endsWith("Url") ? 8192 : 2000, tr("source details"), true)
  }
  if (source.durationMs !== undefined) result.durationMs = source.durationMs === null ? null
    : number(source.durationMs, 0, Number.MAX_SAFE_INTEGER, tr("duration"))
  return result
}
function activity(value: unknown): TaskActivity {
  const source = record(value), savedLanes = record(source.lanes)
  const result: TaskActivity = {
    startedAt: number(source.startedAt, 0, Number.MAX_SAFE_INTEGER, tr("start time")),
    lastEventAt: number(source.lastEventAt, 0, Number.MAX_SAFE_INTEGER, tr("progress timestamp")), lanes: {}, history: [],
  }
  for (const key of lanes) {
    if (savedLanes[key] === undefined) continue
    const lane = record(savedLanes[key])
    if (lane.state !== "running" && lane.state !== "complete") throw new Error(tr("Invalid stage state in saved task"))
    result.lanes[key] = { label: text(lane.label, 128, tr("stage name"), true), message: text(lane.message, 2000, tr("progress message"), true),
      state: lane.state, startedAt: number(lane.startedAt, 0, Number.MAX_SAFE_INTEGER, tr("stage start time")),
      updatedAt: number(lane.updatedAt, 0, Number.MAX_SAFE_INTEGER, tr("stage update time")),
      ...(lane.completed !== undefined ? { completed: number(lane.completed, 0, Number.MAX_SAFE_INTEGER, tr("finished batches")) } : {}),
      ...(lane.total !== undefined ? { total: number(lane.total, 0, Number.MAX_SAFE_INTEGER, tr("total batches")) } : {}),
    }
  }
  if (!Array.isArray(source.history)) throw new Error(tr("Invalid progress history in saved task"))
  result.history = source.history.slice(-12).map(value => {
    const line = record(value)
    return { at: number(line.at, 0, Number.MAX_SAFE_INTEGER, tr("progress timestamp")), stage: text(line.stage, 128, tr("progress stage"), true), message: text(line.message, 2000, tr("progress message"), true) }
  })
  return result
}
function failure(value: unknown): GenerationFailure {
  const source = record(value)
  if (!["retry", "settings", "setup", "source", "details"].includes(String(source.action))) throw new Error(tr("Invalid recovery action in saved task"))
  return { message: text(source.message, 2000, tr("error message"), true), code: text(source.code, 128, tr("error code"), true),
    retryable: boolean(source.retryable, tr("retryable flag")), action: source.action as GenerationFailure["action"],
    ...(source.stage !== undefined ? { stage: source.stage === null ? null : text(source.stage, 128, tr("failed stage"), true) } : {}),
  }
}
function storedTask(value: unknown): StoredTask {
  const source = record(value), input = record(source.input), progress = record(source.progress)
  const id = text(source.id, 128, tr("task ID"))
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error(tr("Invalid task ID"))
  if (!statuses.has(source.status as StoredTaskStatus)) throw new Error(tr("Invalid saved task state"))
  const result: StoredTask = {
    id, createdAt: number(source.createdAt, 0, Number.MAX_SAFE_INTEGER, tr("creation time")),
    updatedAt: number(source.updatedAt, 0, Number.MAX_SAFE_INTEGER, tr("update time")), status: source.status as StoredTaskStatus,
    input: { source: text(input.source, 8192, tr("input")), localFile: boolean(input.localFile, tr("file type")),
      sourceKey: input.sourceKey === null ? null : text(input.sourceKey, 256, tr("source ID")),
      replaceRequested: boolean(input.replaceRequested, tr("replacement flag")) },
    settings: settings(source.settings), metadata: metadata(source.metadata),
    progress: { step: number(progress.step, 0, 3, tr("processing stage")), percent: number(progress.percent, 0, 99, tr("progress")),
      message: text(progress.message, 2000, tr("progress message"), true),
      ...(progress.activity !== undefined ? { activity: activity(progress.activity) } : {}) },
  }
  if (source.previewId !== undefined) {
    const id = text(source.previewId, 128, tr("preview ID"))
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error(tr("Invalid preview ID in saved task"))
    result.previewId = id
  }
  if (source.failure !== undefined) result.failure = failure(source.failure)
  return result
}

/** Copy only the journal schema. Provider credentials and arbitrary IPC fields never enter it. */
export function parseTaskJournal(value: unknown): TaskJournal {
  if (value === null) return { version: 1, tasks: [] }
  const source = record(value)
  if (source.version !== 1 || !Array.isArray(source.tasks)) throw new Error(tr("Unsupported task history format. Retry loading saved tasks."))
  if (source.tasks.length > taskJournalLimit) throw new Error(tr("Up to {0} unfinished tasks can be retained. Remove tasks you no longer need.", taskJournalLimit))
  const tasks = source.tasks.map(storedTask)
  if (new Set(tasks.map(task => task.id)).size !== tasks.length) throw new Error(tr("Duplicate task IDs. Retry loading saved tasks."))
  const journal: TaskJournal = { version: 1, tasks }
  if (new TextEncoder().encode(JSON.stringify(journal)).byteLength > taskJournalMaxBytes) {
    throw new Error(tr("Saved tasks exceed 1 MiB. Remove tasks you no longer need."))
  }
  return journal
}

export function taskSnapshot(id: string, input: GenerationInput, job: JournalJob, createdAt: number, updatedAt: number): StoredTask {
  return storedTask({ id, createdAt, updatedAt, status: job.status,
    input: { source: input.input, localFile: input.localFile, sourceKey: input.sourceKey, replaceRequested: input.replace },
    settings: input, metadata: { ...input.identity, ...metadata(job) },
    progress: { step: job.step ?? 0, percent: job.percent ?? 0, message: job.message, activity: job.activity },
    previewId: job.previewId ?? input.previewId, failure: job.failure,
  })
}

/** Restoring data never enqueues work. An explicit Continue action must recheck current settings and duplicates. */
export function restoreTaskJournal(value: unknown): RestoredTask[] {
  return parseTaskJournal(value).tasks.map(task => ({
    id: task.id, createdAt: task.createdAt, updatedAt: task.updatedAt,
    input: { input: task.input.source, localFile: task.input.localFile, sourceKey: task.input.sourceKey,
      replace: false, ...task.settings, identity: task.metadata, previewId: task.previewId },
    job: { ...task.metadata, ...task.progress, previewId: task.previewId, failure: task.failure,
      status: task.status === "error" || task.status === "cancelled" ? task.status : "interrupted",
      message: task.status === "error" || task.status === "cancelled" ? task.progress.message
        : tr("The last run was interrupted. Continue to check saved work and current settings."),
    },
  }))
}

/** A changed ASR scope is new spending authorization, not a cached-task resume. */
export function resumeNeedsAsrConfirmation(previous: AsrOptions, current: AsrOptions): boolean {
  return current.enabled && (!previous.enabled || current.maxMinutes > previous.maxMinutes
    || current.baseUrl !== previous.baseUrl || current.model !== previous.model || current.chunkMinutes !== previous.chunkMinutes)
}

/** At most one disk write runs. Newer full snapshots coalesce without allowing a delayed old write to resurrect removed tasks. */
export class TaskJournalWriter {
  private revision = 0
  private pending: { revision: number; journal: TaskJournal } | undefined
  private running = false
  private waiters: Array<{ revision: number; resolve: () => void; reject: (error: unknown) => void }> = []
  private save: (journal: TaskJournal) => Promise<void>

  constructor(save: (journal: TaskJournal) => Promise<void>) { this.save = save }

  write(journal: TaskJournal): Promise<void> {
    const snapshot = parseTaskJournal(journal)
    const revision = ++this.revision
    this.pending = { revision, journal: snapshot }
    const result = new Promise<void>((resolve, reject) => this.waiters.push({ revision, resolve, reject }))
    void this.advance()
    return result
  }

  private async advance(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      while (this.pending) {
        const current = this.pending
        this.pending = undefined
        let error: unknown
        let failed = false
        try { await this.save(current.journal) } catch (failure) { failed = true; error = failure }
        const completed = this.waiters.filter(waiter => waiter.revision <= current.revision)
        this.waiters = this.waiters.filter(waiter => waiter.revision > current.revision)
        for (const waiter of completed) failed ? waiter.reject(error) : waiter.resolve()
      }
    } finally { this.running = false }
  }
}
