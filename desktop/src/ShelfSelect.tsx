import { useEffect, useId, useRef, useState, type ReactNode } from "react"
import { Check, ChevronDown } from "lucide-react"
import { tr } from "./language.ts"
import { menuNavigation } from "./menu"

export type ShelfSelectOption<T extends string> = { key: T; label: string; count?: number; icon: ReactNode }

function OptionIcon({ icon }: { icon: ReactNode }) {
  return <span className="shelf-select-icon" aria-hidden="true">{icon}</span>
}

// The first option is the unfiltered default; choosing anything else highlights the trigger.
export function ShelfSelect<T extends string>({ label, value, options, onChange }: {
  label: string
  value: T
  options: ShelfSelectOption<T>[]
  onChange: (value: T) => void
}) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const id = useId()
  const current = options.find(option => option.key === value) ?? options[0]

  useEffect(() => {
    if (!open) return
    panel.current?.querySelector<HTMLButtonElement>("[aria-checked='true']:not(:disabled)")?.focus({ preventScroll: true })
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false)
    }
    document.addEventListener("pointerdown", outside)
    return () => document.removeEventListener("pointerdown", outside)
  }, [open])

  function choose(key: T) {
    setOpen(false)
    trigger.current?.focus({ preventScroll: true })
    if (key !== value) onChange(key)
  }

  return (
    <div className="shelf-select" ref={root}
      onBlur={event => {
        if (event.relatedTarget && !root.current?.contains(event.relatedTarget)) setOpen(false)
      }}
      onKeyDown={event => {
        if (event.key === "Escape" && open) {
          event.stopPropagation()
          setOpen(false)
          trigger.current?.focus()
          return
        }
        if (!open && event.key === "ArrowDown") {
          event.preventDefault()
          setOpen(true)
          return
        }
        if (open) menuNavigation(event)
      }}>
      <button ref={trigger} className="shelf-select-trigger" type="button" data-active={current.key !== options[0].key}
        aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined}
        aria-label={tr("{0}: {1}", label, current.label)}
        onClick={() => setOpen(wasOpen => !wasOpen)}>
        <OptionIcon icon={current.icon} />
        <span>{current.label}</span>
        <ChevronDown className="shelf-select-chevron" size={14} aria-hidden="true" />
      </button>
      {open && <div ref={panel} id={id} className="shelf-select-panel" role="menu" aria-label={label} data-action-menu>
        {options.map(option => <button key={option.key} type="button" role="menuitemradio"
          aria-checked={option.key === value} disabled={option.count === 0 && option.key !== value}
          onClick={() => choose(option.key)}>
          <OptionIcon icon={option.icon} />
          <span className="shelf-select-option-label">{option.label}</span>
          <span className="shelf-select-count">{option.count}</span>
          <Check className="shelf-select-check" size={14} aria-hidden="true" />
        </button>)}
      </div>}
    </div>
  )
}
