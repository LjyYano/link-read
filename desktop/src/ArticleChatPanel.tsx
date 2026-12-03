import { ArrowRight, ArrowUp, Check, ChevronDown, CircleAlert, Copy, FileText, Globe, LoaderCircle, Square, Trash2, Wrench, X } from "lucide-react"
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { providerNames, type ArticleChatCitation, type ArticleChatContext, type ArticleChatMessage, type ArticleChatMode } from "./api"
import { isProvider } from "./aiTools"
import { cleanStreamingAnswer, parseChatAnswer, type AnswerInline, type ArticleChatOverride, type ArticleChatSession, type PendingArticleChat } from "./articleChatState"
import { filterCliModels, isValidCliModel, type CliModelCatalog } from "./cliModels"
import { ConfirmDialog } from "./ConfirmDialog"
import { locale, tr, translateDetail } from "./language.ts"
import { articleChatToolLabel, type ArticleChatConfiguration } from "./useArticleChat"
import "./article-chat.css"

export type ArticleChatPanelProps = {
  session: ArticleChatSession
  configuration: ArticleChatConfiguration
  defaultConfiguration: ArticleChatConfiguration
  providerChoices: ArticleChatConfiguration[]
  cliModelCatalog?: CliModelCatalog
  modelOverride: ArticleChatOverride
  onChangeModelOverride: (override: ArticleChatOverride) => void
  pickerOpen: boolean
  onPickerOpenChange: (open: boolean) => void
  answerMode: ArticleChatMode
  useCliTools: boolean
  focusRequest: number
  onClose: () => void
  onOpenAiSettings: () => void
  onChangeAnswerMode: (mode: ArticleChatMode) => void
  onToggleUseCliTools: () => void
  onOpenExternal: (url: string) => void
  onDraft: (text: string) => void
  onAttach: (context: ArticleChatContext | null, draft?: string) => void
  onAsk: (question: string, context: ArticleChatContext | null) => Promise<void>
  onStop: (requestId: string) => Promise<void>
  onClear: () => Promise<void>
  onReload: () => void
  onJumpCue: (startCue: number, endCue: number) => void
  onJumpCitation: (citation: ArticleChatCitation) => void
}

function sizeComposer(field: HTMLTextAreaElement) {
  field.style.height = "auto"
  field.style.height = `${field.scrollHeight}px`
}

function ContextQuote({ context, onJumpCue, onRemove }: {
  context: ArticleChatContext
  onJumpCue: ArticleChatPanelProps["onJumpCue"]
  onRemove?: () => void
}) {
  const { startSegmentIndex: start, endSegmentIndex: end, timeLabel } = context
  const label = context.kind === "concept" ? tr("Keyword") : tr("Selected passage")
  return <div className="chat-context">
    <div className="chat-context-heading">
      <span>{label}</span>
      {start != null && timeLabel && <button type="button" className="chat-time" title={tr("Jump to {0} in Transcript", timeLabel)}
        onClick={() => onJumpCue(start, end ?? start)}>{timeLabel}</button>}
      {start != null && !timeLabel && <button type="button" className="chat-time"
        onClick={() => onJumpCue(start, end ?? start)}>{tr("Jump to Transcript")}</button>}
    </div>
    {context.kind === "concept" && <span className="chat-context-term" title={context.label}>{context.label}</span>}
    {context.text && <span className="chat-context-text" title={context.text}>{context.text}</span>}
    {onRemove && <button type="button" className="chat-icon chat-context-remove" aria-label={tr("Remove attached context")}
      title={tr("Remove attached context")} onClick={onRemove}><X size={14} aria-hidden="true" /></button>}
  </div>
}

function UserQuestion({ question, context, onJumpCue }: {
  question: string
  context: ArticleChatContext | null
  onJumpCue: ArticleChatPanelProps["onJumpCue"]
}) {
  return <div className="chat-question" role="group" aria-label={tr("Your question")}>
    {context && <ContextQuote context={context} onJumpCue={onJumpCue} />}
    <p>{question}</p>
  </div>
}

type AnswerActions = Pick<ArticleChatPanelProps, "onJumpCitation" | "onOpenExternal">
const noCitations: readonly ArticleChatCitation[] = []

function renderInline(nodes: AnswerInline[], actions: AnswerActions): ReactNode {
  return nodes.map((node, index) => {
    switch (node.type) {
      case "text": return <Fragment key={index}>{node.text}</Fragment>
      case "code": return <code key={index}>{node.text}</code>
      case "bold": return <strong key={index}>{renderInline(node.children, actions)}</strong>
      case "link": return <button type="button" key={index} className="chat-link" title={node.url}
        onClick={() => actions.onOpenExternal(node.url)}>{node.label}</button>
      case "citation": {
        const { citation } = node
        const quote = Array.from(citation.quote)
        const excerpt = quote.slice(0, 180).join("") + (quote.length > 180 ? "…" : "")
        return <button type="button" key={index} className="chat-citation" title={`${citation.timeLabel} · ${excerpt}`}
          aria-label={tr("Jump to source {0} at {1}", citation.id, citation.timeLabel)}
          onClick={() => actions.onJumpCitation(citation)}>[{citation.id}]</button>
      }
    }
  })
}

function AnswerProse({ text, citations = noCitations, ...actions }: AnswerActions & {
  text: string; citations?: readonly ArticleChatCitation[]
}) {
  const blocks = useMemo(() => parseChatAnswer(text, citations), [text, citations])
  return <div className="chat-prose">
    {blocks.map((block, index) => {
      if (block.type === "paragraph") return <p key={index}>{renderInline(block.children, actions)}</p>
      if (block.type === "heading") return <h4 key={index} className="chat-answer-heading">{renderInline(block.children, actions)}</h4>
      const items = block.items.map((item, itemIndex) => <li key={itemIndex}>{renderInline(item, actions)}</li>)
      return block.ordered ? <ol key={index} start={block.start}>{items}</ol> : <ul key={index}>{items}</ul>
    })}
  </div>
}

function AssistantAnswer({ message, followUps, canAsk, onFollowUp, ...actions }: AnswerActions & {
  message: ArticleChatMessage
  followUps: string[]
  canAsk: boolean
  onFollowUp: (question: string) => void
}) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "error">("idle")
  const copyTimer = useRef<number>(undefined)
  useEffect(() => () => window.clearTimeout(copyTimer.current), [])
  const provider = isProvider(message.provider) ? providerNames[message.provider] : message.provider
  const model = [provider, message.model].filter(Boolean).join(" · ")
  const modeLabel = message.answerMode === "article" ? tr("Article only") : message.usedCliTools ? tr("CLI tools") : ""

  async function copyAnswer() {
    try {
      await navigator.clipboard.writeText(message.content)
      setCopyState("copied")
    } catch {
      setCopyState("error")
    }
    window.clearTimeout(copyTimer.current)
    copyTimer.current = window.setTimeout(() => setCopyState("idle"), 2200)
  }

  return <div className="chat-answer" role="group" aria-label={tr("AI answer")}>
    <AnswerProse text={message.content} citations={message.citations} {...actions} />
    {message.citations.length > 0 && <div className="chat-sources">
      <h3>{tr("Sources")}</h3>
      <ul>{message.citations.map(citation => <li key={citation.id}>
        <button type="button" className="chat-source" onClick={() => actions.onJumpCitation(citation)}>
          <span className="chat-source-meta">
            <span className="chat-citation" aria-hidden="true">[{citation.id}]</span>
            <span className="chat-timestamp">{citation.timeLabel}</span>
            {citation.chapterTitle && <span className="chat-truncate" title={citation.chapterTitle}>{citation.chapterTitle}</span>}
          </span>
          <span className="chat-source-quote" title={citation.quote}>{citation.quote}</span>
        </button>
      </li>)}</ul>
    </div>}
    {message.contextMode === "windowed" && <p className="chat-context-mode">{tr("Based on overview and most relevant excerpts")}</p>}
    <div className="chat-answer-footer">
      <button type="button" className="chat-quiet" onClick={() => void copyAnswer()}>
        {copyState === "copied" ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
        {copyState === "copied" ? tr("Copied") : tr("Copy answer")}
      </button>
      {modeLabel && <span className="chat-answer-mode">{modeLabel}</span>}
      {model && <span className="chat-truncate" title={model}>{model}</span>}
    </div>
    {copyState !== "idle" && <p className={copyState === "error" ? "chat-inline-error" : "chat-sr-only"} role="status">
      {copyState === "copied" ? tr("Copied") : tr("Could not copy the answer.")}</p>}
    {followUps.length > 0 && <div className="chat-follow-ups" role="group" aria-label={tr("Follow-up questions")}>
      {followUps.map(question => <button type="button" key={question} disabled={!canAsk}
        onClick={() => onFollowUp(question)}>{question}</button>)}
    </div>}
  </div>
}

function StreamingAnswer({ pending, stopping, onStop, ...actions }: AnswerActions & {
  pending: PendingArticleChat; stopping: boolean; onStop: () => void
}) {
  return <div className="chat-answer is-streaming" role="group" aria-label={tr("AI answer in progress")}>
    <AnswerProse text={cleanStreamingAnswer(pending.streamingText)} {...actions} />
    <div className="chat-answer-footer chat-stream-footer">
      <span role="status">{stopping ? tr("Stopping…") : tr("Generating…")}</span>
      {pending.toolLabel && <span className="chat-truncate" title={pending.toolLabel}>{pending.toolLabel}</span>}
      <button type="button" className="chat-quiet" disabled={stopping} onClick={onStop}>{tr("Stop")}</button>
    </div>
  </div>
}

function ChatModelOptions({ configuration, catalog, onSelect }: {
  configuration: ArticleChatConfiguration
  catalog?: CliModelCatalog
  onSelect: (model: string) => void
}) {
  const [draft, setDraft] = useState("")
  const { model } = configuration
  const cliDefault = catalog?.defaultModel
  const options = filterCliModels(catalog?.models ?? [], draft, model)
  const custom = draft.trim()
  const valid = isValidCliModel(draft) && isValidCliModel(custom)
  return <div className="chat-model-options" role="group" aria-label={tr("Model")}>
    <form className="chat-model-input" onSubmit={event => {
      event.preventDefault()
      if (valid) onSelect(custom)
    }}>
      <input value={draft} onChange={event => setDraft(event.target.value)} aria-label={tr("Model ID")}
        placeholder={tr("Search or enter a model ID")} autoComplete="off" />
      <button type="submit" className="chat-quiet" disabled={!valid}>{tr("Use model")}</button>
    </form>
    <div className="chat-model-list">
      <button type="button" className="chat-model-row" aria-pressed={!model} onClick={() => onSelect("")}>
        <span className="chat-truncate">{tr("CLI default")}</span>
        {cliDefault && <span className="chat-truncate chat-model-secondary">{cliDefault}</span>}
        {!model && <Check size={14} aria-hidden="true" />}
      </button>
      {options.map(option => <button type="button" key={option.id} className="chat-model-row"
        title={option.id} aria-pressed={model === option.id} onClick={() => onSelect(option.id)}>
        <span className="chat-truncate">{option.label}</span>
        {model === option.id && <Check size={14} aria-hidden="true" />}
      </button>)}
    </div>
  </div>
}

function ChatModelPicker({ configuration, defaultConfiguration, providerChoices, cliModelCatalog, modelOverride,
  onChangeModelOverride, pickerOpen, onPickerOpenChange, onOpenAiSettings }: Pick<ArticleChatPanelProps,
    "configuration" | "defaultConfiguration" | "providerChoices" | "cliModelCatalog" | "modelOverride"
    | "onChangeModelOverride" | "pickerOpen" | "onPickerOpenChange" | "onOpenAiSettings">) {
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const popover = useRef<HTMLDivElement>(null)
  const toolLabel = articleChatToolLabel(configuration)
  const restoreFocus = useRef(false)

  useLayoutEffect(() => {
    if (pickerOpen) {
      restoreFocus.current = true
      popover.current?.querySelector("button")?.focus({ preventScroll: true })
    } else if (restoreFocus.current) {
      restoreFocus.current = false
      trigger.current?.focus({ preventScroll: true })
    }
  }, [pickerOpen])

  useEffect(() => {
    if (!pickerOpen) return
    function outside(event: Event) {
      if (!(event.target instanceof Node) || root.current?.contains(event.target)) return
      restoreFocus.current = false
      onPickerOpenChange(false)
    }
    function onBlur() {
      window.requestAnimationFrame(() => {
        if (document.activeElement instanceof HTMLIFrameElement && popover.current) {
          restoreFocus.current = false
          onPickerOpenChange(false)
        }
      })
    }
    document.addEventListener("pointerdown", outside, true)
    window.addEventListener("blur", onBlur)
    return () => {
      document.removeEventListener("pointerdown", outside, true)
      window.removeEventListener("blur", onBlur)
    }
  }, [pickerOpen, onPickerOpenChange])

  function select(override: ArticleChatOverride) {
    onChangeModelOverride(override)
    onPickerOpenChange(false)
  }

  return <div className="chat-model-picker" ref={root}>
    <button type="button" ref={trigger} className="chat-tool-pill" aria-haspopup="dialog" aria-expanded={pickerOpen}
      aria-controls={pickerOpen ? "chat-model-popover" : undefined} aria-label={tr("Switch Q&A model")}
      title={tr("Switch Q&A model")} onClick={() => onPickerOpenChange(!pickerOpen)}>
      {modelOverride && <span className="chat-model-dot" data-ready="true" role="img" aria-label={tr("Using a dedicated Q&A model")} />}
      <span className="chat-truncate">{toolLabel}</span>
      <ChevronDown size={13} aria-hidden="true" />
    </button>
    {pickerOpen && <div ref={popover} id="chat-model-popover" className="chat-model-popover" role="dialog" aria-label={tr("Switch Q&A model")}>
      <button type="button" className="chat-model-row chat-model-default" aria-pressed={!modelOverride} onClick={() => select(null)}>
        <span className="chat-model-default-copy">
          <span className="chat-truncate">{tr("Follow AI Generation default")}</span>
          <span className="chat-truncate chat-model-secondary">{articleChatToolLabel(defaultConfiguration)}</span>
        </span>
        {!modelOverride && <Check size={14} aria-hidden="true" />}
      </button>
      <div className="chat-model-providers" role="group" aria-label={tr("AI tool")}>
        {providerChoices.map(choice => {
          const ready = choice.ready && !choice.toolWarning
          const selected = modelOverride?.provider === choice.provider
          return <button type="button" key={choice.provider} className="chat-model-row" aria-pressed={selected}
            disabled={!ready} title={choice.toolWarning}
            onClick={() => { if (!selected) onChangeModelOverride({ provider: choice.provider, model: choice.model }) }}>
            <span aria-hidden="true" className="chat-model-dot" data-ready={ready} />
            <span className="chat-truncate">{choice.providerLabel}</span>
            {choice.toolWarning && <span className="chat-truncate chat-model-secondary">{tr("Unavailable")}</span>}
            {selected && <Check size={14} aria-hidden="true" />}
          </button>
        })}
      </div>
      {configuration.provider !== "api" && configuration.ready && !configuration.toolWarning &&
        <ChatModelOptions key={configuration.provider} configuration={configuration} catalog={cliModelCatalog}
          onSelect={model => select({ provider: configuration.provider, model })} />}
      <footer className="chat-model-footer">
        <button type="button" className="chat-model-row" onClick={() => {
          onPickerOpenChange(false)
          onOpenAiSettings()
        }}>{tr("Open AI settings…")}</button>
      </footer>
    </div>}
  </div>
}

function Waiting({ pending, stopping, onStop }: { pending: PendingArticleChat; stopping: boolean; onStop: () => void }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const tick = () => setNow(Date.now())
    tick()
    const timer = window.setInterval(tick, 500)
    return () => window.clearInterval(timer)
  }, [pending.requestId])
  const seconds = Math.floor((now - pending.startedAt) / 1000)
  const status = stopping ? tr("Stopping…")
    : pending.answerMode === "article" ? tr("Reading article and preparing answer…")
    : pending.usedCliTools ? tr("Running with local CLI capabilities…")
    : tr("Reading article and searching if needed…")
  return <div className="chat-waiting">
    <LoaderCircle size={16} className="spin" aria-hidden="true" />
    <div className="chat-waiting-copy">
      <p role="status">{status}</p>
      <div className="chat-waiting-meta">
        {pending.toolLabel && <span className="chat-truncate" title={pending.toolLabel}>{pending.toolLabel}</span>}
        {seconds >= 2 && <span className="chat-timestamp">{tr("{0}s", new Intl.NumberFormat(locale()).format(seconds))}</span>}
      </div>
    </div>
    <button type="button" className="chat-quiet" disabled={stopping} onClick={onStop}>{tr("Stop")}</button>
  </div>
}

export function ArticleChatPanel({ session, configuration, answerMode, useCliTools, focusRequest, onClose, onOpenAiSettings,
  onChangeAnswerMode, onToggleUseCliTools, onOpenExternal, onDraft, onAttach, onAsk, onStop, onClear, onReload,
  onJumpCue, onJumpCitation, ...modelPicker }: ArticleChatPanelProps) {
  const composer = useRef<HTMLTextAreaElement>(null)
  const thread = useRef<HTMLDivElement>(null)
  const keepLatest = useRef(true)
  const composing = useRef(false)
  const [confirmClear, setConfirmClear] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [stopError, setStopError] = useState("")
  const { messages, pending, draft, attachedContext, lastFailed, error, loadError, status } = session
  const { toolWarning, ready } = configuration
  const showCliTools = answerMode === "web" && configuration.provider !== "api"
  const composerHint = !ready ? tr("Checking AI settings…")
    : answerMode === "article" ? (locale() === "zh-CN" ? tr("Grounded in this article") : tr("Article only"))
    : showCliTools && useCliTools ? tr("Article + Web · Local CLI tools enabled") : tr("Article + Web")
  const canAsk = ready && !toolWarning && !pending && !confirmClear
  const questionTooLong = Array.from(draft.trim()).length > 4000
  const canSend = Boolean(canAsk && draft.trim() && !questionTooLong)
  const latestAnswer = messages.at(-1)?.role === "assistant" ? messages.at(-1) : undefined

  useLayoutEffect(() => {
    if (focusRequest) composer.current?.focus({ preventScroll: true })
  }, [focusRequest])

  useLayoutEffect(() => {
    if (composer.current) sizeComposer(composer.current)
  }, [draft])

  useLayoutEffect(() => {
    const field = composer.current
    const input = field?.parentElement
    if (!field || !input) return
    let width = input.clientWidth
    const observer = new ResizeObserver(() => {
      if (input.clientWidth === width) return
      width = input.clientWidth
      sizeComposer(field)
    })
    observer.observe(input)
    return () => observer.disconnect()
  }, [])

  useLayoutEffect(() => {
    const view = thread.current
    if (view && keepLatest.current) view.scrollTop = view.scrollHeight
  }, [messages, pending, lastFailed, stopError])

  function ask(question: string, context: ArticleChatContext | null = null) {
    if (!canAsk) return
    setStopError("")
    keepLatest.current = true
    void onAsk(question, context)
  }

  async function stop() {
    if (!pending || stopping) return
    setStopping(true)
    setStopError("")
    try { await onStop(pending.requestId) }
    catch (failure) { setStopError(tr("Could not stop the article question") + " · " + translateDetail(String(failure))) }
    finally { setStopping(false) }
  }

  return <aside className="article-chat-panel" id="article-chat-panel" aria-labelledby="article-chat-title">
    <header className="chat-header">
      <h2 id="article-chat-title">{tr("Ask AI")}</h2>
      <ChatModelPicker configuration={configuration} onOpenAiSettings={onOpenAiSettings} {...modelPicker} />
      <div className="chat-header-actions">
        <button className="chat-icon" type="button" aria-label={tr("Clear conversation")} title={tr("Clear conversation")}
          disabled={status !== "ready" || !messages.length || Boolean(pending)} onClick={event => {
            event.currentTarget.focus({ preventScroll: true })
            setConfirmClear(true)
          }}>
          <Trash2 size={15} aria-hidden="true" />
        </button>
        <button className="chat-icon" type="button" aria-label={tr("Close (Esc)")} title={tr("Close (Esc)")} onClick={onClose}>
          <X size={16} aria-hidden="true" />
        </button>
      </div>
    </header>
    <div ref={thread} className="chat-thread" onScroll={event => {
      const view = event.currentTarget
      keepLatest.current = view.scrollHeight - view.clientHeight - view.scrollTop < 40
    }}>
      {status === "ready" && !messages.length && !pending && !lastFailed && <div className="chat-intro">
        <h3>{tr("Ask anything about this article")}</h3>
        <p>{answerMode === "article"
          ? tr("Answers strictly from the saved article and links back to the original transcript.")
          : tr("References the saved article with verified citations, and can draw on broader knowledge or web search.")}</p>
      </div>}
      {toolWarning && <div className="chat-alert chat-configuration" role="status">
        <CircleAlert size={15} aria-hidden="true" />
        <div><p>{toolWarning}</p><button type="button" className="chat-quiet" onClick={onOpenAiSettings}>{tr("Open AI settings")}</button></div>
      </div>}
      {status === "ready" && !messages.length && !pending && !lastFailed && session.suggestedQuestions.length > 0 &&
        <ul className="chat-suggestions" aria-label={tr("Suggested questions")}>
          {session.suggestedQuestions.map(question => <li key={question}>
            <button type="button" disabled={!canAsk} onClick={() => ask(question)}>
              <span>{question}</span><ArrowRight size={14} aria-hidden="true" />
            </button>
          </li>)}
        </ul>}
      {(status === "idle" || status === "loading") && !pending && <div className="chat-loading" role="status">
        <LoaderCircle size={15} className="spin" aria-hidden="true" />{tr("Loading conversation…")}
      </div>}
      {status === "error" && !error && !pending && <div className="chat-alert">
        <CircleAlert size={15} aria-hidden="true" />
        <div><p role="alert">{loadError || tr("Could not load this conversation.")}</p>
          <button type="button" className="chat-quiet" onClick={onReload}>{tr("Retry")}</button></div>
      </div>}
      {messages.map(message => message.role === "user"
        ? <UserQuestion key={message.id} question={message.content} context={message.context} onJumpCue={onJumpCue} />
        : <AssistantAnswer key={message.id} message={message} canAsk={Boolean(canAsk)} onJumpCitation={onJumpCitation}
          onOpenExternal={onOpenExternal} followUps={message === latestAnswer ? message.followUps : []} onFollowUp={ask} />)}
      {pending && <>
        <UserQuestion question={pending.question} context={pending.context} onJumpCue={onJumpCue} />
        {pending.streamingText
          ? <StreamingAnswer pending={pending} stopping={stopping} onStop={() => void stop()}
            onJumpCitation={onJumpCitation} onOpenExternal={onOpenExternal} />
          : <Waiting pending={pending} stopping={stopping} onStop={() => void stop()} />}
        {stopError && <p className="chat-inline-error" role="alert">{stopError}</p>}
      </>}
      {error && lastFailed && <>
        <UserQuestion question={lastFailed.question} context={lastFailed.context} onJumpCue={onJumpCue} />
        <div className="chat-alert" data-cancelled={error.code === "cancelled"}>
          <CircleAlert size={15} aria-hidden="true" />
          <div><p role="alert">{translateDetail(error.message)}</p>
            <div className="chat-error-actions">
              <button type="button" className="chat-quiet" disabled={!canAsk} onClick={() => ask(lastFailed.question, lastFailed.context)}>{tr("Retry")}</button>
              <button type="button" className="chat-quiet" onClick={() => {
                onAttach(lastFailed.context, lastFailed.question)
                composer.current?.focus({ preventScroll: true })
              }}>{tr("Edit")}</button>
              {(error.action === "settings" || error.action === "setup") && <button type="button" className="chat-quiet"
                onClick={onOpenAiSettings}>{tr("Check AI settings")}</button>}
            </div>
          </div>
        </div>
      </>}
    </div>
    <form className="chat-composer" onSubmit={event => {
      event.preventDefault()
      if (canSend && !composing.current) ask(draft, attachedContext)
    }}>
      {attachedContext && <ContextQuote context={attachedContext} onJumpCue={onJumpCue} onRemove={() => {
        onAttach(null)
        composer.current?.focus({ preventScroll: true })
      }} />}
      <div className="chat-input">
        <textarea ref={composer} rows={1} aria-label={tr("Ask about this article")} placeholder={tr("Ask about this article…")}
          value={draft} onChange={event => onDraft(event.target.value)} aria-invalid={questionTooLong || undefined}
          onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }}
          onKeyDown={event => {
            if (event.key !== "Enter" || event.shiftKey || composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return
            event.preventDefault()
            if (canSend && !event.repeat) ask(draft, attachedContext)
          }} />
        {pending ? <button type="button" className="chat-send" aria-label={tr("Stop")} title={tr("Stop")} disabled={stopping}
          onClick={() => void stop()}><Square size={14} aria-hidden="true" /></button>
          : <button type="submit" className="chat-send" aria-label={tr("Send")} title={tr("Send")} disabled={!canSend}>
            <ArrowUp size={17} aria-hidden="true" /></button>}
      </div>
      <div className="chat-mode-bar">
        <div className="chat-scope" role="group" aria-label={tr("Answer scope")}>
          <button type="button" aria-pressed={answerMode === "web"} onClick={() => onChangeAnswerMode("web")}>
            <Globe size={13} aria-hidden="true" />{tr("Article + Web")}
          </button>
          <button type="button" aria-pressed={answerMode === "article"} onClick={() => onChangeAnswerMode("article")}>
            <FileText size={13} aria-hidden="true" />{tr("Article only")}
          </button>
        </div>
        {showCliTools && <button type="button" className="chat-cli-tools" aria-pressed={useCliTools} onClick={onToggleUseCliTools}
          title={tr("Allow Q&A to use your locally configured CLI tools and MCP servers (article generation stays sandboxed)")}>
          <Wrench size={13} aria-hidden="true" />{tr("CLI tools")}
        </button>}
      </div>
      {questionTooLong && <p className="chat-inline-error" role="status">{tr("Enter a question with 1 to 4000 characters")}</p>}
      <div className="chat-composer-hint">
        <span>{composerHint}</span>
        <span title={tr("Shift+Enter for a new line")}>{tr("Enter to send")}</span>
      </div>
    </form>
    {confirmClear && <ConfirmDialog title={tr("Clear conversation?")}
      message={tr("This removes the saved questions and answers for this article.")} confirmLabel={tr("Clear conversation")} danger
      onConfirm={async () => {
        await onClear()
        setConfirmClear(false)
        requestAnimationFrame(() => composer.current?.focus({ preventScroll: true }))
      }}
      onCancel={() => setConfirmClear(false)} />}
  </aside>
}
