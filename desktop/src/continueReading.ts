import type { Article } from "./api"

const readingTabs = ["summary", "mindmap", "transcript", "keywords", "highlights", "shownotes"] as const
type ReadingTab = typeof readingTabs[number]
export type ContinueReading = { article: Article; tab: ReadingTab; updatedAt: number }
export type SyncedPositionHint = { readingKey: string; activeTab: string; updatedAt: number }

/** Membership and manual completion come from the live library, never history. */
export function continueCandidates(
  articles: Article[],
  recent: string[],
  syncedPositions: readonly SyncedPositionHint[] = [],
): Article[] {
  const unread = articles.filter(article => !article.isRead && !article.previewId
    && typeof article.readingKey === "string" && article.readingKey.length > 0)
  const byId = new Map(unread.map(article => [article.id, article]))
  const byKey = new Map(unread.map(article => [article.readingKey!, article]))
  const ordered: Article[] = []
  const seen = new Set<string>()
  const push = (item: Article | undefined) => {
    if (!item || seen.has(item.id)) return
    seen.add(item.id)
    ordered.push(item)
  }
  for (const id of [...new Set(recent)].slice(0, 30)) push(byId.get(id))
  for (const entry of syncedPositions) {
    if (typeof entry.readingKey === "string" && Number.isSafeInteger(entry.updatedAt) && entry.updatedAt > 0) {
      push(byKey.get(entry.readingKey))
    }
  }
  return ordered.slice(0, 30)
}

export function readingSummary(value: unknown): { tab: ReadingTab; updatedAt: number } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const saved = value as Record<string, unknown>
  if (saved.version !== 1 || !Number.isSafeInteger(saved.updatedAt) || (saved.updatedAt as number) <= 0
      || (saved.updatedAt as number) > 8_640_000_000_000_000
      || !readingTabs.some(tab => tab === saved.activeTab)
      || !saved.tabs || typeof saved.tabs !== "object" || Array.isArray(saved.tabs)) return null
  const tab = saved.activeTab as ReadingTab
  const position = (saved.tabs as Record<string, unknown>)[tab]
  if (!position || typeof position !== "object") return null
  const { signature, anchor } = position as Record<string, unknown>
  if (typeof signature !== "string" || !/^p1-[0-9a-f]{16}-[0-9]+$/.test(signature)
      || !anchor || typeof anchor !== "object" || !("kind" in anchor)
      || !["top", "cue", "block"].includes(String(anchor.kind))) return null
  // The reader restores its verified anchors and map state separately on open.
  return { tab, updatedAt: saved.updatedAt as number }
}

export async function findContinueReading(
  articles: Article[],
  recent: string[],
  load: (key: string) => Promise<unknown>,
  isCurrent = () => true,
  syncedPositions: readonly SyncedPositionHint[] = [],
): Promise<ContinueReading | undefined> {
  if (!syncedPositions.length) {
    for (const article of continueCandidates(articles, recent)) {
      if (!isCurrent()) return undefined
      try {
        const summary = readingSummary(await load(article.readingKey!))
        if (!isCurrent()) return undefined
        if (summary) return { article, ...summary }
      } catch { /* One unreadable record must not prevent another article from resuming. */ }
    }
    return undefined
  }
  // When synced positions from another device exist, compare the newest local
  // candidate with the newest synced candidate and resume whichever was read later.
  const syncedByKey = new Map(syncedPositions.map(item => [item.readingKey, item.updatedAt]))
  const candidates = continueCandidates(articles, recent, syncedPositions)
  candidates.sort((a, b) => (syncedByKey.get(b.readingKey!) ?? -1) - (syncedByKey.get(a.readingKey!) ?? -1))
  for (const article of candidates) {
    if (!isCurrent()) return undefined
    try {
      const summary = readingSummary(await load(article.readingKey!))
      if (!isCurrent()) return undefined
      if (summary) return { article, ...summary }
    } catch { /* One unreadable record must not prevent another article from resuming. */ }
  }
  return undefined
}
