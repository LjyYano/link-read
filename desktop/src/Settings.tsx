import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react"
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
import { tr, type LanguageSettings } from "./language.ts"
import { LanguageSettingsCard } from "./LanguageSettingsCard"
import { ReadingSettingsCard } from "./ReadingSettingsCard"
import type { ReadingPreferences } from "./readingPreferences"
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

type LiveCliCatalog = {
  provider: "copilot" | "antigravity"
  executable: string
  state: "loading" | "unavailable" | "ready"
  catalog?: CliModelCatalog
}

export function Settings({ preferences, onSave, onBack, onTokenChanged, settingsGate, settingsRecovery,
  leaveGuard, target, language, onLanguageChange, languageError, theme, onThemeChange, resolvedAppTheme,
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
  language: LanguageSettings
  onLanguageChange: (language: LanguageSettings) => void | Promise<void>
  languageError: string
  theme: ThemeMode
  onThemeChange: (theme: ThemeMode) => void | Promise<void>
  resolvedAppTheme: ResolvedTheme
  reading: ReadingPreferences
  onReadingChange: (reading: ReadingPreferences) => void | Promise<void>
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
  const [draft, setDraft] = useState<SettingsDraft>(() => ({ preferences, apiToken: "", asrToken: "" }))
  const [baseline, setBaseline] = useState(draft)
  const [activeTab, setActiveTab] = useState<SettingsTarget>(() => target ?? (settingsRecovery ? "ai" : "general"))
  const [preferenceError, setPreferenceError] = useState("")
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
  const [liveCliCatalog, setLiveCliCatalog] = useState<LiveCliCatalog>()
  const liveCliCatalogRequest = useRef(0)
  const [error, setError] = useState("")
  const [savedNotice, setSavedNotice] = useState(false)
  const [instantSaveState, setInstantSaveState] = useState<InstantSaveState>("idle")
  const [confirmClearKind, setConfirmClearKind] = useState<"apiToken" | "asrToken">()
  const [pendingLeaveAction, setPendingLeaveAction] = useState<() => void>()
  const [failureField, setFailureField] = useState<{ id: SettingsField }>()
  const keyLoadRevision = useRef(0)
  const toolPickRevision = useRef(0)
  const instantSaveRevision = useRef(0)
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
  const toolPath = provider === "api" ? "" : paths[provider] ?? ""
  const toolNote = provider === "api" ? undefined : toolNotes[provider]
  const liveCatalogTool = provider === "copilot" || provider === "antigravity" ? provider : undefined
  const liveExecutable = liveCatalogTool ? (paths[liveCatalogTool] ?? "").trim() : ""
  const visibleLiveCatalog = liveCliCatalog?.provider === liveCatalogTool
    && liveCliCatalog?.executable === liveExecutable ? liveCliCatalog : undefined
  const currentCheck = provider === "api" ? undefined : toolChecks[provider]
  const toolInfo = provider === "api" ? undefined : visibleToolCheck(toolChecks, provider, toolPath)
  const toolError = currentCheck?.key === toolPath && currentCheck.failed
    ? tr("暂时无法检查工具路径，请确认程序可用后重试。") : ""
  const pendingTarget = useRef(target)
  const currentDraft = useRef(draft)
  currentDraft.current = draft
  const currentDisabled = useRef(disabled)
  currentDisabled.current = disabled
  const settingsForm = useRef<HTMLFormElement>(null)

  function selectTab(nextTab: SettingsTarget) {
    setActiveTab(nextTab)
    setInstantSaveState(current => current === "saved" ? "idle" : current)
  }

  function selectProvider(id: Provider) {
    // The old radio inputs never fired onChange for the already-selected item: reselecting
    // must not clear the connection test result or a validation error.
    if (id === provider) return
    update(current => ({ ...current, preferences: { ...current.preferences, provider: id } }), true)
  }

  function onToolKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const next = neighborSettingsTab(providers, provider, event.key)
    if (!next) return
    event.preventDefault()
    selectProvider(next)
    document.getElementById(`ai-tool-${next}`)?.focus()
  }

  useEffect(() => {
    if (!target) return
    pendingTarget.current = target
    selectTab(target)
  }, [target])

  // The content column scrolls on its own, so a newly selected section starts at the top.
  // Declared before the target effect: that one then brings its field into view.
  useLayoutEffect(() => { if (settingsForm.current) settingsForm.current.scrollTop = 0 }, [activeTab])

  // Runs once the switched section is committed: only then is the failing field visible and
  // focusable. A frame callback could run before that commit and silently do nothing.
  useLayoutEffect(() => {
    if (!failureField) return
    const field = document.getElementById(failureField.id)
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
  }, [failureField])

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
  }, [activeTab, disabled, provider, api, draft.apiToken, toolInfo, toolError])

  // Bind results to the exact configuration at render time as well as at edit
  // time. A late native response must never certify a different draft.
  const identity = JSON.stringify([provider, api.baseUrl, api.model, draft.apiToken])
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
      connectionRevision.current.invalidate()
    }
  }, [])

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented || event.repeat || event.isComposing
        || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey) return
      if (document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return
      event.preventDefault()
      latest.current.onBack()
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
    if (provider !== "codex" && provider !== "claude") return
    let active = true
    listCliModels(provider).then(
      catalog => {
        if (!active || !catalog?.models?.length) return
        setCliCatalogs(current => ({ ...current, [provider]: catalog }))
      },
      () => { /* Keep builtin fallback catalog when native cache lookup is unavailable. */ },
    )
    return () => { active = false }
  }, [provider])

  useEffect(() => {
    liveCliCatalogRequest.current += 1
    setLiveCliCatalog(undefined)
  }, [liveCatalogTool, liveExecutable])

  function refreshLiveCliCatalog() {
    if (!liveCatalogTool || visibleLiveCatalog?.state === "loading") return
    const revision = ++liveCliCatalogRequest.current
    const target = { provider: liveCatalogTool, executable: liveExecutable }
    setLiveCliCatalog({ ...target, state: "loading", catalog: visibleLiveCatalog?.catalog })
    function apply(catalog?: CliModelCatalog) {
      const current = currentDraft.current.preferences
      if (!mounted.current || liveCliCatalogRequest.current !== revision || current.provider !== target.provider
          || (current.paths[target.provider] ?? "").trim() !== target.executable) return
      const available = catalog?.source === "cli" && catalog.models.length > 0
      setLiveCliCatalog({
        ...target,
        state: available ? "ready" : "unavailable",
        catalog: available ? catalog : undefined,
      })
    }
    listCliModels(target.provider, target.executable).then(apply, () => apply())
  }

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
        setLoadError(tr("无法读取已保存的密钥，请重试。读取成功前不会覆盖配置。"))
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
    setSavedNotice(false)
    setError("")
    setDraft(change)
  }

  function showFailure(failure: unknown) {
    setError(failure instanceof Error ? failure.message : String(failure))
    if (failure instanceof SettingsValidationError) {
      const targetTab = failure.field === "api-token" && draft.preferences.provider !== "api" && draft.preferences.asr.enabled && draft.preferences.asr.reuseToken
        ? "asr" : tabForField(failure.field)
      setActiveTab(targetTab)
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
      const selected = await pickExecutable(tr("选择 {0} 可执行文件", providerNames[tool]))
      if (selected && mounted.current && !currentDisabled.current
        && toolPickRevision.current === rev && currentDraft.current === draftAtSelection
        && currentDraft.current.preferences.provider === tool) {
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
    const label = kind === "apiToken" ? tr("AI API 密钥") : tr("语音 API 密钥")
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
      setSavedNotice(false)
      setConfirmClearKind(undefined)
      if (kind === "apiToken") onTokenChanged()
    } catch {
      const message = tr("删除{0}失败，原有密钥仍保留。请重试。", label)
      if (mounted.current) setError(message)
      throw new Error(message)
    } finally {
      savingNow.current = false
      if (mounted.current) setSaving(false)
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault()
    if (disabled || savingNow.current || testing || asrTesting || (!dirty && !settingsRecovery)) return
    savingNow.current = true
    setSaving(true)
    setError("")
    setSavedNotice(false)
    try {
      const saved = await settingsGate.save(() => saveSettingsDraft(draft, baseline, {
        saveApiToken, deleteApiToken, saveAsrToken, deleteAsrToken, savePreferences: onSave,
      }))
      if (!mounted.current) return
      setDraft(saved)
      setBaseline(saved)
      setSavedNotice(true)
      onTokenChanged()
    } catch (failure) {
      if (!mounted.current) return
      showFailure(failure)
      if (failure instanceof SettingsSaveError && failure.rollbackFailed) {
        await readKeys(true)
        if (mounted.current) onTokenChanged()
      }
    } finally {
      savingNow.current = false
      if (mounted.current) setSaving(false)
    }
  }

  const canTestConnection = Boolean(draft.apiToken.trim()) || isLoopbackBaseUrl(api.baseUrl)
  const leaveNotices = [
    ...(dirty ? [tr("有未保存的修改，离开后将放弃这些修改。")] : []),
    ...(asrTesting ? [tr("语音测试仍在进行，离开不会取消已提交的云端测试。")] : []),
  ]
  const clearLabel = confirmClearKind === "apiToken" ? tr("AI API 密钥") : tr("语音 API 密钥")

  const tabs: ReadonlyArray<{ id: SettingsTarget; label: string; icon: typeof SlidersHorizontal }> = [
    { id: "general", label: tr("通用"), icon: SlidersHorizontal },
    { id: "reading", label: tr("阅读"), icon: BookOpenText },
    { id: "ai", label: tr("AI 生成"), icon: Sparkles },
    { id: "asr", label: tr("语音转写"), icon: AudioLines },
    { id: "youtube", label: tr("YouTube 认证"), icon: KeyRound },
  ]

  async function applyInstantPreference(work: () => void | Promise<void>) {
    const revision = ++instantSaveRevision.current
    setPreferenceError("")
    setInstantSaveState("saving")
    try {
      await work()
      if (mounted.current && instantSaveRevision.current === revision) {
        setInstantSaveState("saved")
      }
    } catch (failure) {
      if (mounted.current && instantSaveRevision.current === revision) {
        setInstantSaveState("idle")
        setPreferenceError(failure instanceof Error ? failure.message : String(failure))
      }
    }
  }

  function applyLanguage(next: LanguageSettings) {
    return applyInstantPreference(() => onLanguageChange(next))
  }

  function applyTheme(next: ThemeMode) {
    return applyInstantPreference(() => onThemeChange(next))
  }

  function applyReading(next: ReadingPreferences) {
    return applyInstantPreference(() => onReadingChange(next))
  }

  function applyUpdatePreferences(next: UpdatePreferences) {
    if (!onUpdatePreferencesChange) return Promise.resolve()
    return applyInstantPreference(() => onUpdatePreferencesChange(next))
  }

  const dirtyTabs = dirtySettingsTabs(draft, baseline)
  const generalSaveStatus = instantSaveStatus({
    instantSaveState: activeTab === "general" ? instantSaveState : "idle",
    hasInstantError: Boolean(preferenceError || languageError),
  })
  const readingSaveStatus = instantSaveStatus({
    instantSaveState: activeTab === "reading" ? instantSaveState : "idle",
    hasInstantError: Boolean(preferenceError),
  })

  function renderFormCardFooter(tab: FormSettingsTabId) {
    const bar = formSaveBarState({
      tab,
      dirty,
      tabDirty: dirtyTabs[tab],
      loading,
      saving,
      testing,
      asrTesting,
      savedNotice,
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
            <button className="primary" type="submit" disabled={disabled || testing || asrTesting || (!dirty && !settingsRecovery)}
              aria-label={tr("保存设置")} title={tr("保存设置")}>
              {saving && <LoaderCircle size={15} className="spin" aria-hidden="true" />}{saving ? tr("保存中…") : tr("保存设置")}
            </button>
          </div>
        </div>
      </footer>
    )
  }

  return <section className={`settings-page${unifiedHeader ? " settings-page-unified" : ""}`} aria-labelledby="settings-heading">
    {unifiedHeader ? (
      <h1 id="settings-heading" className="sr-only">{tr("设置")}</h1>
    ) : (
      <header className="settings-heading">
        <button className="icon-button settings-back" type="button" aria-label={tr("返回")} title={tr("返回")} disabled={saving} onClick={onBack}>
          <ChevronLeft size={18} strokeWidth={2.1} aria-hidden="true" />
        </button>
        <h1 id="settings-heading">{tr("设置")}</h1>
      </header>
    )}
    <div className="settings-sidebar">
      <div className="settings-tabs" role="tablist" aria-orientation="vertical" aria-label={tr("设置分类")} onKeyDown={event => {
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
    <form ref={settingsForm} className="settings-form" onSubmit={event => { void save(event) }} noValidate aria-busy={saving || loading}>
      {loadError && <div className="settings-load-error" role="alert">
        <p>{loadError}</p>
        <button type="button" className="text-button" disabled={loading || saving}
          onClick={() => void readKeys(preserveLoadDraft.current)}>{tr("重新读取")}</button>
      </div>}
      {settingsRecovery && !saving && <p className="settings-error" role="alert">
        {tr("上次未能完成设置保存。请核对服务地址和密钥，然后重新保存设置。")}
      </p>}
      <div id="settings-panel-general" className="settings-panel-stack" role="tabpanel" aria-labelledby="settings-tab-general" hidden={activeTab !== "general"}>
        <LanguageSettingsCard
          value={language}
          onChange={next => { void applyLanguage(next) }}
          theme={theme}
          onThemeChange={next => { void applyTheme(next) }}
          disabled={saving}
          error={preferenceError || languageError}
          saveStatus={generalSaveStatus}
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
          />
        )}
      </div>
      <div id="settings-panel-reading" role="tabpanel" aria-labelledby="settings-tab-reading" hidden={activeTab !== "reading"}>
        <ReadingSettingsCard
          value={reading}
          onChange={next => { void applyReading(next) }}
          appResolvedTheme={resolvedAppTheme}
          disabled={saving}
          error={preferenceError}
          saveStatus={readingSaveStatus}
        />
      </div>
      <div id="settings-panel-ai" role="tabpanel" aria-labelledby="settings-tab-ai" hidden={activeTab !== "ai"}>
      <section className="settings-card" aria-labelledby="settings-ai-heading">
        <header className="settings-card-header">
          <div className="settings-card-title">
            <h2 id="settings-ai-heading">{tr("AI 生成")}</h2>
            <SettingsHelp label={tr("AI 工具说明")}>
              {tr("本机工具（Codex、Claude Code 等）使用本机已安装并登录的程序，留空程序路径会自动查找。自定义 API 使用 OpenAI 兼容接口：地址填 API 根地址，模型填服务商提供的模型 ID，本机 localhost/127.0.0.1 服务可留空密钥。绿点只表示找到程序或配置齐全，不代表已登录。密钥保存在本机私有文件中。")}
            </SettingsHelp>
          </div>
        </header>
        <div className="ai-split">
          <div className="ai-tool-list" id="provider" role="radiogroup" aria-label={tr("默认 AI 工具")} onKeyDown={onToolKeyDown}>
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
                  role="radio"
                  aria-checked={provider === tool.id}
                  tabIndex={provider === tool.id ? 0 : -1}
                  className={`ai-tool${provider === tool.id ? " is-active" : ""}${found ? " is-found" : ""}`}
                  disabled={disabled}
                  onClick={() => selectProvider(tool.id)}
                >
                  <span className="ai-tool-icon" data-tool={tool.id} aria-hidden="true">
                    {tool.id === "api" ? <Plug size={17} strokeWidth={1.8} />
                      : <img src={cliToolIcons[tool.id]} alt="" width={19} height={19} />}
                  </span>
                  <span className="ai-tool-label">{name}</span>
                  <span className="ai-tool-dot" aria-hidden="true" />
                </button>
              )
            })}
          </div>
          <div className="ai-tool-detail" id={`ai-tool-panel-${provider}`}>
          {provider === "api" ? <>
            <label className="settings-field" htmlFor="api-url">
              <span className="settings-label">{tr("API 地址")}</span>
              <input id="api-url" type="url" aria-label={tr("API 地址")} value={api.baseUrl} disabled={disabled}
                placeholder="https://api.example.com/v1" autoComplete="off" spellCheck={false}
                onChange={event => update(current => ({ ...current, preferences: {
                  ...current.preferences, api: { ...current.preferences.api, baseUrl: event.target.value },
                } }), true)} />
            </label>
            <label className="settings-field" htmlFor="api-model">
              <span className="settings-label">{tr("模型")}</span>
              <input id="api-model" type="text" aria-label={tr("API 模型名称")} value={api.model} disabled={disabled}
                placeholder={tr("填写模型 ID")} autoComplete="off" spellCheck={false}
                onChange={event => update(current => ({ ...current, preferences: {
                  ...current.preferences, api: { ...current.preferences.api, model: event.target.value },
                } }), true)} />
            </label>
            <SettingsSecretField id="api-token" label={tr("API 密钥")} value={draft.apiToken} savedValue={baseline.apiToken}
              onChange={apiToken => update(current => ({ ...current, apiToken }), true)}
              onClear={() => setConfirmClearKind("apiToken")} disabled={disabled} clearDisabled={testing || asrTesting} />
            <div className="settings-card-footer settings-connect-row">
              <button className={currentTestResult?.ok ? "secondary connection-ok" : "secondary"} type="button"
                disabled={disabled || testing || !canTestConnection}
                title={currentTestResult?.ok ? tr("重新测试当前配置") : tr("测试当前地址、模型和密钥")}
                onClick={() => void tryConnection()}>
                {testing ? <LoaderCircle size={15} className="spin" aria-hidden="true" />
                  : currentTestResult?.ok ? <span className="settings-green-dot" aria-hidden="true" /> : null}
                {testing ? tr("连接中…") : currentTestResult?.ok ? tr("已连接") : tr("测试连接")}
              </button>
            </div>
            <span className="sr-only" role="status">{currentTestResult?.ok ? tr("已连接") : ""}</span>
            {currentTestResult && !currentTestResult.ok && <p className="settings-test-error" role="alert">{currentTestResult.message}</p>}
          </> : <>
            <div className="settings-field">
              <label className="settings-label" htmlFor={`${provider}-model`}>{tr("模型")}</label>
              <div className="settings-field-control">
                <CliModelPicker
                  id={`${provider}-model`}
                  provider={provider}
                  catalog={visibleLiveCatalog?.catalog ?? cliCatalogs[provider] ?? builtinCliCatalog(provider)}
                  catalogStatus={visibleLiveCatalog?.state === "ready" ? undefined : visibleLiveCatalog?.state}
                  onOpen={liveCatalogTool ? refreshLiveCliCatalog : undefined}
                  value={cliSettings[provider] ?? defaultCliModelSettings}
                  disabled={disabled}
                  onChange={next => update(current => {
                    const existingCli = current.preferences.cli ?? defaultCliPreferences()
                    return {
                      ...current,
                      preferences: {
                        ...current.preferences,
                        cli: { ...existingCli, [provider]: next },
                      },
                    }
                  })}
                />
              </div>
            </div>
            <div className="settings-field">
              <label className="settings-label" htmlFor={`${provider}-path`}>{tr("程序路径")}</label>
              <div className="settings-field-control">
                <div className="settings-path-row">
                  <input id={`${provider}-path`} type="text" aria-label={tr("{0} 路径", providerNames[provider])} disabled={disabled}
                    placeholder={toolInfo?.executable || tr("留空自动查找")} value={paths[provider] ?? ""} autoComplete="off" spellCheck={false}
                    onChange={event => update(current => ({ ...current, preferences: {
                      ...current.preferences, paths: { ...current.preferences.paths, [provider]: event.target.value },
                    } }))} />
                  <button type="button" className="secondary" disabled={disabled || pickingTool}
                    onClick={() => void chooseExecutable(provider)}>
                    <FolderOpen size={15} aria-hidden="true" /> {tr("选择…")}
                  </button>
                </div>
              </div>
            </div>
            <div className="settings-tool-status" role="status">
              {toolInfo?.executable ? <span className="settings-recognized" title={tr("仅表示已找到可执行文件，不代表已登录")}>
                <span className="settings-green-dot" aria-hidden="true" />{tr("已检测到")} {providerNames[provider]}
              </span> : toolError || (toolInfo ? tr("未检测到 {0}，请填写程序路径", providerNames[provider]) : tr("正在查找本机工具…"))}
              {provider === "claude" && toolInfo?.executable && !toolInfo.keyAvailable &&
                <p id="claude-auth-status" tabIndex={-1}>{tr("请为本机 Claude Code 配置 ANTHROPIC_API_KEY。")}</p>}
              {provider !== "codex" && provider !== "claude" &&
                <p id={`${provider}-note`} className="settings-tool-note">
                  {tr("将使用本机 {0} 的登录状态。", providerNames[provider])}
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
        title={tr("删除已保存密钥")}
        message={tr("立即删除本机保存的{0}？\n取消设置不会恢复已删除的密钥。", clearLabel)}
        confirmLabel={tr("删除密钥")}
        danger
        onConfirm={() => executeClearCredential(confirmClearKind)}
        onCancel={() => setConfirmClearKind(undefined)}
      />
    )}
    {pendingLeaveAction && (
      <ConfirmDialog
        title={tr("离开设置")}
        message={leaveNotices.join("\n") + tr("\n仍要离开设置？")}
        confirmLabel={tr("放弃并离开")}
        danger={dirty}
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
