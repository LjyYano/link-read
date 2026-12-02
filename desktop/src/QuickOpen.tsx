import { tr } from "./language.ts"
import { useEffect, useId, useMemo, useRef, useState } from "react"
import { CircleCheck, CornerDownLeft, LoaderCircle, Search, Star, X } from "lucide-react"
import { platformNames, type Article, type Library } from "./api"
import { Cover, PlatformIcon } from "./JobCard"
import { highlightQueryParts, quickOpenArticles } from "./quickOpenState"
import "./quick-open.css"

function Highlighted({ text, query }: { text: string; query: string }) {
  const parts = highlightQueryParts(text, query)
  return <>{parts.map((part, index) => (
    part.match ? <mark key={index} className="quick-open-mark">{part.text}</mark> : <span key={index}>{part.text}</span>
  ))}</>
}

export function QuickOpen({ library, error, recent, onClose, onRead, onLibrary, onRefresh }: {
  library?: Library; error: string; recent: string[]; onClose: () => void
  onRead: (article: Article) => void; onLibrary: (query: string) => void; onRefresh: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState("")
  const [selectedId, setSelectedId] = useState<string>()
  const id = useId()
  const matches = useMemo(() => quickOpenArticles(library?.articles ?? [], query, recent), [library, query, recent])
  const visible = matches.slice(0, 12)
  const selected = Math.max(0, visible.findIndex(article => article.id === selectedId))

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
      if (event.nativeEvent.isComposing) return
      event.stopPropagation()
      if (event.key === "Escape" || ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k")) {
        event.preventDefault(); onClose()
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault()
        if (visible.length) {
          const next = (selected + (event.key === "ArrowDown" ? 1 : -1) + visible.length) % visible.length
          setSelectedId(visible[next].id)
        }
      } else if (event.key === "Enter" && event.target === input.current) {
        event.preventDefault()
        if (visible[selected]) onRead(visible[selected])
      }
    }}>
    <h2 id={`${id}-title`} className="quick-open-sr">{tr("Quick open")}</h2>
    <div className="quick-open-search">
      <Search size={19} aria-hidden="true" />
      <input ref={input} type="text" role="combobox" aria-label={tr("Search library")}
        aria-expanded="true" aria-autocomplete="list" aria-controls={`${id}-results`}
        aria-activedescendant={visible.length ? `${id}-option-${selected}` : undefined}
        placeholder={tr("Search by title, author, category, or source")} value={query}
        onChange={event => { setQuery(event.target.value); setSelectedId(undefined) }} autoComplete="off" spellCheck={false} />
      <button className="icon-button" type="button" aria-label={tr("Close quick open")} title={tr("Close (Esc)")} onClick={onClose}><X size={17} /></button>
    </div>
    <div className="quick-open-section" aria-live="polite">
      {query.trim() ? tr("{0} matches", matches.length) : tr("Recent articles")}
    </div>
    <ul className="quick-open-results" id={`${id}-results`} role="listbox" aria-label={tr("Articles")}>
      {visible.map((article, index) => {
        const meta = [article.author, article.category, platformNames[article.platform]].filter(Boolean).join(" · ")
        return <li key={article.id} id={`${id}-option-${index}`} role="option"
          aria-selected={index === selected} onPointerMove={() => setSelectedId(article.id)}
          onClick={() => onRead(article)}>
          <span className="quick-open-thumb" data-platform={article.platform} aria-hidden="true">
            <Cover {...article} />
          </span>
          <span className="quick-open-text">
            <strong><Highlighted text={article.title} query={query} /></strong>
            <small>
              <PlatformIcon platform={article.platform} />
              <span><Highlighted text={meta} query={query} /></span>
            </small>
          </span>
          <span className="quick-open-flags">
            {article.isStarred && <Star className="shelf-status-star" size={14} fill="currentColor" role="img" aria-label={tr("Starred")} />}
            {article.isRead && <CircleCheck className="shelf-status-read" size={14} role="img" aria-label={tr("Read")} />}
          </span>
          {index === selected && <CornerDownLeft className="quick-open-enter" size={15} aria-hidden="true" />}
        </li>
      })}
    </ul>
    {!visible.length && !error && <div className="quick-open-empty" role="status">
      {!library ? <><LoaderCircle className="spin" size={18} />{tr("Loading library…")}</>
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
