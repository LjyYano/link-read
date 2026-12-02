import { useRef } from "react"
import { tr } from "./language.ts"

export const defaultLibraryListWidth = 332
const minWidth = 300
const maxWidth = 380

export function LibrarySplitter({ width, onResize }: {
  width: number
  onResize: (width: number) => void
}) {
  const drag = useRef<{ x: number; width: number } | null>(null)
  function resize(value: number) {
    onResize(Math.round(Math.min(maxWidth, Math.max(minWidth, value))))
  }

  return <div className="library-splitter" role="separator" tabIndex={0}
    aria-label={tr("Article list width")} aria-orientation="vertical" aria-controls="bookshelf-pane"
    aria-valuemin={minWidth} aria-valuemax={maxWidth} aria-valuenow={width}
    onPointerDown={event => {
      if (event.button !== 0) return
      drag.current = { x: event.clientX, width }
      event.currentTarget.setPointerCapture(event.pointerId)
      event.preventDefault()
    }}
    onPointerMove={event => {
      if (drag.current && event.currentTarget.hasPointerCapture(event.pointerId))
        resize(drag.current.width + event.clientX - drag.current.x)
    }}
    onLostPointerCapture={() => { drag.current = null }}
    onDoubleClick={() => resize(defaultLibraryListWidth)}
    onKeyDown={event => {
      const next = { ArrowLeft: width - 12, ArrowRight: width + 12, Home: minWidth, End: maxWidth }[event.key]
      if (next === undefined) return
      event.preventDefault()
      resize(next)
    }} />
}
