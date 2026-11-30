import { locale, localizedDetail, tr, translateDetail } from "./language.ts"
import type { Progress, RequestActivity } from "./api"

export type Lane = "extract" | "audio" | "upload" | "asr" | "analysis" | "polish" | "publication" | "translation" | "render"
export type ActivityLine = { at: number; stage: string; message: string }
export type LaneState = {
  label: string
  message: string
  state: "running" | "complete"
  startedAt: number
  updatedAt: number
  completed?: number
  total?: number
}
export type TaskActivity = {
  startedAt: number
  lastEventAt: number
  lanes: Partial<Record<Lane, LaneState>>
  history: ActivityLine[]
  request?: RequestActivity
  lastResultAt?: number
}

export const laneOrder: Lane[] = ["extract", "audio", "upload", "asr", "analysis", "polish", "publication", "translation", "render"]
const labels: Record<Lane, string> = {
  extract: "Extract subtitles", audio: "Download audio", upload: "Upload audio", asr: "Transcribe audio", analysis: "Analyze content", polish: "Proofread transcript",
  publication: "Organize summary and mindmap", translation: "Translating subtitles", render: "Render reading page",
}

export function laneFor(stage: string): Lane | undefined {
  if (stage.startsWith("audio_")) return "audio"
  if (stage.startsWith("asr_upload")) return "upload"
  if (stage.startsWith("asr_")) return "asr"
  if (stage === "article_ai_done" || stage.startsWith("publication_") || stage === "article_ai" || stage === "quote_warning") return "publication"
  if (stage.startsWith("polish_")) return "polish"
  if (stage.startsWith("translation_")) return "translation"
  if (stage.startsWith("ai_") || stage === "reuse") return "analysis"
  if (["render", "saved_article", "site", "saved_site", "replace_publish"].includes(stage)) return "render"
  if (["extract", "source", "redirect", "metadata", "metadata_done", "captions", "captions_done", "download", "reading", "parse", "parsed", "saved_transcript", "provider_switch", "replace"].includes(stage)) return "extract"
  return undefined
}

export function laneLabelFor(stage: string): string | undefined {
  const lane = laneFor(stage)
  if (!lane) return undefined
  if (lane === "audio" && stage.startsWith("audio_split")) return tr("Split audio")
  return tr(labels[lane])
}

const completedStages = new Set([
  "audio_download_done", "audio_split_done", "asr_upload_done", "asr_done", "asr_reuse", "saved_transcript", "ai_saved", "reuse", "polish_complete", "polish_reuse", "polish_skipped",
  "publication_done", "article_ai_done", "saved_article", "saved_site",
])

/** Every actual event is recorded, including out-of-order parallel stages.
 * Timer ticks never call this reducer: elapsed time is not model progress.
 */
export function recordProgress(previous: TaskActivity | undefined, event: Progress, now = Date.now()): TaskActivity {
  const activity = previous ?? { startedAt: now, lastEventAt: now, lanes: {}, history: [] }
  if (event.request && activity.request && event.request.sequence <= activity.request.sequence) return activity
  const lanes = { ...activity.lanes }
  const lane = laneFor(event.stage)
  // ASR replaces (rather than runs alongside) subtitle extraction.
  if (event.stage === "asr_start" && lanes.extract) lanes.extract = { ...lanes.extract, state: "complete" }
  if (event.stage === "audio_download" && lanes.asr) delete lanes.asr
  if (event.stage === "saved_transcript") {
    for (const key of ["audio", "upload", "asr"] as Lane[]) {
      const entry = lanes[key]
      if (entry) lanes[key] = { ...entry, state: "complete" }
    }
  }
  if (lane) {
    const old = lanes[lane]
    // Splitting is a new local operation after the download has completed.
    // Reopen only on this explicit transition, not a late download callback.
    const restartingAudio = event.stage === "audio_split" && old?.state === "complete"
    const counted = event.completed != null && event.total != null && event.total > 0
    const completed = counted ? Math.max(old?.completed ?? 0, event.completed!) : old?.completed
    const total = counted ? event.total! : old?.total
    const complete = (!restartingAudio && old?.state === "complete") || completedStages.has(event.stage)
      || (counted && ["ai_done", "polish_done", "translation_done"].includes(event.stage) && completed! >= total!)
    lanes[lane] = {
      label: lane === "audio" && event.stage.startsWith("audio_split") ? "Split audio" : labels[lane], message: event.message, state: complete ? "complete" : "running",
      startedAt: old?.startedAt ?? now, updatedAt: now, completed, total,
    }
  }
  const history = activity.history.slice()
  const recordInHistory = !event.request || event.request.phase === "failed"
  if (recordInHistory && history.at(-1)?.message !== event.message) {
    history.push({ at: now, stage: event.stage, message: event.message })
  }
  const result = event.request && ["complete", "cache", "received"].includes(event.request.phase)
  return { ...activity, lastEventAt: now, lanes, history: history.slice(-12),
    ...(event.request ? { request: event.request } : {}),
    lastResultAt: result ? now : activity.lastResultAt }
}

export function activeLanes(activity?: TaskActivity): LaneState[] {
  return laneOrder.flatMap(lane => {
    const entry = activity?.lanes[lane]
    return entry?.state === "running" ? [{ ...entry, label: storedLabel(lane, entry.label) }] : []
  })
}

// Older journals stored the displayed label. The lane key still identifies its current label.
const storedLabel = (lane: Lane, label: string) =>
  localizedDetail(label, tr(lane === "audio" && label === "切分音频" ? "Split audio" : labels[lane]))

type TaskStatus = "queued" | "running" | "cancelling" | "error" | "cancelled" | "interrupted" | "done"
type StageState = "running" | "complete" | "failed" | "stopped" | "stopping"
type StageRow = Omit<LaneState, "state"> & { key: Lane; state: StageState; statusLabel: string }

/** The task's terminal state takes precedence over its last progress snapshot.
 * Completed stages stay complete. With parallel unfinished stages, the backend
 * error does not identify which one failed, so do not invent that attribution.
 */
export function stageRows(activity: TaskActivity | undefined, status: TaskStatus, failedStage?: string | null): StageRow[] {
  const running = activeLanes(activity).length
  const failedLane = laneOrder.includes(failedStage as Lane) ? failedStage as Lane : failedStage ? laneFor(failedStage) : undefined
  return laneOrder.flatMap(key => {
    const lane = activity?.lanes[key]
    if (!lane) return []
    const state: StageState = lane.state === "complete" ? "complete"
      : status === "running" ? "running"
      : status === "cancelling" ? "stopping"
      : status === "error" && (failedLane ? key === failedLane : running === 1) ? "failed" : "stopped"
    const labels = { running: tr("Processing"), complete: tr("Complete"), failed: tr("Failed"), stopped: tr("Stopped"), stopping: tr("Stopping") }
    const count = state !== "complete" && lane.total
      ? tr(" · {0}/{1} batches", Math.min(lane.completed ?? 0, lane.total), lane.total) : ""
    return [{ ...lane, label: storedLabel(key, lane.label), key, state, statusLabel: labels[state] + count }]
  })
}

/** Native/model events own these counts; a timer only describes time since a result. */
export function requestCaption(activity: TaskActivity | undefined, now: number): string | undefined {
  const state = activity?.request
  if (!state) return undefined
  const parts: string[] = []
  if (state.active) parts.push(tr("Waiting for {0} model responses", state.active))
  if (state.queued) parts.push(tr("{0} waiting for an available slot", state.queued))
  if (state.validating) parts.push(tr("Validating {0}", state.validating))
  if (!parts.length) return undefined
  if (activity?.lastResultAt) {
    const seconds = Math.max(0, Math.floor((now - activity.lastResultAt) / 1000))
    if (seconds >= 20) parts.push(tr("Last result {0}s ago", seconds))
  }
  return parts.join(" · ")
}

export function progressCaption(activity: TaskActivity | undefined, fallback: string): string {
  const active = activeLanes(activity)
  if (!active.length) return fallback
  const current = active[0]
  const count = current.total ? tr(" · {0}/{1} batches", Math.min(current.completed ?? 0, current.total), current.total) : ""
  return current.label + count
}

/** Batch positions are not completion counts (parallel requests finish out of
 * order). Keep the exact event in details; the main card shows counts only in
 * its caption, including during verification, completion and retries.
 */
export function progressDetail(activity: TaskActivity | undefined, fallback: string): string {
  const current = activeLanes(activity)[0]
  const message = current?.message || fallback
  if (/^(?:Starting transcript proofreading: |Preparing to call |Scheduled (?:proofreading|analysis) batch |AI 正在(?:校对|提炼)|已调度(?:校对|提炼)批次)/.test(message)) {
    if (current?.label === tr("Proofread transcript")) return tr("Verify each batch against the original wording, then combine in source order")
    if (current?.label === tr("Analyze content")) return tr("Process batches independently and combine in source order")
  }
  const batch = /^Batch \d+\/\d+: (.+)$/s.exec(message)
  if (batch && /^(?:Analysis complete|Complete)$/.test(batch[1])) return tr("Finished one batch")
  const translated = translateDetail(message)
  if (batch && translated === message) return batch[1]
  if (locale() === "zh-CN") {
    const detail = translated.replace(/^第\s*\d+\s*\/\s*\d+\s*(?:批|块)(?:中)?\s*[，,:：]?\s*/, "")
    if (detail !== translated && /^(?:提炼|校对)?完成[。！!]?$/u.test(detail)) return tr("Finished one batch")
    return detail
  }
  return translated
}

export function elapsedLabel(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000))
  return `${Math.floor(seconds / 60).toString().padStart(2, "0")}:${(seconds % 60).toString().padStart(2, "0")}`
}
