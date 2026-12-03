import { tr } from "./language.ts"
import { useEffect, useId, useMemo, useRef, useState } from "react"
import { CircleCheck, CornerDownLeft, LoaderCircle, Search, Star, X } from "lucide-react"
import { platformNames, type Article, type ArticleOpenTarget, type Library } from "./api"
import { Cover, PlatformIcon } from "./JobCard"
import { Highlighted, LibrarySearchSnippet } from "./LibrarySearchSnippet"
import { matchQuickOpenLink, mergeLibrarySearch, quickOpenArticles, searchOpenTarget } from "./quickOpenState"
import { useLibrarySearch } from "./useLibrarySearch"
import "./quick-open.css"

export function QuickOpen({ library, error, recent, onClose, onRead, onLibrary, onRefresh, onCreateFromLink }: {
  library?: Library; error: string; recent: string[]; onClose: () => void
  onRead: (article: Article, target?: ArticleOpenTarget) => void; onLibrary: (query: string) => void; onRefresh: () => void
  onCreateFromLink?: (url: string) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState("")
  const [selectedId, setSelectedId] = useState<string>()
  const id = useId()
  const { hits, pending } = useLibrarySearch(library, query, 180, 20)
  const matches = useMemo(() => {
    const articles = library?.articles ?? []
    return mergeLibrarySearch(articles, quickOpenArticles(articles, query, recent), hits)
  }, [library, query, recent, hits])
  const linkMatch = useMemo(() => matchQuickOpenLink(query, library?.articles ?? []), [query, library])
  const createLink = onCreateFromLink && linkMatch?.kind === "create" ? linkMatch : undefined
  const visible = matches.slice(0, 12)
  const options = [
    ...visible.map(article => ({ id: `article:${article.id}`, article })),
    ...(createLink ? [{ id: "create-link", link: createLink }] : []),
  ]
  const selected = Math.max(0, options.findIndex(option => option.id === selectedId))

  function activate(option: typeof options[number]) {
    if ("article" in option) onRead(option.article, searchOpenTarget(option.article.searchHit))
    else onCreateFromLink?.(option.link.url)
  }

  useEffect(() => {
    const previous = document.activeElement
    const element = dialog.current
    element?.showModal()
    input.current?.focus()
    return () => {
      if (element?.open) element.close()
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true })
    }
  }, [])

  useEffect(() => {
    document.getElementById(`${id}-option-${selected}`)?.scrollIntoView({ block: "nearest" })
  }, [id, selected, query])

  return <dialog className="quick-open" ref={dialog} aria-labelledby={`${id}-title`}
    onCancel={event => { event.preventDefault(); onClose() }}
    onClick={event => {
      if (event.target !== event.currentTarget) return
      const bounds = event.currentTarget.getBoundingClientRect()
      if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) onClose()
    }}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return
      event.stopPropagation()
      if (event.key === "Escape" || ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k")) {
        event.preventDefault(); onClose()
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault()
        if (options.length) {
          const next = (selected + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length
          setSelectedId(options[next].id)
        }
      } else if (event.key === "Enter" && event.target === input.current) {
        event.preventDefault()
        if (options[selected]) activate(options[selected])
      }
    }}>
    <h2 id={`${id}-title`} className="quick-open-sr">{tr("Quick open")}</h2>
    <div className="quick-open-search">
      <Search size={19} aria-hidden="true" />
      <input ref={input} type="text" role="combobox" aria-label={tr("Search library")}
        aria-expanded="true" aria-autocomplete="list" aria-controls={`${id}-results`}
        aria-activedescendant={options.length ? `${id}-option-${selected}` : undefined}
        placeholder={tr("Search titles, keywords, summaries, or transcripts")} value={query}
        onChange={event => { setQuery(event.target.value); setSelectedId(undefined) }} autoComplete="off" spellCheck={false} />
      <button className="icon-button" type="button" aria-label={tr("Close quick open")} title={tr("Close (Esc)")} onClick={onClose}><X size={17} /></button>
    </div>
    <div className="quick-open-section" aria-live="polite">
      {!query.trim() ? tr("Recent articles")
        : !matches.length && createLink ? tr("Add to library") : pending && !matches.length ? null : tr("{0} matches", matches.length)}
    </div>
    <ul className="quick-open-results" id={`${id}-results`} role="listbox" aria-label={tr("Articles")}>
      {options.map((option, index) => (
        <li key={option.id} id={`${id}-option-${index}`} role="option"
          data-quick-open-action={"link" in option ? "create-link" : undefined}
          aria-selected={index === selected} onPointerMove={() => setSelectedId(option.id)}
          onClick={() => activate(option)}>
          {"article" in option ? <>
            <span className="quick-open-thumb" data-platform={option.article.platform} aria-hidden="true">
              <Cover {...option.article} localOnly />
            </span>
            <span className="quick-open-text">
              <strong><Highlighted text={option.article.title} query={query} /></strong>
              <small>
                <PlatformIcon platform={option.article.platform} />
                <span><Highlighted text={[option.article.author, option.article.category, platformNames[option.article.platform]].filter(Boolean).join(" · ")}
                  query={query} /></span>
              </small>
              <LibrarySearchSnippet hit={option.article.searchHit} query={query} />
            </span>
            <span className="quick-open-flags">
              {option.article.isStarred && <Star className="shelf-status-star" size={14} fill="currentColor" role="img" aria-label={tr("Starred")} />}
              {option.article.isRead && <CircleCheck className="shelf-status-read" size={14} role="img" aria-label={tr("Read")} />}
            </span>
          </> : <>
            <span className="quick-open-thumb" aria-hidden="true">
              <span className="quick-open-action-badge"><PlatformIcon platform={option.link.platform} /></span>
            </span>
            <span className="quick-open-text">
              <strong>{tr("New article from this link")}</strong>
              <small><span>{option.link.url}</span></small>
            </span>
          </>}
          {index === selected && <CornerDownLeft className="quick-open-enter" size={15} aria-hidden="true" />}
        </li>
      ))}
    </ul>
    {!options.length && !error && <div className="quick-open-empty" role="status">
      {!library ? <><LoaderCircle className="spin" size={18} />{tr("Loading library…")}</>
        : pending ? <><LoaderCircle className="spin" size={18} />{tr("Searching library…")}</>
        : query.trim() ? tr("No matching articles")
        : tr("Your library is empty")}
    </div>}
    {error && <div className="quick-open-error" role="status">
      <span>{library ? tr("Could not update the library") : tr("Could not load the library")}</span>
      <button type="button" className="text-button" onClick={onRefresh}>{tr("Reload")}</button>
    </div>}
    <footer className="quick-open-footer">
      <div className="quick-open-hints" aria-label={tr("Keyboard shortcuts")}>
        <span><kbd>↑↓</kbd> {tr("Select")}</span>
        <span><kbd>↵</kbd> {tr("Open")}</span>
        <span><kbd>Esc</kbd> {tr("Close")}</span>
      </div>
      <button type="button" className="text-button" onClick={() => onLibrary(query)}>
        {matches.length > visible.length ? tr("View all {0}", matches.length) : tr("View library")}
      </button>
    </footer>
  </dialog>
}
