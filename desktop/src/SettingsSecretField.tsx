import { tr } from "./language.ts"
import { useEffect, useRef, useState } from "react"
import { Eye, EyeOff, MoreHorizontal } from "lucide-react"

export function SettingsSecretField({ id, label, value, savedValue, onChange, onClear, disabled, clearDisabled = false }: {
  id: string
  label: string
  value: string
  savedValue: string
  onChange: (value: string) => void
  onClear?: () => void
  disabled: boolean
  clearDisabled?: boolean
}) {
  const [editing, setEditing] = useState(false)
  const [visible, setVisible] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const menuTrigger = useRef<HTMLButtonElement>(null)
  const changeTrigger = useRef<HTMLButtonElement>(null)
  const focusInput = useRef(false)
  const saved = Boolean(savedValue) && value === savedValue

  useEffect(() => {
    setEditing(false)
    setVisible(false)
    setMenuOpen(false)
  }, [savedValue])

  useEffect(() => {
    if (focusInput.current && input.current) {
      input.current.focus()
      input.current.select()
      focusInput.current = false
    }
  }, [editing, visible])

  useEffect(() => {
    if (!menuOpen) return
    function outside(event: Event) {
      if (event.target instanceof Node && !menu.current?.contains(event.target)) setMenuOpen(false)
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat) return
      if (document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return
      event.preventDefault()
      event.stopPropagation()
      setMenuOpen(false)
      menuTrigger.current?.focus({ preventScroll: true })
    }
    document.addEventListener("pointerdown", outside)
    document.addEventListener("focusin", outside)
    document.addEventListener("keydown", escape, true)
    return () => {
      document.removeEventListener("pointerdown", outside)
      document.removeEventListener("focusin", outside)
      document.removeEventListener("keydown", escape, true)
    }
  }, [menuOpen])

  function edit(reveal = false) {
    focusInput.current = true
    setVisible(reveal)
    setEditing(true)
    setMenuOpen(false)
  }

  return <div className="settings-field">
    <label className="settings-label" htmlFor={saved && !editing ? `${id}-change` : id}>{label}</label>
    <div className="settings-field-control">
      {saved && !editing ? <div className="settings-secret settings-secret-saved" aria-label={tr("{0} saved", label)}>
        <span className="settings-secret-mask" aria-hidden="true">••••••••</span>
        <span className="settings-secret-state">{tr("Saved")}</span>
        <div className="settings-secret-actions">
          <button ref={changeTrigger} id={`${id}-change`} type="button" className="text-button" disabled={disabled}
            aria-label={tr("Replace {0}", label)} onClick={() => edit()}>{tr("Replace")}</button>
          <div ref={menu} className="settings-secret-menu">
            <button ref={menuTrigger} className="icon-button" type="button" disabled={disabled}
              aria-label={tr("More options for {0}", label)} title={tr("More actions")} aria-expanded={menuOpen} aria-controls={`${id}-menu`}
              onClick={() => setMenuOpen(value => !value)}><MoreHorizontal size={18} aria-hidden="true" /></button>
            {menuOpen && <div id={`${id}-menu`} className="settings-secret-popover" role="group" aria-label={tr("Actions for {0}", label)}>
              <button type="button" className="plain" disabled={disabled} onClick={() => edit(true)}>{tr("Show key")}</button>
              {onClear && <button type="button" className="plain settings-secret-delete" disabled={disabled || clearDisabled}
                onClick={() => { setMenuOpen(false); onClear() }}>{tr("Delete saved key…")}</button>}
            </div>}
          </div>
        </div>
      </div> : <>
        <div className="settings-secret">
          <input ref={input} id={id} aria-label={label} type={visible ? "text" : "password"}
            value={value} disabled={disabled} placeholder={tr("Enter {0}", label)} autoComplete="new-password" spellCheck={false}
            onChange={event => onChange(event.target.value)} />
          <button className="icon-button settings-secret-toggle" type="button" disabled={disabled}
            aria-label={tr(visible ? "Hide {0}" : "Show {0}", label)} title={tr(visible ? "Hide key" : "Show key")}
            onClick={() => setVisible(value => !value)}>
            {visible ? <EyeOff size={17} aria-hidden="true" /> : <Eye size={17} aria-hidden="true" />}
          </button>
        </div>
        {savedValue && <button type="button" className="text-button settings-secret-undo" disabled={disabled}
          onClick={() => {
            onChange(savedValue); setEditing(false); setVisible(false)
            requestAnimationFrame(() => changeTrigger.current?.focus({ preventScroll: true }))
          }}>{saved ? tr("Collapse") : tr("Undo key changes")}</button>}
      </>}
    </div>
  </div>
}
