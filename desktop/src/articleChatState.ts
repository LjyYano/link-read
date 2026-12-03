import type { ArticleChatAnswer, ArticleChatCitation, ArticleChatContext, ArticleChatData, ArticleChatMode, GenerationFailure } from "./api.ts"
import { isProvider, type Provider } from "./aiTools.ts"
import { isValidCliModel } from "./cliModels.ts"

type ChatQuestion = { question: string; context: ArticleChatContext | null }
export type PendingArticleChat = ChatQuestion & {
  requestId: string; startedAt: number; toolLabel?: string; answerMode: ArticleChatMode; usedCliTools: boolean
  streamingText: string
}
export type ArticleChatSession = {
  status: "idle" | "loading" | "ready" | "error"
  messages: ArticleChatData["messages"]
  suggestedQuestions: string[]
  draft: string
  attachedContext: ArticleChatContext | null
  pending: PendingArticleChat | null
  error: GenerationFailure | null
  lastFailed: ChatQuestion | null
  loadError: string
}
export type ArticleChatSessions = Record<string, ArticleChatSession>

const chatModeKey = "linkread.articleChat.mode"
const chatUseCliToolsKey = "linkread.articleChat.useCliTools"
const chatOverrideKey = "linkread.articleChat.override"

export type ArticleChatOverride = { provider: Provider; model: string } | null

function sanitizeChatOverride(value: unknown): ArticleChatOverride {
  if (!value || typeof value !== "object" || !("provider" in value) || !isProvider(value.provider)
    || !("model" in value) || typeof value.model !== "string" || /[\u0000-\u001f\u007f-\u009f]/.test(value.model)) return null
  const model = value.model.trim()
  if (value.provider === "api" ? !model || Array.from(model).length > 256 : model && !isValidCliModel(model)) return null
  return { provider: value.provider, model }
}

export function loadArticleChatOverride(storage?: Pick<Storage, "getItem">): ArticleChatOverride {
  try { return sanitizeChatOverride(JSON.parse((storage ?? localStorage).getItem(chatOverrideKey) ?? "null")) }
  catch { return null }
}

export function saveArticleChatOverride(override: ArticleChatOverride, storage?: Pick<Storage, "setItem">): void {
  try { (storage ?? localStorage).setItem(chatOverrideKey, JSON.stringify(sanitizeChatOverride(override))) }
  catch { /* Keep the preference in memory when storage is unavailable. */ }
}

export function loadArticleChatMode(storage?: Pick<Storage, "getItem">): ArticleChatMode {
  try { return (storage ?? localStorage).getItem(chatModeKey) === "article" ? "article" : "web" }
  catch { return "web" }
}

export function saveArticleChatMode(mode: ArticleChatMode, storage?: Pick<Storage, "setItem">): void {
  try { (storage ?? localStorage).setItem(chatModeKey, mode) }
  catch { /* Keep the preference in memory when storage is unavailable. */ }
}

export function loadArticleChatUseCliTools(storage?: Pick<Storage, "getItem">): boolean {
  try { return (storage ?? localStorage).getItem(chatUseCliToolsKey) === "true" }
  catch { return false }
}

export function saveArticleChatUseCliTools(enabled: boolean, storage?: Pick<Storage, "setItem">): void {
  try { (storage ?? localStorage).setItem(chatUseCliToolsKey, String(enabled)) }
  catch { /* Keep the preference in memory when storage is unavailable. */ }
}

export const minChatPanelWidth = 320
export const defaultChatPanelWidth = 368
export const maxChatPanelWidth = 480

export function clampChatPanelWidth(width: number, maximum = maxChatPanelWidth) {
  return Math.round(Math.max(minChatPanelWidth, Math.min(maximum, maxChatPanelWidth, width)))
}

const emptySession: ArticleChatSession = {
  status: "idle", messages: [], suggestedQuestions: [], draft: "", attachedContext: null,
  pending: null, error: null, lastFailed: null, loadError: "",
}

export function articleChatSession(sessions: ArticleChatSessions, articleId: string): ArticleChatSession {
  return Object.prototype.hasOwnProperty.call(sessions, articleId) ? sessions[articleId] : emptySession
}

function updateSession(sessions: ArticleChatSessions, articleId: string, update: (session: ArticleChatSession) => ArticleChatSession) {
  const previous = articleChatSession(sessions, articleId)
  const next = update(previous)
  return previous === next ? sessions : { ...sessions, [articleId]: next }
}

export function beginLoad(sessions: ArticleChatSessions, articleId: string, refresh = false) {
  return updateSession(sessions, articleId, session => session.status === "idle" || session.status === "error" || (refresh && session.status === "ready")
    ? { ...session, status: "loading", loadError: "" } : session)
}

export function finishLoad(sessions: ArticleChatSessions, articleId: string, data: ArticleChatData) {
  if (data.articleId !== articleId) return sessions
  return updateSession(sessions, articleId, session => session.status === "loading"
    ? { ...session, status: "ready", messages: data.messages, suggestedQuestions: data.suggestedQuestions } : session)
}

export function failLoad(sessions: ArticleChatSessions, articleId: string, loadError: string) {
  return updateSession(sessions, articleId, session => session.status === "loading"
    ? { ...session, status: "error", loadError } : session)
}

export function setDraft(sessions: ArticleChatSessions, articleId: string, draft: string) {
  return updateSession(sessions, articleId, session => ({ ...session, draft }))
}

export function attachContext(sessions: ArticleChatSessions, articleId: string, attachedContext: ArticleChatContext, draft?: string) {
  return updateSession(sessions, articleId, session => ({ ...session, attachedContext, draft: draft ?? session.draft }))
}

export function clearContext(sessions: ArticleChatSessions, articleId: string) {
  return updateSession(sessions, articleId, session => session.attachedContext ? { ...session, attachedContext: null } : session)
}

export function beginAsk(sessions: ArticleChatSessions, articleId: string, pending: Omit<PendingArticleChat, "streamingText">) {
  return updateSession(sessions, articleId, session => {
    const question = pending.question.trim()
    if (session.pending || !question) return session
    const sentDraft = question === session.draft.trim() && pending.context === session.attachedContext
    return { ...session, pending: { ...pending, question, streamingText: "" }, error: null, lastFailed: null,
      draft: sentDraft ? "" : session.draft, attachedContext: sentDraft ? null : session.attachedContext }
  })
}

export function appendAskDelta(sessions: ArticleChatSessions, articleId: string, requestId: string, delta: string) {
  if (!delta) return sessions
  return updateSession(sessions, articleId, session => session.pending?.requestId === requestId
    ? { ...session, pending: { ...session.pending, streamingText: session.pending.streamingText + delta } } : session)
}

export function cleanStreamingAnswer(raw: string): string {
  const prose = raw.replace(/<follow_ups(?:>|\s|$)[\s\S]*$/i, "")
    .replace(/[ \t]*\[\[cue:[^\]\r\n]*\]\](?=[\s.,!?;:。，！？、；：)）])/gi, "")
    .replace(/\[\[cue:.*?(?:\]\]|(?=\r?$))/gim, "")
  const lower = prose.toLowerCase()
  for (const marker of ["<follow_ups>", "[[cue:"]) {
    for (let length = marker.length - 1; length > 0; length--) {
      if (lower.endsWith(marker.slice(0, length))) return prose.slice(0, -length).trimEnd()
    }
  }
  return prose.trimEnd()
}

export function finishAsk(sessions: ArticleChatSessions, articleId: string, requestId: string, answer: ArticleChatAnswer) {
  if (answer.articleId !== articleId) return sessions
  return updateSession(sessions, articleId, session => session.pending?.requestId === requestId
    ? { ...session, status: "ready", loadError: "", pending: null, messages: answer.messages,
      suggestedQuestions: answer.suggestedQuestions, error: null, lastFailed: null } : session)
}

export function failAsk(sessions: ArticleChatSessions, articleId: string, requestId: string, error: GenerationFailure) {
  return updateSession(sessions, articleId, session => {
    if (session.pending?.requestId !== requestId) return session
    const { question, context } = session.pending
    return { ...session, pending: null, error, lastFailed: { question, context } }
  })
}

export function cancelAsk(sessions: ArticleChatSessions, articleId: string, requestId: string) {
  return failAsk(sessions, articleId, requestId, {
    message: "Article question cancelled.", code: "cancelled", retryable: true, action: "retry",
  })
}

export function markCleared(sessions: ArticleChatSessions, articleId: string) {
  return updateSession(sessions, articleId, session => session.status === "ready" && !session.pending
    ? { ...session, messages: [], error: null, lastFailed: null } : session)
}

export type AnswerInline =
  | { type: "text"; text: string }
  | { type: "code"; text: string }
  | { type: "bold"; children: AnswerInline[] }
  | { type: "link"; label: string; url: string }
  | { type: "citation"; citation: ArticleChatCitation }

export type AnswerBlock =
  | { type: "paragraph"; children: AnswerInline[] }
  | { type: "heading"; level: 1 | 2 | 3 | 4; children: AnswerInline[] }
  | { type: "list"; ordered: boolean; start: number; items: AnswerInline[][] }

function isWebLink(value: string) {
  try {
    const { protocol } = new URL(value)
    return protocol === "https:" || protocol === "http:"
  } catch { return false }
}

function parseInline(text: string, citations: ReadonlyMap<number, ArticleChatCitation>, allowBold = true): AnswerInline[] {
  const nodes: AnswerInline[] = []
  const pattern = /\x60([^\x60\n]+)\x60|\*\*([^*\n]+)\*\*|\[([^\[\]\n]+)\]\(((?:[^()\n]|\([^()\n]*\))*)\)|\[([1-9]\d*)\](?!\()/g
  let offset = 0
  for (const match of text.matchAll(pattern)) {
    const index = match.index!
    if (index > offset) nodes.push({ type: "text", text: text.slice(offset, index) })
    const [literal, code, bold, label, url, source] = match
    const citation = citations.get(Number(source))
    if (code !== undefined) nodes.push({ type: "code", text: code })
    else if (allowBold && bold !== undefined) nodes.push({ type: "bold", children: parseInline(bold, citations, false) })
    else if (url !== undefined && isWebLink(url)) nodes.push({ type: "link", label, url })
    else if (citation) nodes.push({ type: "citation", citation })
    else nodes.push({ type: "text", text: literal })
    offset = index + literal.length
  }
  if (offset < text.length) nodes.push({ type: "text", text: text.slice(offset) })
  return nodes
}

/** Text in this tree is always rendered as React text, including HTML-looking input. */
export function parseChatAnswer(content: string, citations: readonly ArticleChatCitation[]): AnswerBlock[] {
  const known = new Map(citations.map(citation => [citation.id, citation]))
  const blocks: AnswerBlock[] = []
  let paragraph: string[] = []
  let list: Extract<AnswerBlock, { type: "list" }> | undefined
  function flushParagraph() {
    if (!paragraph.length) return
    blocks.push({ type: "paragraph", children: parseInline(paragraph.join(" "), known) })
    paragraph = []
  }
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    const heading = /^(#{1,4})\s+(.+)$/.exec(line)
    if (heading) {
      flushParagraph()
      list = undefined
      blocks.push({ type: "heading", level: heading[1].length as 1 | 2 | 3 | 4, children: parseInline(heading[2], known) })
      continue
    }
    const marker = /^(?:[-*+]|(\d{1,9})[.)])\s+(.+)$/.exec(line)
    if (marker) {
      flushParagraph()
      const ordered = marker[1] !== undefined
      if (!list || list.ordered !== ordered) {
        list = { type: "list", ordered, start: ordered ? Number(marker[1]) : 1, items: [] }
        blocks.push(list)
      }
      list.items.push(parseInline(marker[2], known))
    } else {
      list = undefined
      if (line) paragraph.push(line)
      else flushParagraph()
    }
  }
  flushParagraph()
  return blocks
}

export function buildConceptPrompt(concept: { term: string }, lang: string) {
  return lang === "zh-CN"
    ? "请结合文章解释「" + concept.term + "」。"
    : "Explain “" + concept.term + "” in the context of this article."
}

export function buildSelectionExplainPrompt(lang: string) {
  return lang === "zh-CN" ? "请结合上下文，简要解释选中的这段话。"
    : "Briefly explain the selected passage in the context of this article."
}
