import { useRef } from "react"
import { clampChatPanelWidth, defaultChatPanelWidth, minChatPanelWidth } from "./articleChatState"
import { tr } from "./language.ts"

export const defaultLibraryListWidth = 332
const minWidth = 300
const maxWidth = 380

export function LibrarySplitter({ width, onResize, chat }: {
  width: number
  onResize: (width: number) => void
  chat?: { maximum: number }
}) {
  const drag = useRef<{ x: number; width: number } | null>(null)
  const min = chat ? minChatPanelWidth : minWidth
  const max = chat?.maximum ?? maxWidth
  const direction = chat ? -1 : 1
  function resize(value: number) {
    onResize(chat ? clampChatPanelWidth(value, max) : Math.round(Math.min(max, Math.max(min, value))))
  }

  return <div className={chat ? "chat-splitter" : "library-splitter"} role="separator" tabIndex={0}
    aria-label={tr(chat ? "Article Q&A width" : "Article list width")} aria-orientation="vertical"
    aria-controls={chat ? "article-chat-panel" : "bookshelf-pane"}
    aria-valuemin={min} aria-valuemax={max} aria-valuenow={width}
    onPointerDown={event => {
      if (event.button !== 0) return
      drag.current = { x: event.clientX, width }
      event.currentTarget.setPointerCapture(event.pointerId)
      event.preventDefault()
    }}
    onPointerMove={event => {
      if (drag.current && event.currentTarget.hasPointerCapture(event.pointerId))
        resize(drag.current.width + direction * (event.clientX - drag.current.x))
    }}
    onLostPointerCapture={() => { drag.current = null }}
    onDoubleClick={() => onResize(chat ? defaultChatPanelWidth : defaultLibraryListWidth)}
    onKeyDown={event => {
      const next = { ArrowLeft: width - direction * 12, ArrowRight: width + direction * 12, Home: min, End: max }[event.key]
      if (next === undefined) return
      event.preventDefault()
      resize(next)
    }} />
}
