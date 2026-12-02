import type { Ref } from "react"
import { isTauri } from "@tauri-apps/api/core"
import { getCurrentWindow } from "@tauri-apps/api/window"
import { ArrowUpCircle, ChevronLeft, ListTodo, LoaderCircle, Monitor, Moon, PanelLeftClose, PanelLeftOpen, Search, Settings as SettingsIcon, Sun } from "lucide-react"
import type { AppUpdateStatus } from "./appUpdateState"
import { tr } from "./language.ts"
import { nextThemeMode, type ResolvedTheme, type ThemeMode } from "./themeState"
import { titlebarMouseDown } from "./titlebarActions"

export type TitleBarScreen = "create" | "library" | "settings" | "reader"

export function TitleBar({
  screen,
  taskCount,
  unreadTasks,
  themeMode,
  resolvedTheme,
  updateStatus,
  onUpdateAction,
  onToggleTheme,
  onNavigate,
  onBackFromSettings,
  onTasks,
  onSettings,
  onQuickOpen,
  readerLeadingRef,
  readerCenterRef,
  readerActionsRef,
  libraryPanes,
}: {
  screen: TitleBarScreen
  taskCount: number
  unreadTasks: number
  themeMode: ThemeMode
  resolvedTheme: ResolvedTheme
  updateStatus?: AppUpdateStatus
  onUpdateAction?: () => void
  onToggleTheme: (next: ThemeMode) => void
  onNavigate: (next: "create" | "library") => void
  onBackFromSettings: () => void
  onTasks: () => void
  onSettings: () => void
  onQuickOpen: () => void
  readerLeadingRef?: Ref<HTMLDivElement>
  readerCenterRef?: Ref<HTMLDivElement>
  readerActionsRef?: Ref<HTMLDivElement>
  libraryPanes?: { hidden: boolean; toggle: () => void }
}) {
  const themeLabel = themeMode === "system"
    ? tr("Appearance: System")
    : themeMode === "dark" ? tr("Appearance: Dark") : tr("Appearance: Light")
  const tasksTooltip = tr("Task center{0}", unreadTasks ? tr(" · {0} to review", unreadTasks) : "")
  const panesLabel = libraryPanes?.hidden ? tr("Show library panes") : tr("Hide library panes")
  const PanesIcon = libraryPanes?.hidden ? PanelLeftOpen : PanelLeftClose

  return (
    <header className={`titlebar titlebar-${screen}`}>
      <div className="titlebar-drag" onMouseDown={event => {
        if (!isTauri()) return
        void titlebarMouseDown(event, getCurrentWindow()).catch(() => {
          console.warn(tr("Could not drag or resize the window"))
        })
      }} />
      <div className="titlebar-leading">
        {screen === "settings" && (
          <button
            className="titlebar-back"
            type="button"
            aria-label={tr("Back")}
            data-tooltip={tr("Back")}
            onClick={onBackFromSettings}
          >
            <ChevronLeft size={17} strokeWidth={2.1} aria-hidden="true" />
            <span>{tr("Back")}</span>
          </button>
        )}
        {screen === "reader" && <div className="titlebar-slot" ref={readerLeadingRef} />}
        {libraryPanes && <button className="icon-button titlebar-library-toggle" type="button"
          aria-expanded={!libraryPanes.hidden} aria-controls="bookshelf-pane" aria-label={panesLabel}
          data-tooltip={panesLabel} onClick={libraryPanes.toggle}>
          <PanesIcon size={16} aria-hidden="true" />
        </button>}
      </div>
      <div className="titlebar-center">
        {(screen === "create" || screen === "library") && (
          <nav className="titlebar-segmented" aria-label={tr("Main views")}>
            <button
              type="button"
              className={screen === "create" ? "is-active" : undefined}
              aria-current={screen === "create" ? "page" : undefined}
              onClick={() => onNavigate("create")}
            >
              {tr("Home")}
            </button>
            <button
              type="button"
              className={screen === "library" ? "is-active" : undefined}
              aria-current={screen === "library" ? "page" : undefined}
              onClick={() => onNavigate("library")}
            >
              {tr("Library")}
            </button>
          </nav>
        )}
        {screen === "settings" && (
          <span className="titlebar-page-title">{tr("Settings")}</span>
        )}
        {screen === "reader" && <div className="titlebar-slot titlebar-slot-center" ref={readerCenterRef} />}
      </div>
      <div className="titlebar-tools">
        {screen === "reader" && (
          <>
            <div className="titlebar-slot titlebar-slot-actions" ref={readerActionsRef} />
            <span className="titlebar-divider" aria-hidden="true" />
          </>
        )}
        {onUpdateAction && updateStatus?.kind === "ready" && (
          <button
            className="titlebar-update-pill"
            type="button"
            aria-label={tr("Upgrade to LinkRead {0}", updateStatus.release.version)}
            data-tooltip={tr("LinkRead {0} is downloaded and ready. Click to upgrade and restart.", updateStatus.release.version)}
            onClick={onUpdateAction}
          >
            <ArrowUpCircle size={14} aria-hidden="true" />
            <span>{tr("Upgrade")}</span>
          </button>
        )}
        {onUpdateAction && updateStatus?.kind === "downloading" && (
          <button
            className="titlebar-update-pill is-downloading"
            type="button"
            aria-label={tr("Downloading LinkRead {0} in background", updateStatus.release.version)}
            data-tooltip={updateStatus.progress.percent !== null
              ? tr("Downloading LinkRead {0} in background ({1}%)", updateStatus.release.version, updateStatus.progress.percent)
              : tr("Downloading LinkRead {0} in background", updateStatus.release.version)}
            onClick={onUpdateAction}
          >
            <LoaderCircle size={13} className="spin" aria-hidden="true" />
            <span>{updateStatus.progress.percent !== null ? `${updateStatus.progress.percent}%` : tr("Downloading")}</span>
          </button>
        )}
        {onUpdateAction && updateStatus?.kind === "available" && (
          <button
            className="titlebar-update-pill is-available"
            type="button"
            aria-label={tr("LinkRead {0} is Available", updateStatus.release.version)}
            data-tooltip={tr("LinkRead {0} is available. Click to view update.", updateStatus.release.version)}
            onClick={onUpdateAction}
          >
            <ArrowUpCircle size={14} aria-hidden="true" />
            <span>{tr("Update")}</span>
          </button>
        )}
        <button
          className="icon-button titlebar-tasks"
          type="button"
          aria-label={tr(
            "Task center{0}{1}",
            taskCount ? tr(", {0} active", taskCount) : "",
            unreadTasks ? tr(", {0} unreviewed", unreadTasks) : "",
          )}
          data-tooltip={tasksTooltip}
          onClick={event => {
            // WebKit does not focus buttons on pointer clicks by default. Make
            // this trigger the dialog's explicit return point before mounting it.
            event.currentTarget.focus({ preventScroll: true })
            onTasks()
          }}
        >
          <ListTodo size={16} aria-hidden="true" />
          {taskCount > 0 && <span className="titlebar-task-count">{taskCount}</span>}
          {unreadTasks > 0 && <span className="titlebar-task-alert" aria-hidden="true">!</span>}
        </button>
        <button
          className="icon-button"
          type="button"
          aria-label={tr("Quick open")}
          data-tooltip={tr("Quick open (⌘K / Ctrl+K)")}
          onClick={onQuickOpen}
        >
          <Search size={16} aria-hidden="true" />
        </button>
        {(screen === "create" || screen === "library") && (
          <>
            <button
              className="icon-button"
              type="button"
              aria-label={themeLabel}
              data-tooltip={themeLabel}
              onClick={() => onToggleTheme(nextThemeMode(themeMode))}
            >
              {themeMode === "system"
                ? <Monitor size={16} aria-hidden="true" />
                : resolvedTheme === "dark"
                ? <Moon size={16} aria-hidden="true" />
                : <Sun size={16} aria-hidden="true" />}
            </button>
            <button
              className="icon-button titlebar-settings"
              type="button"
              aria-label={tr("Settings")}
              data-tooltip={tr("Settings")}
              onClick={onSettings}
            >
              <SettingsIcon size={16} aria-hidden="true" />
            </button>
          </>
        )}
      </div>
    </header>
  )
}
