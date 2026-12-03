import type { LibrarySearchHit } from "./api"
import { tr } from "./language.ts"
import { highlightQueryParts } from "./quickOpenState"

export function Highlighted({ text, query }: { text: string; query: string }) {
  return <>{highlightQueryParts(text, query).map((part, index) => (
    part.match ? <mark key={index} className="quick-open-mark">{part.text}</mark> : <span key={index}>{part.text}</span>
  ))}</>
}

export function LibrarySearchSnippet({ hit, query }: { hit?: LibrarySearchHit; query: string }) {
  if (!hit || hit.matchKind === "title" || hit.matchKind === "tag") return null
  const labels = { transcript: "Transcript", summary: "Summary", keyword: "Keyword", highlight: "Highlight" }
  const label = tr(labels[hit.matchKind])
  const source = hit.timeLabel ? `${label} · ${hit.timeLabel}` : label
  return <span className="library-search-snippet" title={`${source} · ${hit.snippet}`}>
    <span className="library-search-snippet-label">{source}</span>
    <span className="library-search-snippet-text"><Highlighted text={hit.snippet} query={query} /></span>
  </span>
}
