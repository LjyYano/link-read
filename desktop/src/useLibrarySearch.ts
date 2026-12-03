import { useLayoutEffect, useRef, useState } from "react"
import { searchLibrary, type Library, type LibrarySearchHit } from "./api"

const emptyHits: LibrarySearchHit[] = []

export function useLibrarySearch(library: Library | undefined, query: string, delay: number, limit: number) {
  const text = query.trim()
  const enabled = Boolean(library?.articles.length && text.length >= 2)
  const request = useRef(0)
  const [finished, setFinished] = useState<{ library: Library | undefined; text: string; hits: LibrarySearchHit[] }>()

  useLayoutEffect(() => {
    const version = ++request.current
    setFinished(undefined)
    if (!enabled) return
    const timer = window.setTimeout(async () => {
      let hits = emptyHits
      try { hits = (await searchLibrary(text, limit))?.hits ?? emptyHits } catch { /* Metadata remains searchable. */ }
      if (request.current === version) setFinished({ library, text, hits })
    }, delay)
    return () => {
      request.current++
      window.clearTimeout(timer)
    }
  }, [library, text, enabled, delay, limit])

  const current = enabled && finished?.text === text && finished.library === library ? finished : undefined
  return { hits: current?.hits ?? emptyHits, pending: enabled && !current }
}
