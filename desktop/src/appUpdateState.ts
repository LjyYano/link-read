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
    return tr("已下载 {0}", formatUpdateBytes(progress.downloadedBytes))
  }
  return tr("正在连接下载服务器…")
}

export function updateErrorMessage(error: unknown, stage: "download" | "install"): string {
  if (error === "update_busy") return tr("请等当前任务结束后再安装更新。")
  if (error === "update_verify_failed") {
    return tr("更新包签名校验未通过，已放弃该文件，请重新检查更新。")
  }
  if (error === "update_not_ready" || error === "update_not_available") {
    return tr("更新缓存已失效，请重新下载更新。")
  }
  if (stage === "install") {
    return tr("无法安装更新。请确认 LinkRead 已放在「应用程序」文件夹中。")
  }
  return tr("无法下载或验证更新，请检查网络后重试。")
}

export function installBlockerMessage(blocker?: UpdateInstallBlocker): string | undefined {
  if (blocker === "tasks") return tr("请等当前任务结束后再安装更新。")
  if (blocker === "unsavedSettings") return tr("设置中有未保存的修改，请先保存或放弃后再升级。")
  if (blocker === "journal") return tr("正在读取任务记录，请稍候再安装更新。")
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
  return sections[activeLocale] ?? sections[activeLocale === "zh-CN" ? "en" : "zh-CN"] ?? raw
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
