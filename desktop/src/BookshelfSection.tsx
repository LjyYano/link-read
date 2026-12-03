import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react"
import {
  ArrowDownToLine, ArrowUpRight, BookOpen, Circle, CircleAlert, CircleCheck, FolderOpen, LayoutGrid,
  ArrowDownWideNarrow, House, LoaderCircle, MoreHorizontal, Pencil, Plus, Search, Sparkles, Star, Tag, Trash2, X,
} from "lucide-react"
import { exportArticle, openVideo, revealArticle, type Article, type ArticleOpenTarget, type ExportFormat, type Library } from "./api"
import { ConfirmDialog } from "./ConfirmDialog"
import { ArticleUpdatedAt, Cover, PlatformIcon, SourceDetails } from "./JobCard"
import { tr } from "./language.ts"
import {
  articleState, defaultShelfFilters, filterArticles, searchArticles, shelfCategories, shelfCounts, shelfPlatformCounts, shelfTags, sortArticles,
  type PlatformFilter, type ReadFilter, type ShelfFilters, type ShelfSort,
} from "./libraryState"
import { LibrarySearchSnippet } from "./LibrarySearchSnippet"
import { menuNavigation } from "./menu"
import { shortcutLabel } from "./readerProtocol"
import type { ChangeArticleState } from "./ReadingActions"
import { ShelfSelect, type ShelfSelectOption } from "./ShelfSelect"
import { mergeLibrarySearch, searchOpenTarget, type MatchedArticle } from "./quickOpenState"
import { useLibrarySearch } from "./useLibrarySearch"

export type ArticleListProps = {
  library: Library | undefined
  error: string
  onRead: (article: Article, target?: ArticleOpenTarget) => void
  onRefresh: () => void
  onDelete: (id: string) => Promise<void>
  onRegenerate: (article: Article) => Promise<void>
  onStateChange: ChangeArticleState
  onEdit?: (article: Article) => void
  onExportMarkdown?: (article: Article) => void
}

export function ArticleActions({ article, onDelete, onRegenerate, onEdit, onExportMarkdown, onStateChange, contextMenu, onContextMenuClose }: {
  article: Article
  onDelete: (id: string) => Promise<void>
  onRegenerate: (article: Article) => Promise<void>
  onEdit?: (article: Article) => void
  onExportMarkdown?: (article: Article) => void
  onStateChange?: ChangeArticleState
  contextMenu?: { x: number; y: number } | null
  onContextMenuClose?: () => void
}) {
  const [open, setOpen] = useState(false)
  const [pending, setPending] = useState(false)
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false)
  const [error, setError] = useState("")
  const container = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const [menuLayout, setMenuLayout] = useState<CSSProperties>()
  const isOpen = open || Boolean(contextMenu)

  function closeMenu() {
    setOpen(false)
    onContextMenuClose?.()
  }

  useLayoutEffect(() => {
    if (!isOpen) return
    function place() {
      if (!panel.current) return
      if (contextMenu) {
        const width = panel.current.offsetWidth || 200
        const height = panel.current.scrollHeight || 260
        const margin = 10
        const left = Math.max(margin, Math.min(contextMenu.x, window.innerWidth - width - margin))
        const below = window.innerHeight - contextMenu.y - margin
        const above = contextMenu.y - margin
        const upwards = below < height && above > below
        const top = upwards
          ? Math.max(margin, contextMenu.y - Math.min(height, above))
          : Math.max(margin, Math.min(contextMenu.y, window.innerHeight - Math.min(height, window.innerHeight - 2 * margin) - margin))
        setMenuLayout({
          position: "fixed",
          left,
          top,
          right: "auto",
          insetBlockStart: "auto",
          insetBlockEnd: "auto",
          maxHeight: Math.max(120, upwards ? above : below),
          overflowY: "auto",
          zIndex: 50,
        })
        return
      }
      if (!trigger.current) return
      const anchor = trigger.current.getBoundingClientRect()
      const workspace = trigger.current.closest(".workspace")?.getBoundingClientRect()
      const top = Math.max(0, workspace?.top ?? 0) + 8
      const bottom = Math.min(window.innerHeight, workspace?.bottom ?? window.innerHeight) - 8
      const above = Math.max(0, anchor.top - top - 5), below = Math.max(0, bottom - anchor.bottom - 5)
      const upwards = below < panel.current.scrollHeight + 2 && above > below
      const height = Math.min(panel.current.scrollHeight + 2, upwards ? above : below)
      setMenuLayout({
        position: "fixed",
        insetBlockStart: upwards ? Math.max(top, anchor.top - 5 - height) : anchor.bottom + 5,
        insetBlockEnd: "auto",
        insetInlineEnd: Math.max(8, window.innerWidth - anchor.right),
        maxHeight: upwards ? above : below,
        overflowY: "auto",
      })
    }
    place()
    window.addEventListener("resize", place)
    window.addEventListener("scroll", place, true)
    return () => { window.removeEventListener("resize", place); window.removeEventListener("scroll", place, true) }
  }, [isOpen, contextMenu, error])

  useEffect(() => {
    if (!isOpen) return
    panel.current?.querySelector("button")?.focus({ preventScroll: true })
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !container.current?.contains(event.target)) {
        setOpen(false)
        onContextMenuClose?.()
      }
    }
    document.addEventListener("pointerdown", outside)
    return () => document.removeEventListener("pointerdown", outside)
  }, [isOpen, onContextMenuClose])

  function focusFallbackAfterRowRemoval(row: Element | null | undefined, bookshelf: Element | null | undefined, neighbors: (Element | null | undefined)[]) {
    requestAnimationFrame(() => {
      if (trigger.current?.isConnected) {
        trigger.current.focus({ preventScroll: true })
      } else if (bookshelf?.isConnected) {
        const next = neighbors.find(element => element?.isConnected && element !== row)?.querySelector<HTMLButtonElement>(".shelf-article-link")
        const fallback = [
          bookshelf.querySelector<HTMLButtonElement>(".shelf-star-filter[aria-pressed='true']"),
          ...bookshelf.querySelectorAll<HTMLButtonElement>(".shelf-select-trigger[data-active='true']"),
          ...bookshelf.querySelectorAll<HTMLButtonElement>(".shelf-select-trigger"),
          bookshelf.previousElementSibling?.querySelector<HTMLButtonElement>(".library-nav-channels [aria-pressed='true']"),
          bookshelf.querySelector<HTMLButtonElement>(".bookshelf-create"),
        ].find(button => button?.getClientRects().length)
        ;(next ?? fallback)?.focus()
      }
    })
  }

  async function perform(action: () => Promise<unknown>) {
    const menu = container.current
    const button = trigger.current
    const row = button?.closest(".shelf-row")
    const bookshelf = row?.closest(".bookshelf-page")
    const neighbors = [row?.nextElementSibling, row?.previousElementSibling]
    setPending(true)
    setError("")
    try {
      await action()
      closeMenu()
      requestAnimationFrame(() => {
        if (document.activeElement !== document.body && !menu?.contains(document.activeElement)) return
        if (button?.isConnected) {
          button.focus({ preventScroll: true })
        } else {
          focusFallbackAfterRowRemoval(row, bookshelf, neighbors)
        }
      })
    } catch (failure) {
      setError(String(failure))
    } finally {
      setPending(false)
    }
  }

  function save(format: ExportFormat) {
    if (format === "markdown" && onExportMarkdown) {
      closeMenu(); trigger.current?.focus(); onExportMarkdown(article); return
    }
    void perform(() => exportArticle(article.id, format))
  }

  async function confirmRemove() {
    const button = trigger.current
    const row = button?.closest(".shelf-row")
    const bookshelf = row?.closest(".bookshelf-page")
    const neighbors = [row?.nextElementSibling, row?.previousElementSibling]
    await onDelete(article.id)
    setConfirmDeleteOpen(false)
    focusFallbackAfterRowRemoval(row, bookshelf, neighbors)
  }

  const sourceUrl = article.sourceUrl
  const { isRead, isStarred } = articleState(article)
  const ReadIcon = isRead ? CircleCheck : Circle
  return (
    <div className="shelf-overflow" ref={container} onBlur={event => {
      if (!pending && event.relatedTarget && !container.current?.contains(event.relatedTarget)) closeMenu()
    }} onKeyDown={event => {
      if (isOpen && menuNavigation(event)) return
      if (event.key !== "Escape" || !isOpen) return
      event.stopPropagation()
      closeMenu()
      trigger.current?.focus()
    }}>
      <button ref={trigger} className="icon-button shelf-overflow-button" type="button" title={tr("More actions")}
        aria-label={tr("More actions for {0}", article.title)} aria-expanded={isOpen} onClick={() => {
          setError("")
          if (isOpen) closeMenu()
          else setOpen(true)
        }}>
        <MoreHorizontal size={18} />
      </button>
      {isOpen && <div ref={panel} style={menuLayout} className="shelf-overflow-panel" aria-label={tr("Article actions")} role="group" data-action-menu>
        {onStateChange && <>
          <button type="button" disabled={pending} onClick={() => void perform(() => onStateChange(article.id, { isRead: !isRead }))}>
            <ReadIcon size={15} aria-hidden="true" /> {isRead ? tr("Mark unread") : tr("Mark complete")}
          </button>
          <button type="button" disabled={pending} onClick={() => void perform(() => onStateChange(article.id, { isStarred: !isStarred }))}>
            <Star size={15} fill={isStarred ? "currentColor" : "none"} aria-hidden="true" /> {isStarred ? tr("Unstar") : tr("Star")}
          </button>
          <div className="menu-separator" role="separator" />
        </>}
        <button type="button" disabled={pending} onClick={() => void perform(() => onRegenerate(article))}>
          <Sparkles size={15} /> {article.hasAnalysis === false ? tr("Enrich article with AI") : tr("Regenerate")}
        </button>
        {onEdit && <button type="button" disabled={pending} onClick={() => { closeMenu(); trigger.current?.focus(); onEdit(article) }}>
          <Pencil size={15} /> {tr("Edit details")}
        </button>}
        <div className="menu-separator" role="separator" />
        <button type="button" disabled={pending} onClick={() => save("html")}><ArrowDownToLine size={15} /> {tr("Export HTML")}</button>
        <button type="button" disabled={pending} onClick={() => save("markdown")}><ArrowDownToLine size={15} /> {tr("Export Markdown")}</button>
        <button type="button" disabled={pending} onClick={() => void perform(() => revealArticle(article.id))}>
          <FolderOpen size={15} /> {tr("Show in Finder")}
        </button>
        {sourceUrl && <button type="button" disabled={pending} onClick={() => void perform(() => openVideo(sourceUrl))}>
          <ArrowUpRight size={15} /> {article.platform === "apple_podcasts" ? tr("Open original episode") : tr("Open original video")}
        </button>}
        <div className="menu-separator" role="separator" />
        <button className="shelf-delete" type="button" disabled={pending} onClick={() => { closeMenu(); setConfirmDeleteOpen(true) }}>
          <Trash2 size={15} /> {tr("Delete article")}
        </button>
        {error && <p role="alert" className="shelf-overflow-error">{error}</p>}
      </div>}
      {confirmDeleteOpen && (
        <ConfirmDialog
          title={tr("Delete article")}
          message={tr("Permanently delete “") + article.title + tr("”?\nThis deletes the local subtitles, AI notes, and HTML article.")}
          confirmLabel={tr("Delete article")}
          danger
          onConfirm={confirmRemove}
          onCancel={() => setConfirmDeleteOpen(false)}
        />
      )}
    </div>
  )
}

function ArticleStatus({ article }: { article: Article }) {
  const { isRead, isStarred } = articleState(article)
  if (!isRead && !isStarred) return null
  return <span className="shelf-article-status">
    {isRead && <span className="shelf-status-read" role="img" aria-label={tr("Read")} title={tr("Read")}>
      <CircleCheck size={14} aria-hidden="true" />
    </span>}
    {isStarred && <span className="shelf-status-star" role="img" aria-label={tr("Starred")} title={tr("Starred")}>
      <Star size={13} fill="currentColor" aria-hidden="true" />
    </span>}
  </span>
}

function ArticleRow({ article, search, selected, onRead, onDelete, onRegenerate, onStateChange, onEdit, onExportMarkdown }: {
  article: MatchedArticle
  search: string
  selected: boolean
  onRead: ArticleListProps["onRead"]
  onDelete: (id: string) => Promise<void>
  onRegenerate: (article: Article) => Promise<void>
  onStateChange: ChangeArticleState
  onEdit?: (article: Article) => void
  onExportMarkdown?: (article: Article) => void
}) {
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null)
  return (
    <li className="shelf-row" data-platform={article.platform} data-article-id={article.id} data-selected={selected}
      onContextMenu={event => {
        if (event.target instanceof Element && event.target.closest("[data-action-menu]")) return
        event.preventDefault()
        setContextMenu({ x: event.clientX, y: event.clientY })
      }}>
      <button type="button" className="shelf-article-link" aria-current={selected || undefined} onClick={event => {
        event.currentTarget.focus({ preventScroll: true })
        onRead(article, searchOpenTarget(article.searchHit))
      }}>
        <span className="shelf-media"><Cover {...article} withBackdrop /></span>
        <span className="shelf-article-info">
          <span className="shelf-article-heading">
            <span className="shelf-article-title" title={article.title}>{article.title}</span>
            <ArticleStatus article={article} />
          </span>
          <span className="shelf-article-meta">
            <SourceDetails {...article} compact />
            <ArticleUpdatedAt value={article.updatedAt} />
            {article.hasAnalysis === false && <span className="shelf-raw">{tr("Raw transcript")}</span>}
          </span>
          <LibrarySearchSnippet hit={article.searchHit} query={search} />
        </span>
      </button>
      <ArticleActions article={article} onDelete={onDelete} onRegenerate={onRegenerate} onEdit={onEdit}
        onExportMarkdown={onExportMarkdown} onStateChange={onStateChange}
        contextMenu={contextMenu} onContextMenuClose={() => setContextMenu(null)} />
    </li>
  )
}

export function ArticleCard({ article, onRead, onDelete, onRegenerate, onStateChange, onEdit, onExportMarkdown }: {
  article: Article
  onRead: (article: Article) => void
  onDelete: (id: string) => Promise<void>
  onRegenerate: (article: Article) => Promise<void>
  onStateChange: ChangeArticleState
  onEdit?: (article: Article) => void
  onExportMarkdown?: (article: Article) => void
}) {
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null)
  return (
    <li className="article-card" data-platform={article.platform} data-article-id={article.id}
      onContextMenu={event => {
        if (event.target instanceof Element && event.target.closest("[data-action-menu]")) return
        event.preventDefault()
        setContextMenu({ x: event.clientX, y: event.clientY })
      }}>
      <button type="button" className="article-card-link" onClick={() => onRead(article)}>
        <span className="article-card-media"><Cover {...article} withBackdrop editorial /></span>
        <span className="article-card-info">
          <span className="article-card-title" title={article.title}>{article.title}</span>
          <SourceDetails {...article} compact />
        </span>
      </button>
      <div className="article-card-footer">
        <ArticleUpdatedAt value={article.updatedAt} />
        <ArticleStatus article={article} />
        <ArticleActions article={article} onDelete={onDelete} onRegenerate={onRegenerate} onEdit={onEdit}
          onExportMarkdown={onExportMarkdown} onStateChange={onStateChange}
          contextMenu={contextMenu} onContextMenuClose={() => setContextMenu(null)} />
      </div>
    </li>
  )
}

export function LibraryState({ library, error, onRefresh }: Pick<ArticleListProps, "library" | "error" | "onRefresh">) {
  if (error) return (
    <div className="shelf-state shelf-state-error" role="alert">
      <CircleAlert size={19} /><span>{error}</span><button className="secondary" type="button" onClick={onRefresh}>{tr("Reload")}</button>
    </div>
  )
  if (!library) return <div className="shelf-state" role="status"><LoaderCircle className="spin" size={19} /><span>{tr("Loading library…")}</span></div>
  if (library.unavailable) return <p className="shelf-warning" role="status">{library.unavailable} {tr("articles unavailable")}</p>
  return null
}

function shelfFilterOptions(matching: Article[], filters: ShelfFilters, counts = shelfCounts(
  filterArticles(matching, { ...filters, read: "all", starred: false }), filters.starred,
)) {
  const platformCounts = shelfPlatformCounts(matching, filters)
  const readOptions: ShelfSelectOption<ReadFilter>[] = [
    { key: "all", label: tr("All statuses"), count: counts.all, icon: <BookOpen size={15} strokeWidth={1.8} /> },
    { key: "unread", label: tr("Unread"), count: counts.unread, icon: <Circle size={15} strokeWidth={1.8} /> },
    { key: "completed", label: tr("Read"), count: counts.completed, icon: <CircleCheck size={15} strokeWidth={1.8} /> },
  ]
  const channelOptions: ShelfSelectOption<PlatformFilter>[] = [
    { key: "all", label: tr("All channels"), count: platformCounts.all, icon: <LayoutGrid size={15} strokeWidth={1.8} /> },
    { key: "youtube", label: "YouTube", count: platformCounts.youtube, icon: <PlatformIcon platform="youtube" /> },
    { key: "bilibili", label: tr("Bilibili"), count: platformCounts.bilibili, icon: <PlatformIcon platform="bilibili" /> },
    { key: "apple_podcasts", label: tr("Apple Podcasts"), count: platformCounts.apple_podcasts, icon: <PlatformIcon platform="apple_podcasts" /> },
    { key: "local", label: tr("Local subtitles"), count: platformCounts.local, icon: <PlatformIcon platform="local" /> },
  ]
  return { counts, readOptions, channelOptions }
}

function topicOptions(label: string, options: { key: string; count: number }[], current: string, icon: ReactNode): ShelfSelectOption<string>[] {
  return [
    { key: "", label, icon },
    ...options.map(entry => ({ ...entry, label: entry.key, icon })),
    ...(current && !options.some(entry => entry.key === current) ? [{ key: current, label: current, count: 0, icon }] : []),
  ]
}

export function useBookshelfSearch(library: Library | undefined, search: string) {
  const { hits, pending } = useLibrarySearch(library, search, 200, 40)
  const matching = useMemo(() => {
    const articles = library?.articles ?? []
    return mergeLibrarySearch(articles, searchArticles(articles, search), hits)
  }, [library, search, hits])
  return { matching, pending }
}

export function LibraryNavigation({ matching, filters, home, onHome, onCreate, onFilters, footer }: {
  matching: Article[]
  filters: ShelfFilters
  home: boolean
  onHome: () => void
  onCreate: () => void
  onFilters: (filters: ShelfFilters) => void
  footer: ReactNode
}) {
  const viewCounts = shelfCounts(filterArticles(matching, { ...filters, read: "all", starred: false }), false)
  const { readOptions, channelOptions } = shelfFilterOptions(matching, filters, viewCounts)

  return (
    <nav className="library-navigation" aria-label={tr("Library navigation")}>
      <div className="library-nav-scroll">
        <button className="library-nav-create" type="button" onClick={onCreate}>
          <Plus size={15} strokeWidth={2.2} aria-hidden="true" />
          <span>{tr("New article")}</span>
          <kbd>{shortcutLabel("⌘N", "Ctrl+N")}</kbd>
        </button>
        <button className="library-nav-item" type="button" aria-current={home ? "page" : undefined} onClick={onHome}>
          <House size={16} aria-hidden="true" /><span>{tr("Home")}</span>
        </button>
        <div className="library-nav-filters" role="group" aria-label={tr("Reading status")}>
          {readOptions.map(option => <button className="library-nav-item" key={option.key} type="button"
            aria-pressed={!home && !filters.starred && filters.read === option.key}
            disabled={option.key !== "all" && option.count === 0 && (home || filters.starred || filters.read !== option.key)}
            onClick={() => onFilters({ ...filters, read: option.key, starred: false })}>
            <span className="shelf-select-icon" aria-hidden="true">{option.icon}</span>
            <span>{option.key === "all" ? tr("All articles") : option.label}</span>
            <span className="library-nav-count">{option.count}</span>
          </button>)}
          <button className="library-nav-item" type="button" aria-pressed={!home && filters.starred}
            disabled={viewCounts.starred === 0 && (home || !filters.starred)}
            onClick={() => onFilters({ ...filters, read: "all", starred: true })}>
            <Star size={16} fill={!home && filters.starred ? "currentColor" : "none"} aria-hidden="true" />
            <span>{tr("Starred")}</span>
            <span className="library-nav-count">{viewCounts.starred}</span>
          </button>
        </div>
        <div className="library-nav-channels" role="group" aria-labelledby="library-channels-label">
          <div className="library-nav-label" id="library-channels-label">{tr("Channels")}</div>
          {channelOptions.map(option => <button className="library-nav-item" key={option.key} type="button"
            aria-pressed={!home && filters.platform === option.key} disabled={option.count === 0 && (home || filters.platform !== option.key)}
            onClick={() => onFilters({ ...filters, platform: option.key })}>
            <span className="shelf-select-icon" aria-hidden="true">{option.icon}</span>
            <span>{option.label}</span>
            <span className="library-nav-count">{option.count}</span>
          </button>)}
        </div>
      </div>
      <div className="personal-footer">{footer}</div>
    </nav>
  )
}

export function Bookshelf({
  library, error, onRead, onRefresh, onDelete, onRegenerate, onStateChange, onCreate, search, onSearch, filters, onFilters, matching, pending,
  onEdit, onExportMarkdown, selectedId, scrollRef, onScroll,
}: ArticleListProps & {
  onCreate: () => void; search: string; onSearch: (text: string) => void
  filters: ShelfFilters; onFilters: (filters: ShelfFilters) => void
  matching: MatchedArticle[]
  pending: boolean
  selectedId?: string
  scrollRef: RefObject<HTMLDivElement | null>
  onScroll: () => void
}) {
  const searchField = useRef<HTMLInputElement>(null)
  const articles = sortArticles(filterArticles(matching, filters), filters.sort)
  const { category = "", tag = "", sort = "updated" } = filters
  const filtered = Boolean(search.trim() || filters.read !== "all" || filters.starred || filters.platform !== "all" || category || tag)
  const { counts, readOptions, channelOptions } = shelfFilterOptions(matching, filters)
  const all = library?.articles ?? []
  const categoryOptions = topicOptions(tr("All categories"), shelfCategories(matching, filters), category, <LayoutGrid size={15} />)
  const tagOptions = topicOptions(tr("All tags"), shelfTags(matching, filters), tag, <Tag size={15} />)
  const sortOptions: ShelfSelectOption<ShelfSort>[] = [
    { key: "updated", label: tr("Recently updated"), icon: <ArrowDownWideNarrow size={15} /> },
    { key: "published", label: tr("Publish date"), icon: <ArrowDownWideNarrow size={15} /> },
    { key: "duration_desc", label: tr("Longest first"), icon: <ArrowDownWideNarrow size={15} /> },
    { key: "duration_asc", label: tr("Shortest first"), icon: <ArrowDownWideNarrow size={15} /> },
  ]

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.altKey) return
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "f") return
      if (selectedId && !searchField.current?.closest(".bookshelf-page")?.contains(document.activeElement)) return
      if (document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return
      if (!searchField.current) return
      event.preventDefault()
      searchField.current.focus()
      searchField.current.select()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [selectedId])

  function clearSearch() {
    onSearch("")
    searchField.current?.focus()
  }

  function resetFilters() {
    clearSearch()
    onFilters({ ...defaultShelfFilters, sort })
  }

  return (
    <section className="bookshelf-page" id="bookshelf-pane" aria-labelledby="bookshelf-title">
      <div className="bookshelf-controls">
        <header className="bookshelf-title">
          <h1 id="bookshelf-title">{tr("Library")}</h1>
          {library && <span className="bookshelf-count" aria-label={tr("{0} articles", articles.length)}>{articles.length}</span>}
        </header>
        {library && library.articles.length > 0 && <div className="shelf-toolbar">
          <div className="shelf-filters" role="group" aria-label={tr("Filter articles")}>
            <div className="shelf-read-filter"><ShelfSelect label={tr("Reading status")} value={filters.read} options={readOptions}
              onChange={read => onFilters({ ...filters, read })} /></div>
            <div className="shelf-channel-filter"><ShelfSelect label={tr("Channel")} value={filters.platform} options={channelOptions}
              onChange={platform => onFilters({ ...filters, platform })} /></div>
            <button className="shelf-star-filter" type="button" aria-pressed={filters.starred} title={tr("Starred")}
              onClick={() => onFilters({ ...filters, starred: !filters.starred })}>
              <Star size={14} aria-hidden="true" fill={filters.starred ? "currentColor" : "none"} />
              <span className="shelf-star-label">{tr("Starred")}</span><span className="shelf-filter-count">{counts.starred}</span>
            </button>
            {(category || all.some(article => article.category.trim())) && <div className="shelf-topic-filter">
              <ShelfSelect label={tr("Category")} value={category} options={categoryOptions}
                onChange={category => onFilters({ ...filters, category })} />
            </div>}
            {(tag || all.some(article => article.tags?.length)) && <div className="shelf-topic-filter">
              <ShelfSelect label={tr("Tag")} value={tag} options={tagOptions}
                onChange={tag => onFilters({ ...filters, tag })} />
            </div>}
            <div className="shelf-sort">
              <ShelfSelect label={tr("Sort by")} value={sort} options={sortOptions}
                onChange={sort => onFilters({ ...filters, sort })} />
            </div>
            {filtered && articles.length > 0 && <button className="text-button shelf-clear-filters" type="button"
              onClick={resetFilters}>{tr("Clear filters")}</button>}
          </div>
          <span className="shelf-search">
            <Search size={16} aria-hidden="true" />
            <input ref={searchField} aria-label={tr("Search library")} type="search" value={search} placeholder={tr("Search library")}
              title={tr("Search titles, keywords, summaries, or transcripts")}
              onChange={event => onSearch(event.target.value)} />
            {search && <button className="icon-button" type="button" aria-label={tr("Clear search")} title={tr("Clear search")} onClick={clearSearch}><X size={15} /></button>}
          </span>
          <span className="sr-only" aria-live="polite">{tr("Show")} {articles.length} {tr("articles")}</span>
        </div>}
        <button className="primary bookshelf-create" type="button" title={tr("New article")} aria-label={tr("New article")}
          onClick={onCreate}><Plus size={16} aria-hidden="true" /><span>{tr("New article")}</span></button>
      </div>
      <div className="bookshelf-scroll" ref={scrollRef} onScroll={onScroll}>
        {articles.length > 0 ? <ul className="shelf-list" onKeyDown={event => {
          if (!(event.target instanceof HTMLButtonElement) || !event.target.matches(".shelf-article-link")) return
          if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing || event.keyCode === 229) return
          const row = event.target.parentElement
          const target = event.key === "ArrowDown" ? row?.nextElementSibling
            : event.key === "ArrowUp" ? row?.previousElementSibling : null
          if (!target) return
          event.preventDefault()
          target.querySelector<HTMLButtonElement>(".shelf-article-link")?.focus()
        }}>
          {articles.map(article => <ArticleRow key={article.id} article={article} search={search} selected={article.id === selectedId}
            onRead={onRead} onDelete={onDelete} onRegenerate={onRegenerate} onStateChange={onStateChange} onEdit={onEdit} onExportMarkdown={onExportMarkdown} />)}
        </ul> : library && !error && <div className="shelf-state bookshelf-empty" role="status">
          {pending ? <><LoaderCircle className="spin" size={19} aria-hidden="true" /><span>{tr("Searching library…")}</span></>
          : filtered ? <><Search size={20} aria-hidden="true" /><span>{tr("No matching articles")}</span>
            <button className="text-button" type="button" onClick={resetFilters}>{tr("Clear search and filters")}</button>
          </> : <><BookOpen size={24} strokeWidth={1.5} aria-hidden="true" /><span>{tr("Your library is empty")}</span>
          </>}
        </div>}
        <LibraryState library={library} error={error} onRefresh={onRefresh} />
      </div>
    </section>
  )
}
