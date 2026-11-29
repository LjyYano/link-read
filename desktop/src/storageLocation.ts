import { tr } from "./language.ts"
import type {
  LibrarySwitchResult,
  LibraryTargetInspection,
  StorageLocationStatus,
  StorageMode,
} from "./api"

const icloudPrefixPattern = /^\/Users\/[^/]+\/Library\/Mobile Documents\/com~apple~CloudDocs(?:\/(.*))?$/
const userHomePattern = /^\/Users\/[^/]+(\/.*)?$/

export function displayLibraryPath(path: string): string {
  const trimmed = path.trim()
  if (!trimmed) return ""
  const icloudMatch = trimmed.match(icloudPrefixPattern)
  if (icloudMatch) {
    const sub = icloudMatch[1]?.replace(/^\/+/, "")
    return sub ? `iCloud Drive / ${sub}` : "iCloud Drive"
  }
  const homeMatch = trimmed.match(userHomePattern)
  if (homeMatch) {
    return `~${homeMatch[1] ?? ""}`
  }
  return trimmed
}

export function storageModeLabel(mode: StorageMode): string {
  if (mode === "icloud") return "iCloud Drive"
  if (mode === "custom") return tr("自定义文件夹")
  return tr("默认位置")
}

export function storageStatusBadge(status: StorageLocationStatus): { text: string; active: boolean } {
  if (status.envOverride) {
    return { text: tr("环境变量指定"), active: false }
  }
  if (status.isInIcloudDrive) {
    return { text: tr("iCloud Drive 同步"), active: true }
  }
  if (status.mode === "custom") {
    return { text: tr("自定义位置"), active: false }
  }
  return { text: tr("仅本机存储"), active: false }
}

export function shouldOfferMigration(inspection: LibraryTargetInspection): boolean {
  return !inspection.sameLocation
    && (inspection.currentArticleCount > 0 || inspection.currentPositionCount > 0)
}

export function defaultMigrateChoice(inspection: LibraryTargetInspection): boolean {
  if (!shouldOfferMigration(inspection)) return false
  return inspection.currentArticleCount > 0 || inspection.currentPositionCount > 0
}

export function storageSwitchNotice(result: LibrarySwitchResult): string {
  const destination = result.status.isInIcloudDrive
    ? "iCloud Drive"
    : storageModeLabel(result.status.mode)
  if (result.migratedArticles > 0 && result.skippedArticles > 0) {
    return tr(
      "已切换到 {0}（已迁移 {1} 篇文章，跳过 {2} 篇已有文章；原目录已保留作为备份）。",
      destination,
      result.migratedArticles,
      result.skippedArticles,
    )
  }
  if (result.migratedArticles > 0) {
    return tr(
      "已切换到 {0}（已迁移 {1} 篇文章，原目录已保留作为备份）。",
      destination,
      result.migratedArticles,
    )
  }
  if (result.skippedArticles > 0) {
    return tr(
      "已切换到 {0}（目标位置已包含相同文章，原目录已保留作为备份）。",
      destination,
    )
  }
  if (result.status.articleCount > 0) {
    return tr(
      "已切换到 {0}，已加载 {1} 篇文章。",
      destination,
      result.status.articleCount,
    )
  }
  return tr("已切换到 {0}。", destination)
}
