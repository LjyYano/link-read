import { useId, useLayoutEffect, useRef, useState, type CSSProperties } from "react"
import { createPortal } from "react-dom"
import { ArrowUpCircle, BookOpenText, ChevronsUpDown, FolderOpen, Monitor, Moon, Settings, Sparkles, Sun, User } from "lucide-react"
import { tr } from "./language.ts"
import { menuNavigation } from "./menu"
import { shortcutLabel } from "./readerProtocol"
import type { SettingsTarget } from "./Settings"
import type { ThemeMode } from "./themeState"

export type PersonalMenuProps = {
  counts?: { all: number; completed: number; starred: number }
  version: string
  theme: ThemeMode
  onTheme: (theme: ThemeMode) => void
  onSettings: (target: SettingsTarget) => void
  onOpenLibrary?: () => void
  onUpdateAction?: () => void
  updateAvailable: boolean
}

export function PersonalMenu({
  compact = false, counts, version, theme, onTheme, onSettings, onOpenLibrary, onUpdateAction, updateAvailable,
}: PersonalMenuProps & { compact?: boolean }) {
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const [layout, setLayout] = useState<CSSProperties>()
  const [open, setOpen] = useState(false)
  const options = [
    { value: "system", icon: Monitor, label: tr("System") },
    { value: "light", icon: Sun, label: tr("Light") },
    { value: "dark", icon: Moon, label: tr("Dark") },
  ] as const

  function close(restoreFocus = true) {
    setOpen(false)
    setLayout(undefined)
    if (restoreFocus) trigger.current?.focus({ preventScroll: true })
  }

  useLayoutEffect(() => {
    if (!open) return
    function position() {
      if (!trigger.current?.getClientRects().length) { close(false); return }
      const rect = trigger.current.getBoundingClientRect()
      const edge = compact ? rect.bottom + 6 : rect.top - 8
      setLayout({
        insetInlineStart: Math.max(8, Math.min(rect.left, window.innerWidth - 252)),
        ...(compact ? { top: edge, maxHeight: window.innerHeight - edge - 8 }
          : { bottom: window.innerHeight - edge, maxHeight: edge - 8 }),
      })
    }
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !menu.current?.contains(event.target) && !trigger.current?.contains(event.target)) close()
    }
    function focusOutside(event: FocusEvent) {
      if (event.target instanceof Node && !menu.current?.contains(event.target) && event.target !== trigger.current) close(false)
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return
      event.preventDefault()
      event.stopImmediatePropagation()
      close()
    }
    function leaveWindow() { close(false) }
    position()
    menu.current?.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="true"]')?.focus({ preventScroll: true })
    window.addEventListener("resize", position)
    window.addEventListener("blur", leaveWindow)
    window.addEventListener("keydown", escape, true)
    document.addEventListener("pointerdown", outside, true)
    document.addEventListener("focusin", focusOutside)
    return () => {
      window.removeEventListener("resize", position)
      window.removeEventListener("blur", leaveWindow)
      window.removeEventListener("keydown", escape, true)
      document.removeEventListener("pointerdown", outside, true)
      document.removeEventListener("focusin", focusOutside)
    }
  }, [compact, open])

  function settings(target: SettingsTarget) {
    close()
    onSettings(target)
  }

  function toggle() {
    if (open) close()
    else setOpen(true)
  }

  const avatar = <span className="personal-avatar" aria-hidden="true"><User size={15} /></span>
  return <>
    <button ref={trigger} className={compact ? "icon-button titlebar-personal-trigger" : "personal-trigger"} type="button"
      data-personal-trigger aria-label={tr("Personal")} aria-haspopup="menu" aria-expanded={open} aria-controls={id}
      title={compact ? tr("Personal") : undefined} onClick={toggle}
      onKeyDown={event => {
        if (!open && event.key === "ArrowDown") { event.preventDefault(); toggle() }
      }}>
      {avatar}
      {!compact && <>
        <span className="personal-trigger-copy">
          <strong>{tr("Personal")}</strong><small>{counts?.all ? tr("{0} articles", counts.all) : tr("Local library")}</small>
        </span>
        <ChevronsUpDown size={14} aria-hidden="true" />
      </>}
    </button>
    {open && createPortal(
      <div ref={menu} id={id} className="personal-menu" data-placement={compact ? "below" : "above"}
        style={layout} role="menu" aria-labelledby={`${id}-title`}
        data-action-menu data-reader-shortcuts-blocked onKeyDown={menuNavigation}>
        <div className="personal-overview">
          <div className="personal-overview-heading">
            {avatar}<strong id={`${id}-title`}>{tr("Personal Library")}</strong>
            {version && <span className="personal-version">v{version}</span>}
          </div>
          <dl className="personal-stats">
            <div><dt>{tr("Articles")}</dt><dd>{counts?.all ?? "—"}</dd></div>
            <div><dt>{tr("Read")}</dt><dd>{counts?.completed ?? "—"}</dd></div>
            <div><dt>{tr("Starred")}</dt><dd>{counts?.starred ?? "—"}</dd></div>
          </dl>
          <div className="personal-appearance">
            <span id={`${id}-appearance`}>{tr("Appearance")}</span>
            <div className="personal-segmented" role="group" aria-labelledby={`${id}-appearance`}>
              {options.map(({ value, icon: Icon, label }) => (
                <button key={value} type="button" role="menuitemradio" aria-checked={theme === value} onClick={() => onTheme(value)}>
                  <Icon size={13} aria-hidden="true" />{label}
                </button>
              ))}
            </div>
          </div>
        </div>
        <div className="menu-separator" role="separator" />
        <button className="personal-action" type="button" role="menuitem" onClick={() => settings("general")}>
          <Settings size={15} aria-hidden="true" />{tr("Settings…")}
          <kbd>{shortcutLabel("⌘,", "Ctrl+,")}</kbd>
        </button>
        <button className="personal-action" type="button" role="menuitem" onClick={() => settings("reading")}>
          <BookOpenText size={15} aria-hidden="true" />{tr("Reading & typography")}
        </button>
        <button className="personal-action" type="button" role="menuitem" onClick={() => settings("ai")}>
          <Sparkles size={15} aria-hidden="true" />{tr("AI generation")}
        </button>
        {(onOpenLibrary || onUpdateAction) && <div className="menu-separator" role="separator" />}
        {onOpenLibrary && <button className="personal-action" type="button" role="menuitem" onClick={() => { close(); onOpenLibrary() }}>
          <FolderOpen size={15} aria-hidden="true" />{tr("Open library folder")}
        </button>}
        {onUpdateAction && <button className="personal-action" type="button" role="menuitem" onClick={() => { close(); onUpdateAction() }}>
          <ArrowUpCircle size={15} aria-hidden="true" />{tr("Check for Updates…")}
          {updateAvailable && <span className="personal-update-dot" role="img" aria-label={tr("Update available")} />}
        </button>}
      </div>, document.body,
    )}
  </>
}
