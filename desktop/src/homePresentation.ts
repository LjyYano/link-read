import { locale, tr } from "./language.ts"
import type { Article } from "./api"

const platformNames = {
  youtube: "YouTube", bilibili: "Bilibili", apple_podcasts: "Apple Podcasts", local: "Local subtitles",
} as const

/** Keep completion order and reserve a card for the current resume article when needed. */
export function selectRecentArticles(
  finished: readonly Article[], library: readonly Article[] = [], resumeId?: string, limit = 6,
): Article[] {
  if (!Number.isSafeInteger(limit) || limit <= 0) return []
  const current = new Map(library.map(article => [article.id, article]))
  const seen = new Set<string>()
  const selected: Article[] = []
  for (const article of [...finished, ...library]) {
    if (seen.has(article.id)) continue
    seen.add(article.id)
    selected.push(current.get(article.id) ?? article)
    if (selected.length === limit) break
  }
  const resume = resumeId === undefined ? undefined : current.get(resumeId)
  if (resume && !seen.has(resume.id)) selected.splice(limit - 1, 1, resume)
  return selected
}

type SourceIdentity = Partial<Pick<Article, "platform" | "author" | "durationMs">>

export function sourcePresentation({ platform, author, durationMs }: SourceIdentity, compact = false): {
  name: string; platformLabel: string; duration: string
} {
  const platformLabel = platform ? tr(platformNames[platform] ?? "") : ""
  const name = typeof author === "string" && author.trim() ? author.trim() : platformLabel
  let duration = ""
  if (typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs > 0) {
    const medium = platform === "apple_podcasts" ? tr("Audio")
      : platform === "youtube" || platform === "bilibili" ? tr("Video") : tr("Original duration")
    // A sub-minute source stays in seconds; a full minute never becomes “60 秒”.
    const time = durationMs < 60_000
      ? tr("{0} sec", Math.max(1, Math.floor(durationMs / 1000)))
      : tr("{0} min", Math.round(durationMs / 60_000))
    duration = compact ? time : tr("{0} · about {1}", medium, time)
  }
  return { name, platformLabel, duration }
}

export function updatedDatePresentation(updatedAt: number, now = new Date()): {
  label: string; title: string; dateTime: string
} | null {
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) return null
  const date = new Date(updatedAt)
  if (!Number.isFinite(date.getTime())) return null

  const year = date.getFullYear(), month = date.getMonth() + 1, day = date.getDate()
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const yesterday = new Date(today)
  yesterday.setDate(yesterday.getDate() - 1)
  const sameDay = (other: Date) => year === other.getFullYear()
    && month === other.getMonth() + 1 && day === other.getDate()
  const label = sameDay(today) ? tr("Updated today") : sameDay(yesterday) ? tr("Updated yesterday")
    : locale() === "en" ? `Updated ${new Intl.DateTimeFormat("en", {
        month: "short", day: "numeric", ...(year !== now.getFullYear() ? { year: "numeric" } : {}),
      }).format(date)}`
    : year === now.getFullYear() ? tr("Updated {0}/{1}", month, day) : tr("Updated {0}/{1}/{2}", year, month, day)
  const pad = (value: number) => String(value).padStart(2, "0")
  const title = tr("Updated {0}-{1}-{2} {3}:{4}:{5}", year, month, day, pad(date.getHours()), pad(date.getMinutes()), pad(date.getSeconds()))
  return { label, title, dateTime: date.toISOString() }
}
