import type { MenuUpdateStatusPayload, UpdateDownloadProgress, UpdateReleaseInfo } from "./api"
import { tr, type Locale } from "./language.ts"

export type UpdateCheckFailureReason = "timeout" | "network"
export type UpdateInstallBlocker = "tasks" | "unsavedSettings" | "journal"

export type AppUpdateStatus =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "unconfigured"; currentVersion: string }
  | { kind: "current"; currentVersion: string }
  | { kind: "available"; release: UpdateReleaseInfo; error?: string }
  | { kind: "downloading"; release: UpdateReleaseInfo; progress: UpdateDownloadProgress }
  | { kind: "ready"; release: UpdateReleaseInfo; error?: string }
  | { kind: "installing"; release: UpdateReleaseInfo }
  | { kind: "checkFailed"; currentVersion: string; reason: UpdateCheckFailureReason }

export const STARTUP_CHECK_DELAY_MS = 1500
export const PERIODIC_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000
export const RESUME_CHECK_COOLDOWN_MS = 4 * 60 * 60 * 1000

export function shouldRunBackgroundCheck(options: {
  configured: boolean
  autoCheck: boolean
  statusKind: AppUpdateStatus["kind"]
  lastCheckedAt: number | null
  now: number
  cooldownMs: number
}): boolean {
  if (!options.configured || !options.autoCheck) return false
  if (
    options.statusKind === "checking"
    || options.statusKind === "downloading"
    || options.statusKind === "installing"
  ) {
    return false
  }
  if (options.lastCheckedAt === null) return true
  return options.now - options.lastCheckedAt >= options.cooldownMs
}

export function classifyCheckFailure(error: unknown): UpdateCheckFailureReason {
  return error === "update_check_timeout" ? "timeout" : "network"
}

export function formatUpdateBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 MB"
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function downloadProgressLabel(progress: UpdateDownloadProgress): string {
  if (progress.totalBytes && progress.totalBytes > 0) {
    const percent = progress.percent ?? Math.min(100, Math.round((progress.downloadedBytes * 100) / progress.totalBytes))
    return `${formatUpdateBytes(progress.downloadedBytes)} / ${formatUpdateBytes(progress.totalBytes)} (${percent}%)`
  }
  if (progress.downloadedBytes > 0) {
    return tr("Downloaded {0}", formatUpdateBytes(progress.downloadedBytes))
  }
  return tr("Connecting to download server…")
}

export function updateErrorMessage(error: unknown, stage: "download" | "install"): string {
  if (error === "update_busy") return tr("Wait for your current tasks to finish before installing the update.")
  if (error === "update_verify_failed") {
    return tr("The downloaded update failed signature verification and was discarded. Check for updates again.")
  }
  if (error === "update_not_ready" || error === "update_not_available") {
    return tr("The cached update is no longer available. Download the update again.")
  }
  if (stage === "install") {
    return tr("Could not install the update. Make sure LinkRead is in the Applications folder.")
  }
  return tr("Could not download or verify the update. Check your connection and try again.")
}

export function installBlockerMessage(blocker?: UpdateInstallBlocker): string | undefined {
  if (blocker === "tasks") return tr("Wait for your current tasks to finish before installing the update.")
  if (blocker === "unsavedSettings") return tr("Save or discard your unsaved settings changes before upgrading.")
  if (blocker === "journal") return tr("Loading task history. Wait a moment before installing the update.")
  return undefined
}

export function localizedReleaseNotes(notes: string | null | undefined, activeLocale: Locale): string | undefined {
  const raw = notes?.trim()
  if (!raw) return undefined
  const headingPattern = /^#{1,6}\s+(Changelog|What's New|更新日志|更新内容)\s*$/gim
  const matches = [...raw.matchAll(headingPattern)]
  if (matches.length < 2) return raw
  const sections: Partial<Record<Locale, string>> = {}
  for (let index = 0; index < matches.length; index++) {
    const match = matches[index]
    const heading = (match[1] ?? "").toLowerCase()
    const targetLocale: Locale = heading === "更新日志" || heading === "更新内容" ? "zh-CN" : "en"
    const start = (match.index ?? 0) + match[0].length
    const end = index + 1 < matches.length ? (matches[index + 1].index ?? raw.length) : raw.length
    const body = raw.slice(start, end).trim()
    if (body && !sections[targetLocale]) {
      sections[targetLocale] = body
    }
  }
  return sections[activeLocale] ?? sections.en ?? sections["zh-CN"] ?? raw
}

export function menuStatusForUpdate(status: AppUpdateStatus): MenuUpdateStatusPayload {
  switch (status.kind) {
    case "checking":
      return { phase: "checking" }
    case "available":
      return { phase: "available", version: status.release.version }
    case "downloading":
      return {
        phase: "downloading",
        version: status.release.version,
        percent: status.progress.percent ?? undefined,
      }
    case "ready":
      return { phase: "ready", version: status.release.version, percent: 100 }
    case "installing":
      return { phase: "installing", version: status.release.version }
    default:
      return { phase: "idle" }
  }
}
