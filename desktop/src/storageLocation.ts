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
  if (mode === "custom") return tr("Custom folder")
  return tr("Default location")
}

export function storageStatusBadge(status: StorageLocationStatus): { text: string; active: boolean } {
  if (status.envOverride) {
    return { text: tr("Set by environment"), active: false }
  }
  if (status.isInIcloudDrive) {
    return { text: tr("iCloud Drive sync"), active: true }
  }
  if (status.mode === "custom") {
    return { text: tr("Custom location"), active: false }
  }
  return { text: tr("Local only"), active: false }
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
      "Switched to {0} ({1} articles migrated, {2} existing skipped; previous folder kept as backup).",
      destination,
      result.migratedArticles,
      result.skippedArticles,
    )
  }
  if (result.migratedArticles > 0) {
    return tr(
      "Switched to {0} ({1} articles migrated; previous folder kept as backup).",
      destination,
      result.migratedArticles,
    )
  }
  if (result.skippedArticles > 0) {
    return tr(
      "Switched to {0} (target already contained these articles; previous folder kept as backup).",
      destination,
    )
  }
  if (result.status.articleCount > 0) {
    return tr(
      "Switched to {0} ({1} articles loaded).",
      destination,
      result.status.articleCount,
    )
  }
  return tr("Switched to {0}.", destination)
}
