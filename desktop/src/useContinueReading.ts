import { useEffect, useState } from "react"
import { listReadingPositions, loadReadingPosition, type Article, type SyncedReadingPosition } from "./api"
import { findContinueReading, type ContinueReading } from "./continueReading"

export function useContinueReading(
  articles: Article[] | undefined,
  recent: string[],
  enabled: boolean,
  refreshNonce = 0,
) {
  const [resume, setResume] = useState<ContinueReading>()
  useEffect(() => {
    if (!enabled || !articles) return
    let current = true
    void (async () => {
      let synced: SyncedReadingPosition[] = []
      try {
        synced = await listReadingPositions()
      } catch {
        // Fall back to local recent history when synced position listing is unavailable.
      }
      if (!current) return
      const value = await findContinueReading(articles, recent, loadReadingPosition, () => current, synced)
      if (current) setResume(value)
    })()
    return () => { current = false }
  }, [articles, recent, enabled, refreshNonce])
  // Immediately hide a removed, replaced or completed item while a new lookup
  // runs. Background results cannot resurrect it after the library changes.
  const article = resume && articles?.find(item => item.id === resume.article.id
    && !item.isRead && !item.previewId && item.readingKey === resume.article.readingKey)
  return article && resume ? { ...resume, article } : undefined
}
