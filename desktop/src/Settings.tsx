import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react"
import { AudioLines, BookOpenText, ChevronLeft, FolderOpen, KeyRound, LoaderCircle, Plug, SlidersHorizontal, Sparkles } from "lucide-react"
import {
  checkTool, deleteApiToken, deleteAsrToken, listCliModels, loadApiToken, loadAsrToken, pickExecutable, providerNames,
  saveApiToken, saveAsrToken, testApiConnection, type LibrarySwitchResult, type Provider,
} from "./api"
import { aiTools, cliTools, providers, toolNotes, type CliProvider } from "./aiTools"
import antigravityIcon from "./assets/ai-tools/antigravity.png"
import claudeIcon from "./assets/ai-tools/claude.png"
import codexIcon from "./assets/ai-tools/codex.png"
import copilotIcon from "./assets/ai-tools/copilot.png"
import { AsrSettingsPanel } from "./AsrSettingsPanel"
import { CliModelPicker } from "./CliModelPicker"
import { builtinCliCatalog, defaultCliModelSettings, defaultCliPreferences, type CliModelCatalog } from "./cliModels"
import { ConfirmDialog } from "./ConfirmDialog"
import { ConnectionRevision } from "./connectionState"
import { translateDetail, tr, type LanguageSettings } from "./language.ts"
import { LanguageSettingsCard } from "./LanguageSettingsCard"
import { refreshLiveCliCatalog, useLiveCliCatalog } from "./liveCliModels"
import { ReadingSettingsCard } from "./ReadingSettingsCard"
import type { ReadingPreferences } from "./readingPreferences"
import { isMacPlatform } from "./readerProtocol"
import { SettingsHelp } from "./SettingsHelp"
import { SettingsSecretField } from "./SettingsSecretField"
import { StorageSettingsCard } from "./StorageSettingsCard"
import { UpdateSettingsCard } from "./UpdateSettingsCard"
import type { UpdateInstallBlocker } from "./appUpdateState"
import type { GenerationSettingsGate } from "./generationSettings"
import {
  apiConfigComplete, dirtySettingsTabs, formSaveBarState, instantSaveStatus, isLoopbackBaseUrl, neighborSettingsTab,
  saveSettingsDraft, settingsDraftEqual, SettingsSaveError, SettingsValidationError, validateApiConfiguration, visibleToolCheck,
  type FormSettingsTabId, type InstantSaveState, type Preferences, type SettingsDraft, type SettingsField, type SettingsTabId,
  type ToolCheck, type ToolChecks,
} from "./settingsState"
import type { ResolvedTheme, ThemeMode } from "./themeState"
import type { UpdatePreferences } from "./updatePreferences"
import type { AppUpdatesController } from "./useAppUpdates"
import { YoutubeCookiesPanel } from "./YoutubeCookiesPanel"
import { defaultYoutubeCookies } from "./youtubeCookies"
import "./settings.css"

type InstantSaveScope = "language" | "reading" | "updates"

export type SettingsTarget = SettingsTabId
export type SettingsLeaveGuard = {
  confirm: (proceed: () => void) => boolean
  isDirty: () => boolean
}

function tabForField(field: string): SettingsTarget {
  if (field.startsWith("asr-") || field.startsWith("ffmpeg-")) return "asr"
  if (field.startsWith("youtube-")) return "youtube"
  if (field.startsWith("reading-")) return "reading"
  if (field.startsWith("settings-theme") || field.startsWith("settings-language")) return "general"
  return "ai"
}

const cliToolIcons: Record<CliProvider, string> = {
  codex: codexIcon,
  claude: claudeIcon,
  copilot: copilotIcon,
  antigravity: antigravityIcon,
}

export function Settings({ preferences, onSave, onBack, onTokenChanged, settingsGate, settingsRecovery,
  leaveGuard, target, targetNonce, language, onLanguageChange, languageError, theme, onThemeChange, resolvedAppTheme,
  reading, onReadingChange, updatePreferences, onUpdatePreferencesChange, updates, updateInstallBlocker,
  unifiedHeader = false, busy = false, storageVersion = 0,
  onStorageChanged, onSyncRefresh }: {
  preferences: Preferences
  onSave: (preferences: Preferences) => Promise<void> | void
  onBack: () => void
  onTokenChanged: () => void
  settingsGate: GenerationSettingsGate
  settingsRecovery: boolean
  leaveGuard: RefObject<SettingsLeaveGuard | null>
  target?: SettingsTarget
  targetNonce?: number
  language: LanguageSettings
  onLanguageChange: (language: LanguageSettings) => void | Promise<void>
  languageError: string
  theme: ThemeMode
  onThemeChange: (theme: ThemeMode) => void | Promise<void>
  resolvedAppTheme: ResolvedTheme
  reading: ReadingPreferences
  onReadingChange: (reading: Partial<ReadingPreferences>) => void | Promise<void>
  updatePreferences?: UpdatePreferences
  onUpdatePreferencesChange?: (next: UpdatePreferences) => void | Promise<void>
  updates?: AppUpdatesController
  updateInstallBlocker?: UpdateInstallBlocker
  unifiedHeader?: boolean
  busy?: boolean
  storageVersion?: number
  onStorageChanged?: (result: LibrarySwitchResult) => void
  onSyncRefresh?: () => Promise<void> | void
}) {
  const isMac = isMacPlatform()
  const [draft, setDraft] = useState<SettingsDraft>(() => ({ preferences, apiToken: "", asrToken: "" }))
  const [baseline, setBaseline] = useState(draft)
  const [activeTab, setActiveTab] = useState<SettingsTarget>(() => target ?? (settingsRecovery ? "ai" : "general"))
  const [viewingProvider, setViewingProvider] = useState<Provider>(preferences.provider)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState("")
  const [saving, setSaving] = useState(false)
  const [pickingTool, setPickingTool] = useState(false)
  const [testing, setTesting] = useState(false)
  const [asrTesting, setAsrTesting] = useState(false)
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string }>()
  const [toolChecks, setToolChecks] = useState<ToolChecks>({})
  const [cliCatalogs, setCliCatalogs] = useState<Partial<Record<CliProvider, CliModelCatalog>>>(() => ({
    codex: builtinCliCatalog("codex"),
    claude: builtinCliCatalog("claude"),
  }))
  const [error, setError] = useState("")
  const [savedNoticeTab, setSavedNoticeTab] = useState<FormSettingsTabId | null>(null)
  const [instantSave, setInstantSave] = useState<{ scope: InstantSaveScope; state: InstantSaveState; error?: string }>()
  const [confirmClearKind, setConfirmClearKind] = useState<"apiToken" | "asrToken">()
  const [pendingLeaveAction, setPendingLeaveAction] = useState<() => void>()
  const [failureField, setFailureField] = useState<{ id: SettingsField }>()
  const keyLoadRevision = useRef(0)
  const toolPickRevision = useRef(0)
  const instantSaveRevision = useRef(0)
  const instantSaveTimer = useRef<number | undefined>(undefined)
  const preserveLoadDraft = useRef(false)
  const connectionRevision = useRef(new ConnectionRevision())
  const connectionIdentity = useRef("")
  const mounted = useRef(true)
  const savingNow = useRef(false)
  const testingNow = useRef(false)
  const dirty = !settingsDraftEqual(draft, baseline)
  const latest = useRef({ dirty, saving, asrTesting, onBack })
  latest.current = { dirty, saving, asrTesting, onBack }
  const { provider, paths, api, asr } = draft.preferences
  const cliSettings = draft.preferences.cli ?? defaultCliPreferences()
  const youtubeCookies = draft.preferences.youtubeCookies ?? defaultYoutubeCookies
  const disabled = loading || saving || Boolean(loadError)
  // Checks are stored per CLI tool. The status line shows the selected tool's result only while it
  // was made for the path still in the draft: an answer for an older path is never shown as current.
  const toolPath = viewingProvider === "api" ? "" : paths[viewingProvider] ?? ""
  const toolNote = viewingProvider === "api" ? undefined : toolNotes[viewingProvider]
  const liveCatalogTool = viewingProvider === "copilot" || viewingProvider === "antigravity" ? viewingProvider : undefined
  const visibleLiveCatalog = useLiveCliCatalog(liveCatalogTool, toolPath)
  const copilotPath = baseline.preferences.paths.copilot ?? ""
  const antigravityPath = baseline.preferences.paths.antigravity ?? ""
  const copilotDetected = (paths.copilot ?? "") === copilotPath
    && Boolean(visibleToolCheck(toolChecks, "copilot", copilotPath)?.executable)
  const antigravityDetected = (paths.antigravity ?? "") === antigravityPath
    && Boolean(visibleToolCheck(toolChecks, "antigravity", antigravityPath)?.executable)
  const currentCheck = viewingProvider === "api" ? undefined : toolChecks[viewingProvider]
  const toolInfo = viewingProvider === "api" ? undefined : visibleToolCheck(toolChecks, viewingProvider, toolPath)
  const toolError = currentCheck?.key === toolPath && currentCheck.failed
    ? tr("Could not check the tool path. Make sure the executable is available and retry.") : ""
  const pendingTarget = useRef(target)
  const viewingProviderRef = useRef(viewingProvider)
  viewingProviderRef.current = viewingProvider
  const currentDraft = useRef(draft)
  currentDraft.current = draft
  const currentDisabled = useRef(disabled)
  currentDisabled.current = disabled
  const settingsForm = useRef<HTMLFormElement>(null)

  function selectTab(nextTab: SettingsTarget) {
    pendingTarget.current = undefined
    setSavedNoticeTab(null)
    if (nextTab !== activeTab) {
      instantSaveRevision.current++
      window.clearTimeout(instantSaveTimer.current)
      setInstantSave(undefined)
      setActiveTab(nextTab)
    }
  }

  function inspectProvider(id: Provider) {
    pendingTarget.current = undefined
    if (id !== viewingProvider) toolPickRevision.current++
    setViewingProvider(id)
  }

  function selectDefaultProvider(id: Provider) {
    if (id === provider) return
    update(current => ({ ...current, preferences: { ...current.preferences, provider: id } }))
  }

  function onToolKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const next = neighborSettingsTab(providers, viewingProvider, event.key)
    if (!next) return
    event.preventDefault()
    inspectProvider(next)
    document.getElementById(`ai-tool-${next}`)?.focus()
  }

  useLayoutEffect(() => {
    if (!target) return
    selectTab(target)
    pendingTarget.current = target
    if (target === "ai") setViewingProvider(currentDraft.current.preferences.provider)
  }, [target, targetNonce])

  // The content column scrolls on its own, so a newly selected section starts at the top.
  // Declared before the target effect: that one then brings its field into view.
  useLayoutEffect(() => { if (settingsForm.current) settingsForm.current.scrollTop = 0 }, [activeTab])

  // Runs once the switched section is committed: only then is the failing field visible and
  // focusable. A frame callback could run before that commit and silently do nothing.
  useLayoutEffect(() => {
    if (!failureField || pendingLeaveAction || disabled) return
    const id = failureField.id === "provider" ? `ai-tool-${viewingProvider}` : failureField.id
    const field = document.getElementById(id)
      || document.getElementById(`${failureField.id}-change`)
      || (failureField.id === "api-token" ? document.getElementById("asr-credential-source") : null)
      || document.getElementById("settings-error")
    if (field) {
      let disclosure = field.closest("details")
      while (disclosure) {
        disclosure.open = true
        disclosure = disclosure.parentElement?.closest("details") ?? null
      }
      field.focus()
      field.scrollIntoView({ block: "nearest" })
    }
    setFailureField(undefined)
  }, [failureField, pendingLeaveAction, disabled, viewingProvider])

  useLayoutEffect(() => {
    const destination = pendingTarget.current
    if (disabled || !destination) return
    if (destination === "general" || destination === "reading") {
      pendingTarget.current = undefined
      return
    }
    if (activeTab !== destination) {
      setActiveTab(destination)
      return
    }
    let field = destination === "youtube" ? "youtube-cookie-mode" : "asr-enabled"
    if (destination === "ai") {
      if (viewingProvider !== provider) return
      if (provider === "api") {
        field = "api-token"
        try { validateApiConfiguration(api, draft.apiToken) } catch (failure) {
          if (failure instanceof SettingsValidationError) field = failure.field
        }
      } else {
        if (provider === "claude" && !toolInfo && !toolError) return
        field = provider === "claude" && toolInfo?.executable && !toolInfo.keyAvailable
          ? "claude-auth-status" : `${provider}-path`
      }
    }
    const element = document.getElementById(field) ?? document.getElementById(`${field}-change`)
    if (element) {
      pendingTarget.current = undefined
      element.focus({ preventScroll: true })
      element.scrollIntoView({ block: "nearest" })
    }
  }, [activeTab, disabled, targetNonce, provider, viewingProvider, api, draft.apiToken, toolInfo, toolError])

  // Bind results to the exact configuration at render time as well as at edit
  // time. A late native response must never certify a different draft.
  const identity = JSON.stringify([api.baseUrl, api.model, draft.apiToken])
  if (connectionIdentity.current !== identity) {
    connectionIdentity.current = identity
    connectionRevision.current.invalidate()
  }
  const testIdentity = useRef("")
  const currentTestResult = testIdentity.current === identity ? testResult : undefined

  function requestLeave(proceed: () => void): boolean {
    if (savingNow.current || latest.current.saving) return false
    if (!latest.current.dirty && !latest.current.asrTesting) return true
    setPendingLeaveAction(() => proceed)
    return false
  }

  useLayoutEffect(() => {
    leaveGuard.current = {
      confirm: requestLeave,
      isDirty: () => savingNow.current || latest.current.saving || latest.current.dirty || latest.current.asrTesting,
    }
    return () => { leaveGuard.current = null }
  }, [leaveGuard])

  useEffect(() => {
    mounted.current = true
    void readKeys(false)
    return () => {
      mounted.current = false
      keyLoadRevision.current++
      toolPickRevision.current++
      instantSaveRevision.current++
      window.clearTimeout(instantSaveTimer.current)
      connectionRevision.current.invalidate()
    }
  }, [])

  const saveOnShortcut = useEffectEvent(() => { void commitSave() })

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229 || event.altKey) return
      if (document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === "s") {
        event.preventDefault()
        saveOnShortcut()
      } else if (event.key === "Escape" && !event.ctrlKey && !event.metaKey) {
        event.preventDefault()
        latest.current.onBack()
      }
    }
    function beforeUnload(event: BeforeUnloadEvent) {
      if (!latest.current.dirty && !savingNow.current && !latest.current.asrTesting) return
      event.preventDefault()
      event.returnValue = ""
    }
    window.addEventListener("keydown", onKeyDown)
    window.addEventListener("beforeunload", beforeUnload)
    return () => {
      window.removeEventListener("keydown", onKeyDown)
      window.removeEventListener("beforeunload", beforeUnload)
    }
  }, [])

  // Every CLI tool is checked in parallel, 200 ms after its path settles, so the list can show a
  // dot for each. The key changes whenever one of the paths does; the closure then holds the same
  // paths the key was made from.
  const toolPathsKey = JSON.stringify(cliTools.map(tool => paths[tool.id as CliProvider] ?? ""))
  useEffect(() => {
    const timers: number[] = []
    for (const tool of cliTools) {
      const id = tool.id as CliProvider
      const path = paths[id] ?? ""
      // Stored only if it is for the path the draft still holds, so a slow answer for an older
      // path cannot replace the newer result.
      const store = (entry: ToolCheck) => {
        if (mounted.current && (currentDraft.current.preferences.paths[id] ?? "") === path) {
          setToolChecks(current => ({ ...current, [id]: entry }))
        }
      }
      timers.push(window.setTimeout(() => {
        checkTool(id, path).then(
          status => store({ key: path, status }),
          () => store({ key: path, failed: true }),
        )
      }, 200))
    }
    return () => { for (const timer of timers) window.clearTimeout(timer) }
  }, [toolPathsKey])

  useEffect(() => {
    if (viewingProvider !== "codex" && viewingProvider !== "claude") return
    let active = true
    listCliModels(viewingProvider).then(
      catalog => {
        if (!active || !catalog || (viewingProvider === "codex" && !catalog.models.length)) return
        setCliCatalogs(current => ({ ...current, [viewingProvider]: catalog }))
      },
      () => { /* Keep builtin fallback catalog when native cache lookup is unavailable. */ },
    )
    return () => { active = false }
  }, [viewingProvider])

  useEffect(() => {
    if (activeTab !== "ai" || disabled) return
    if (copilotDetected) refreshLiveCliCatalog("copilot", copilotPath)
    if (antigravityDetected) refreshLiveCliCatalog("antigravity", antigravityPath)
  }, [activeTab, disabled, copilotDetected, copilotPath, antigravityDetected, antigravityPath])

  async function readKeys(preserveDraft: boolean) {
    const revision = ++keyLoadRevision.current
    preserveLoadDraft.current = preserveDraft
    setLoading(true)
    setLoadError("")
    try {
      const [apiToken, asrToken] = await Promise.all([loadApiToken(), loadAsrToken()])
      if (!mounted.current || revision !== keyLoadRevision.current) return
      const keys = { apiToken: apiToken || "", asrToken: asrToken || "" }
      setBaseline(current => ({ ...current, ...keys }))
      if (!preserveDraft) setDraft(current => ({ ...current, ...keys }))
    } catch {
      if (mounted.current && revision === keyLoadRevision.current) {
        setLoadError(tr("Could not read the saved keys. Retry before saving changes."))
      }
    } finally {
      if (mounted.current && revision === keyLoadRevision.current) setLoading(false)
    }
  }

  function update(change: (current: SettingsDraft) => SettingsDraft, affectsApi = false) {
    if (disabled || savingNow.current) return
    if (affectsApi) {
      connectionRevision.current.invalidate()
      setTestResult(undefined)
    }
    setSavedNoticeTab(null)
    setError("")
    setDraft(change)
  }

  function showFailure(failure: unknown) {
    setError(failure instanceof Error ? failure.message : String(failure))
    if (failure instanceof SettingsValidationError) {
      const targetTab = failure.field === "api-token" && draft.preferences.provider !== "api" && draft.preferences.asr.enabled && draft.preferences.asr.reuseToken
        ? "asr" : tabForField(failure.field)
      selectTab(targetTab)
      if (targetTab === "ai") {
        const failingProvider = providers.find(id => failure.field.startsWith(`${id}-`))
        setViewingProvider(failingProvider ?? provider)
      }
      setFailureField({ id: failure.field })
    }
  }

  async function chooseExecutable(tool: CliProvider) {
    if (disabled || pickingTool) return
    const rev = ++toolPickRevision.current
    const draftAtSelection = currentDraft.current
    setPickingTool(true)
    setError("")
    try {
      const selected = await pickExecutable(tr("Choose {0} executable", providerNames[tool]))
      if (selected && mounted.current && !currentDisabled.current
        && toolPickRevision.current === rev && currentDraft.current === draftAtSelection
        && viewingProviderRef.current === tool) {
        update(current => ({
          ...current,
          preferences: { ...current.preferences, paths: { ...current.preferences.paths, [tool]: selected } },
        }))
      }
    } catch (failure) {
      if (mounted.current && toolPickRevision.current === rev) setError(String(failure))
    } finally {
      if (mounted.current) setPickingTool(false)
    }
  }

  async function tryConnection() {
    if (disabled || testingNow.current || savingNow.current) return
    testingNow.current = true
    setTesting(true)
    setTestResult(undefined)
    const revision = connectionRevision.current.snapshot()
    testIdentity.current = identity
    try {
      const checked = validateApiConfiguration(api, draft.apiToken)
      const result = await testApiConnection(checked.baseUrl, checked.model, draft.apiToken.trim())
      if (mounted.current && connectionRevision.current.accepts(revision)) setTestResult(result)
    } catch (failure) {
      if (mounted.current && connectionRevision.current.accepts(revision)) {
        setTestResult({ ok: false, message: failure instanceof Error ? failure.message : String(failure) })
      }
    } finally {
      testingNow.current = false
      if (mounted.current) setTesting(false)
    }
  }

  async function executeClearCredential(kind: "apiToken" | "asrToken") {
    if (disabled || savingNow.current || testing || asrTesting) return
    const label = kind === "apiToken" ? tr("AI API key") : tr("Speech API key")
    savingNow.current = true
    setSaving(true)
    setError("")
    const original = baseline[kind]
    try {
      await settingsGate.withLock(kind === "apiToken" ? deleteApiToken : deleteAsrToken)
      if (!mounted.current) return
      setBaseline(current => ({ ...current, [kind]: "" }))
      setDraft(current => ({ ...current, [kind]: current[kind] === original ? "" : current[kind] }))
      connectionRevision.current.invalidate()
      setTestResult(undefined)
      setSavedNoticeTab(null)
      setConfirmClearKind(undefined)
      if (kind === "apiToken") onTokenChanged()
    } catch {
      const message = tr("Could not delete the {0}. The saved key is still available. Try again.", label)
      if (mounted.current) setError(message)
      throw new Error(message)
    } finally {
      savingNow.current = false
      if (mounted.current) setSaving(false)
    }
  }

  function discardDraft() {
    if (disabled || savingNow.current || testingNow.current || asrTesting) return
    setDraft(baseline)
    setError("")
    setFailureField(undefined)
    setSavedNoticeTab(null)
    setTestResult(undefined)
    connectionRevision.current.invalidate()
  }

  async function commitSave(): Promise<boolean> {
    if (disabled || savingNow.current || testingNow.current || asrTesting || (!dirty && !settingsRecovery)) return false
    savingNow.current = true
    setSaving(true)
    setError("")
    setSavedNoticeTab(null)
    try {
      const saved = await settingsGate.save(() => saveSettingsDraft(draft, baseline, {
        saveApiToken, deleteApiToken, saveAsrToken, deleteAsrToken, savePreferences: onSave,
      }))
      if (!mounted.current) return false
      setDraft(saved)
      setBaseline(saved)
      setSavedNoticeTab(activeTab === "general" || activeTab === "reading" ? null : activeTab)
      onTokenChanged()
      return true
    } catch (failure) {
      if (!mounted.current) return false
      showFailure(failure)
      if (failure instanceof SettingsSaveError && failure.rollbackFailed) {
        await readKeys(true)
        if (mounted.current) onTokenChanged()
      }
      return false
    } finally {
      savingNow.current = false
      if (mounted.current) setSaving(false)
    }
  }

  const canTestConnection = Boolean(api.baseUrl.trim() && api.model.trim()
    && (draft.apiToken.trim() || isLoopbackBaseUrl(api.baseUrl)))
  const leaveNotices = [
    ...(dirty ? [tr("Save or discard your changes before leaving Settings.")] : []),
    ...(asrTesting ? [tr("The speech test is still running in the cloud.")] : []),
  ]
  const clearLabel = confirmClearKind === "apiToken" ? tr("AI API key") : tr("Speech API key")

  const tabs: ReadonlyArray<{ id: SettingsTarget; label: string; icon: typeof SlidersHorizontal }> = [
    { id: "general", label: tr("General"), icon: SlidersHorizontal },
    { id: "reading", label: tr("Reading"), icon: BookOpenText },
    { id: "ai", label: tr("AI generation"), icon: Sparkles },
    { id: "asr", label: tr("Speech recognition"), icon: AudioLines },
    { id: "youtube", label: tr("YouTube cookies"), icon: KeyRound },
  ]

  async function applyInstantPreference(scope: InstantSaveScope, work: () => void | Promise<void>) {
    const revision = ++instantSaveRevision.current
    window.clearTimeout(instantSaveTimer.current)
    if (mounted.current) setInstantSave({ scope, state: "saving" })
    try {
      await work()
      if (mounted.current && instantSaveRevision.current === revision) {
        setInstantSave({ scope, state: "saved" })
        instantSaveTimer.current = window.setTimeout(() => setInstantSave(undefined), 2200)
      }
    } catch (failure) {
      if (mounted.current && instantSaveRevision.current === revision) {
        const message = failure instanceof Error ? failure.message : String(failure)
        setInstantSave({ scope, state: "idle", error: message })
      }
    }
  }

  function applyLanguage(next: LanguageSettings) {
    return applyInstantPreference("language", () => onLanguageChange(next))
  }

  function applyTheme(next: ThemeMode) {
    return applyInstantPreference("language", () => onThemeChange(next))
  }

  function applyReading(next: Partial<ReadingPreferences>) {
    return applyInstantPreference("reading", () => onReadingChange(next))
  }

  function applyUpdatePreferences(next: UpdatePreferences) {
    if (!onUpdatePreferencesChange) return
    return applyInstantPreference("updates", () => onUpdatePreferencesChange(next))
  }

  function instantError(scope: InstantSaveScope) {
    return instantSave?.scope === scope ? instantSave.error : undefined
  }

  function scopedSaveStatus(scope: InstantSaveScope) {
    return instantSaveStatus({
      instantSaveState: instantSave?.scope === scope ? instantSave.state : "idle",
      hasInstantError: Boolean(instantError(scope) || (scope === "language" && languageError)),
    })
  }

  const dirtyTabs = dirtySettingsTabs(draft, baseline)
  const dirtyFormTabs = tabs.filter(tab => tab.id !== "general" && tab.id !== "reading" && dirtyTabs[tab.id])
  const formActionsDisabled = disabled || testing || asrTesting

  function renderUnsavedBanner() {
    const first = dirtyFormTabs[0]
    if (!dirty || !first) return null
    return (
      <aside className="settings-unsaved-banner" aria-label={tr("Unsaved changes")}>
        <span>{tr("Unsaved changes in {0}", dirtyFormTabs.map(tab => tab.label).join(" · "))}</span>
        <div className="settings-action-buttons">
          <button className="text-button" type="button" onClick={() => {
            selectTab(first.id)
            document.getElementById(`settings-tab-${first.id}`)?.focus()
          }}>{tr("Review")}</button>
          <button className="secondary" type="button" disabled={formActionsDisabled} onClick={discardDraft}>{tr("Discard")}</button>
          <button className="primary" type="button" disabled={formActionsDisabled} onClick={() => void commitSave()}>
            {saving ? tr("Saving…") : tr("Save settings")}
          </button>
        </div>
        {error && <p className="settings-error" role="alert">{error}</p>}
      </aside>
    )
  }

  function renderFormCardFooter(tab: FormSettingsTabId) {
    const bar = formSaveBarState({
      tab,
      dirty,
      tabDirty: dirtyTabs[tab],
      loading,
      saving,
      testing,
      asrTesting,
      savedNoticeTab,
    })
    return (
      <footer className="settings-card-save">
        {error && activeTab === tab && (
          <p id="settings-error" className="settings-error" role="alert" tabIndex={-1}>{error}</p>
        )}
        <div className="settings-card-save-row">
          <span className="settings-save-status" role="status" data-state={bar.statusSaved ? "saved" : undefined}>
            {bar.statusText}
          </span>
          <div className="settings-action-buttons">
            {dirty && <button className="secondary" type="button" disabled={formActionsDisabled}
              onClick={discardDraft}>{tr("Discard")}</button>}
            <button className="primary" type="submit" disabled={formActionsDisabled || (!dirty && !settingsRecovery)}
              aria-label={tr("Save settings")} title={tr("Save settings")}>
              {saving && <LoaderCircle size={15} className="spin" aria-hidden="true" />}{saving ? tr("Saving…") : tr("Save settings")}
            </button>
          </div>
        </div>
      </footer>
    )
  }

  return <section className={`settings-page${unifiedHeader ? " settings-page-unified" : ""}`} aria-labelledby="settings-heading">
    {unifiedHeader ? (
      <h1 id="settings-heading" className="sr-only">{tr("Settings")}</h1>
    ) : (
      <header className="settings-heading">
        <button className="icon-button settings-back" type="button" aria-label={tr("Back")} title={tr("Back")} disabled={saving} onClick={onBack}>
          <ChevronLeft size={18} strokeWidth={2.1} aria-hidden="true" />
        </button>
        <h1 id="settings-heading">{tr("Settings")}</h1>
      </header>
    )}
    <div className="settings-sidebar">
      <div className="settings-tabs" role="tablist" aria-orientation="vertical" aria-label={tr("Settings sections")} onKeyDown={event => {
        const nextTab = neighborSettingsTab(tabs.map(item => item.id), activeTab, event.key)
        if (!nextTab) return
        event.preventDefault()
        selectTab(nextTab)
        document.getElementById(`settings-tab-${nextTab}`)?.focus()
      }}>
        {tabs.map(tab => {
          const Icon = tab.icon
          const selected = activeTab === tab.id
          const tabDirty = (tab.id === "ai" || tab.id === "asr" || tab.id === "youtube") && dirtyTabs[tab.id]
          return (
            <button
              key={tab.id}
              id={`settings-tab-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`settings-panel-${tab.id}`}
              tabIndex={selected ? 0 : -1}
              className={`settings-tab${selected ? " is-active" : ""}`}
              onClick={() => selectTab(tab.id)}
            >
              <span className="settings-tab-icon" data-tab={tab.id} aria-hidden="true"><Icon size={13} strokeWidth={2.2} /></span>
              <span className="settings-tab-label">{tab.label}</span>
              {tabDirty && <span className="settings-tab-dot" aria-hidden="true" />}
            </button>
          )
        })}
      </div>
    </div>
    <form ref={settingsForm} className="settings-form" onSubmit={event => { event.preventDefault(); void commitSave() }} noValidate aria-busy={saving || loading}>
      {loadError && <div className="settings-load-error" role="alert">
        <p>{loadError}</p>
        <button type="button" className="text-button" disabled={loading || saving}
          onClick={() => void readKeys(preserveLoadDraft.current)}>{tr("Load again")}</button>
      </div>}
      {settingsRecovery && !saving && <p className="settings-error" role="alert">
        {tr("The last save did not finish. Check your service URLs and keys, then save Settings again.")}
      </p>}
      <div id="settings-panel-general" className="settings-panel-stack" role="tabpanel" aria-labelledby="settings-tab-general" hidden={activeTab !== "general"}>
        <LanguageSettingsCard
          value={language}
          onChange={next => { void applyLanguage(next) }}
          theme={theme}
          onThemeChange={next => { void applyTheme(next) }}
          disabled={saving}
          error={instantError("language") || languageError}
          saveStatus={scopedSaveStatus("language")}
        />
        {onStorageChanged && (
          <StorageSettingsCard
            disabled={saving}
            busy={busy}
            storageVersion={storageVersion}
            onStorageChanged={onStorageChanged}
            onSyncRefresh={onSyncRefresh}
          />
        )}
        {updates && updatePreferences && onUpdatePreferencesChange && (
          <UpdateSettingsCard
            value={updatePreferences}
            onChange={next => { void applyUpdatePreferences(next) }}
            updates={updates}
            installBlocker={updateInstallBlocker ?? (dirty || saving || asrTesting ? "unsavedSettings" : undefined)}
            disabled={saving}
            saveStatus={scopedSaveStatus("updates")}
            error={instantError("updates")}
          />
        )}
        {activeTab === "general" && renderUnsavedBanner()}
      </div>
      <div id="settings-panel-reading" role="tabpanel" aria-labelledby="settings-tab-reading" hidden={activeTab !== "reading"}>
        <ReadingSettingsCard
          value={reading}
          onChange={applyReading}
          appResolvedTheme={resolvedAppTheme}
          disabled={saving}
          error={instantError("reading")}
          saveStatus={scopedSaveStatus("reading")}
        />
        {activeTab === "reading" && renderUnsavedBanner()}
      </div>
      <div id="settings-panel-ai" role="tabpanel" aria-labelledby="settings-tab-ai" hidden={activeTab !== "ai"}>
      <section className="settings-card" aria-labelledby="settings-ai-heading">
        <header className="settings-card-header">
          <div className="settings-card-title">
            <h2 id="settings-ai-heading">{tr("AI generation")}</h2>
            <SettingsHelp label={tr("About AI providers")}>
              {isMac
                ? tr("Local tools (Codex, Claude Code and others) use programs installed and signed in on this Mac; leave the path empty to search automatically. Custom API uses an OpenAI-compatible endpoint: enter the API root URL and the model ID from your provider; local localhost/127.0.0.1 services need no key. A green dot only means the program was found or the configuration is complete, not that you are signed in. Keys are stored in a private file on this Mac.")
                : tr("Local tools (Codex, Claude Code and others) use programs installed and signed in on this computer. Leave the path empty to search automatically. For a custom API, enter the provider’s OpenAI-compatible API root URL and model ID. Local services on localhost or 127.0.0.1 can omit the key. A green dot indicates that LinkRead found the program or has the required API settings. The provider verifies your sign-in when you run a task. Keys are stored in a private file on this computer.")}
            </SettingsHelp>
          </div>
        </header>
        <div className="ai-split">
          <div className="ai-tool-list" id="provider" role="tablist" aria-orientation="vertical" aria-label={tr("AI tools")} onKeyDown={onToolKeyDown}>
            {aiTools.map(tool => {
              const name = providerNames[tool.id]
              // A dot only once there is an answer: a found program, or a complete API configuration.
              const found = tool.id === "api" ? apiConfigComplete(api, draft.apiToken)
                : Boolean(visibleToolCheck(toolChecks, tool.id, paths[tool.id] ?? "")?.executable)
              return (
                <button
                  key={tool.id}
                  id={`ai-tool-${tool.id}`}
                  type="button"
                  role="tab"
                  aria-selected={viewingProvider === tool.id}
                  aria-controls={viewingProvider === tool.id ? `ai-tool-panel-${tool.id}` : undefined}
                  tabIndex={viewingProvider === tool.id ? 0 : -1}
                  className={`ai-tool${viewingProvider === tool.id ? " is-active" : ""}${provider === tool.id ? " is-default" : ""}${found ? " is-found" : ""}`}
                  disabled={disabled}
                  onClick={() => inspectProvider(tool.id)}
                >
                  <span className="ai-tool-icon" data-tool={tool.id} aria-hidden="true">
                    {tool.id === "api" ? <Plug size={17} strokeWidth={1.8} />
                      : <img src={cliToolIcons[tool.id]} alt="" width={19} height={19} />}
                  </span>
                  <span className="ai-tool-label">{name}</span>
                  {provider === tool.id && <span className="ai-tool-default-badge">{tr("Default")}</span>}
                  <span className="ai-tool-dot" aria-hidden="true" />
                </button>
              )
            })}
          </div>
          <div className="ai-tool-detail" id={`ai-tool-panel-${viewingProvider}`} role="tabpanel"
            aria-labelledby={`ai-tool-${viewingProvider}`}>
          <div className="ai-tool-detail-header">
            <div className="ai-tool-detail-title">
              <span className="ai-tool-icon" data-tool={viewingProvider} aria-hidden="true">
                {viewingProvider === "api" ? <Plug size={17} strokeWidth={1.8} />
                  : <img src={cliToolIcons[viewingProvider]} alt="" width={19} height={19} />}
              </span>
              <h3>{providerNames[viewingProvider]}</h3>
            </div>
            {viewingProvider === provider
              ? <span className="ai-tool-default-status"><span className="settings-green-dot" aria-hidden="true" />{tr("Default provider")}</span>
              : <button type="button" className="secondary ai-tool-set-default" disabled={disabled}
                onClick={() => selectDefaultProvider(viewingProvider)}>{tr("Set as default")}</button>}
          </div>
          {viewingProvider === "api" ? <>
            <label className="settings-field" htmlFor="api-url">
              <span className="settings-label">{tr("API URL")}</span>
              <input id="api-url" type="url" aria-label={tr("API URL")} value={api.baseUrl} disabled={disabled}
                placeholder="https://api.example.com/v1" autoComplete="off" spellCheck={false}
                onChange={event => update(current => ({ ...current, preferences: {
                  ...current.preferences, api: { ...current.preferences.api, baseUrl: event.target.value },
                } }), true)} />
            </label>
            <label className="settings-field" htmlFor="api-model">
              <span className="settings-label">{tr("Model")}</span>
              <input id="api-model" type="text" aria-label={tr("API model name")} value={api.model} disabled={disabled}
                placeholder={tr("Enter a model ID")} autoComplete="off" spellCheck={false}
                onChange={event => update(current => ({ ...current, preferences: {
                  ...current.preferences, api: { ...current.preferences.api, model: event.target.value },
                } }), true)} />
            </label>
            <SettingsSecretField id="api-token" label={tr("API key")} value={draft.apiToken} savedValue={baseline.apiToken}
              onChange={apiToken => update(current => ({ ...current, apiToken }), true)}
              onClear={() => setConfirmClearKind("apiToken")} disabled={disabled} clearDisabled={testing || asrTesting} />
            <div className="settings-card-footer settings-connect-row">
              <button className={currentTestResult?.ok ? "secondary connection-ok" : "secondary"} type="button"
                disabled={disabled || testing || !canTestConnection}
                title={!canTestConnection ? tr("Enter the API URL, model, and key to test")
                  : currentTestResult?.ok ? tr("Test current settings again") : tr("Test the current URL, model, and key")}
                onClick={() => void tryConnection()}>
                {testing ? <LoaderCircle size={15} className="spin" aria-hidden="true" />
                  : currentTestResult?.ok ? <span className="settings-green-dot" aria-hidden="true" /> : null}
                {testing ? tr("Connecting…") : currentTestResult?.ok ? tr("Connected") : tr("Test connection")}
              </button>
            </div>
            <span className="sr-only" role="status">{currentTestResult?.ok ? tr("Connected") : ""}</span>
            {currentTestResult && !currentTestResult.ok && <p className="settings-test-error" role="alert">{translateDetail(currentTestResult.message)}</p>}
          </> : <>
            <div className="settings-field">
              <label className="settings-label" htmlFor={`${viewingProvider}-model`}>{tr("Model")}</label>
              <div className="settings-field-control">
                <CliModelPicker
                  id={`${viewingProvider}-model`}
                  provider={viewingProvider}
                  catalog={visibleLiveCatalog?.catalog ?? cliCatalogs[viewingProvider] ?? builtinCliCatalog(viewingProvider)}
                  catalogStatus={visibleLiveCatalog?.state === "ready" ? undefined : visibleLiveCatalog?.state}
                  onOpen={liveCatalogTool ? () => refreshLiveCliCatalog(liveCatalogTool, toolPath) : undefined}
                  onRefresh={liveCatalogTool ? () => refreshLiveCliCatalog(liveCatalogTool, toolPath, true) : undefined}
                  value={cliSettings[viewingProvider] ?? defaultCliModelSettings}
                  disabled={disabled}
                  onChange={next => update(current => {
                    const existingCli = current.preferences.cli ?? defaultCliPreferences()
                    return {
                      ...current,
                      preferences: {
                        ...current.preferences,
                        cli: { ...existingCli, [viewingProvider]: next },
                      },
                    }
                  })}
                />
              </div>
            </div>
            <div className="settings-field">
              <label className="settings-label" htmlFor={`${viewingProvider}-path`}>{tr("Executable path")}</label>
              <div className="settings-field-control">
                <div className="settings-path-row">
                  <input id={`${viewingProvider}-path`} type="text" aria-label={tr("{0} path", providerNames[viewingProvider])} disabled={disabled}
                    placeholder={toolInfo?.executable || tr("Leave blank to find automatically")} value={paths[viewingProvider] ?? ""} autoComplete="off" spellCheck={false}
                    onChange={event => update(current => ({ ...current, preferences: {
                      ...current.preferences, paths: { ...current.preferences.paths, [viewingProvider]: event.target.value },
                    } }))} />
                  <button type="button" className="secondary" disabled={disabled || pickingTool}
                    onClick={() => void chooseExecutable(viewingProvider)}>
                    <FolderOpen size={15} aria-hidden="true" /> {tr("Browse…")}
                  </button>
                </div>
              </div>
            </div>
            <div className="settings-tool-status" role="status">
              {toolInfo?.executable ? <span className="settings-recognized" title={tr("The executable is available. Verify sign-in separately.")}>
                <span className="settings-green-dot" aria-hidden="true" />{tr("Detected")} {providerNames[viewingProvider]}
              </span> : toolError || (toolInfo ? tr("{0} was not found. Enter its executable path.", providerNames[viewingProvider]) : tr("Finding local tools…"))}
              {viewingProvider === "claude" && toolInfo?.executable && !toolInfo.keyAvailable &&
                <p id="claude-auth-status" tabIndex={-1}>{tr("Configure ANTHROPIC_API_KEY for Claude Code.")}</p>}
              {viewingProvider !== "codex" && viewingProvider !== "claude" &&
                <p id={`${viewingProvider}-note`} className="settings-tool-note">
                  {isMac ? tr("Uses the {0} sign-in on this Mac.", providerNames[viewingProvider])
                    : tr("Uses the {0} sign-in on this computer.", providerNames[viewingProvider])}
                  {toolNote && <><br />{tr(toolNote)}</>}
                </p>}
            </div>
          </>}
          </div>
        </div>
        {renderFormCardFooter("ai")}
      </section>
      </div>
      <div id="settings-panel-asr" role="tabpanel" aria-labelledby="settings-tab-asr" hidden={activeTab !== "asr"}>
        <AsrSettingsPanel value={asr} onChange={asr => update(current => ({ ...current, preferences: { ...current.preferences, asr } }))}
          token={draft.asrToken} apiToken={draft.apiToken} savedToken={baseline.asrToken}
          onToken={asrToken => update(current => ({ ...current, asrToken }))}
          onClearToken={testing || asrTesting ? undefined : () => setConfirmClearKind("asrToken")}
          disabled={disabled} onTestingChange={setAsrTesting}
          footer={renderFormCardFooter("asr")} />
      </div>
      <div id="settings-panel-youtube" role="tabpanel" aria-labelledby="settings-tab-youtube" hidden={activeTab !== "youtube"}>
        <YoutubeCookiesPanel value={youtubeCookies}
          onChange={next => update(current => ({ ...current, preferences: { ...current.preferences, youtubeCookies: next } }))}
          disabled={disabled}
          footer={renderFormCardFooter("youtube")} />
      </div>
    </form>
    {confirmClearKind && (
      <ConfirmDialog
        title={tr("Delete saved key")}
        message={tr("Delete the saved {0} now?\nThis takes effect immediately.", clearLabel)}
        confirmLabel={tr("Delete key")}
        danger
        onConfirm={() => executeClearCredential(confirmClearKind)}
        onCancel={() => setConfirmClearKind(undefined)}
      />
    )}
    {pendingLeaveAction && (
      <ConfirmDialog
        title={tr("Leave Settings")}
        message={leaveNotices.join("\n")}
        confirmLabel={tr("Discard and leave")}
        danger
        primaryAction={dirty && !asrTesting && !testing ? {
          label: tr("Save & leave"),
          disabled,
          onClick: async () => {
            const next = pendingLeaveAction
            const ok = await commitSave()
            setPendingLeaveAction(undefined)
            if (ok) next()
          },
        } : undefined}
        onConfirm={() => {
          const next = pendingLeaveAction
          setPendingLeaveAction(undefined)
          next()
        }}
        onCancel={() => setPendingLeaveAction(undefined)}
      />
    )}
  </section>
}
