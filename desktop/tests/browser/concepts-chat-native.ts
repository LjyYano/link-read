// The native boundary is the sole test double; React, iframe messages and rendering are real.
import type { Article, ArticleChatAnswer, ArticleChatCitation, ArticleChatContext, ArticleChatMessage, ArticleChatMode } from '../../src/api'

type ArchivedFixture = {
  article: Article
  suggestedQuestions: string[]
  citations: ArticleChatCitation[]
  citationIndex: number
}
type Payload = {
  id: string; requestId: string; question: string; context?: ArticleChatContext
  provider: 'codex' | 'api'; answerMode: ArticleChatMode; useCliTools: boolean
}
type NativeArguments = Record<string, unknown> & Payload
type Mode = 'answer' | 'hold' | 'fail'
type Pending = {
  finish: () => ArticleChatAnswer
  resolve: (answer: ArticleChatAnswer) => void
  reject: (failure: object) => void
}

const host = window as Window & {
  __conceptsChatConfig?: { archives: Record<string, ArchivedFixture>; theme: 'light' | 'dark' | 'sepia'; platform?: 'windows' }
  conceptsChatFixture?: typeof fixture
}
if (!host.__conceptsChatConfig) throw new Error('Missing offline article fixtures')
const { archives, theme, platform } = host.__conceptsChatConfig
const pending = new Map<string, Pending>()
const nextMode = new Map<string, Mode>()
type SavedPosition = { activeTab: string; updatedAt: number }
const positions = new Map<string, SavedPosition>()
const calls: { command: string; args: Record<string, unknown> }[] = []
const unknown: string[] = []
const historyKey = (id: string) => `concepts-chat-history:${id}`
const history = (id: string): ArticleChatMessage[] => JSON.parse(sessionStorage.getItem(historyKey(id)) ?? '[]')
const fixture = {
  calls, unknown,
  setNextMode(id: string, mode: Mode) { nextMode.set(id, mode) },
  useApiProvider() { sessionStorage.setItem('concepts-chat-provider', 'api') },
  pendingIds: () => [...pending.keys()],
  history,
  release(requestId: string) {
    const request = pending.get(requestId)
    if (!request) throw new Error(`No held question for ${requestId}`)
    pending.delete(requestId)
    request.resolve(request.finish())
  },
}
host.conceptsChatFixture = fixture

function archive(id: string) {
  const item = archives[id]
  if (!item) throw new Error(`Unknown archived article: ${id}`)
  return item
}

function answer({ id, question, requestId, context, provider, answerMode, useCliTools }: Payload): ArticleChatAnswer {
  const item = archive(id)
  const messages = history(id)
  const index = (context?.kind === 'selection' ? context.startSegmentIndex : null) ?? item.citationIndex
  const citation = item.citations[index]
  if (!citation) throw new Error(`Missing verified citation in ${id} at cue ${index}`)
  const ordinal = messages.length / 2 + 1
  const fields = {
    createdAt: 1796200000000 + ordinal,
    context: null, citations: [], followUps: [], provider: null, model: null, contextMode: null,
  }
  const userMessage: ArticleChatMessage = { ...fields, id: `${requestId}-user`, role: 'user', content: question,
    context: context ?? null }
  const webBackground = answerMode === 'web'
    ? '\n\nSee [River restoration guide](https://example.org/river-guide) and [unsafe reference](javascript:alert(1)).'
    : ''
  const assistantMessage: ArticleChatMessage = { ...fields, id: `${requestId}-assistant`, role: 'assistant',
    content: `## ${item.article.title} · Answer ${ordinal}\n\nThe transcript gives the following **evidence** [1].${webBackground}`,
    provider, model: 'offline-fixture', contextMode: 'full', answerMode, usedCliTools: useCliTools, citations: [citation],
    followUps: ordinal === 1 ? ['Which later passage supports this point?'] : [] }
  messages.push(userMessage, assistantMessage)
  sessionStorage.setItem(historyKey(id), JSON.stringify(messages))
  return { articleId: id, messages, suggestedQuestions: item.suggestedQuestions, userMessage, assistantMessage }
}

export class Channel<T> {
  constructor(public onmessage: (message: T) => void) {}
}
export const isTauri = () => true
export const getCurrentWebview = () => ({ listen: async () => () => {}, onDragDropEvent: async () => () => {} })
export const getCurrentWindow = () => ({ onCloseRequested: async () => () => {} })

export async function invoke(command: string, args = {} as NativeArguments) {
  calls.push({ command, args })
  switch (command) {
    case 'runtime_platform': return platform
    case 'load_preferences': return {
      version: 1, language: { interfaceLanguage: 'en', pageLanguage: 'original' },
      preferences: { provider: sessionStorage.getItem('concepts-chat-provider') ?? 'codex', paths: { codex: '/offline/codex' },
        api: { baseUrl: 'http://localhost:11434/v1', model: 'offline-fixture' } },
      theme: theme === 'dark' ? 'dark' : 'light',
      reading: { theme, defaultTab: 'transcript' }, updates: { autoCheck: false, autoDownload: false },
    }
    case 'get_app_update_info': return { currentVersion: '0.1.0', configured: false, readyUpdate: null }
    case 'load_task_journal': return { version: 1, tasks: [] }
    case 'list_articles': return { articles: Object.values(archives).map(item => item.article), unavailable: 0 }
    case 'check_tool': return { executable: '/offline/codex', keyAvailable: true }
    case 'prepare_article': return { revision: 'concepts-chat', readingKey: archive(args.id).article.readingKey }
    case 'load_reading_position': return positions.get(String(args.key)) ?? null
    case 'save_reading_position': positions.set(String(args.key), args.position as SavedPosition); return null
    case 'list_reading_positions': return [...positions].map(([readingKey, { activeTab, updatedAt }]) => ({ readingKey, activeTab, updatedAt }))
    case 'set_ui_language':
    case 'save_preferences':
    case 'save_task_journal':
    case 'open_external':
    case 'sync_menu_context': return null
    case 'load_article_chat': {
      const item = archive(args.id)
      return { articleId: args.id, hasAnalysis: item.article.hasAnalysis,
        suggestedQuestions: item.suggestedQuestions, messages: history(args.id) }
    }
    case 'clear_article_chat': sessionStorage.removeItem(historyKey(args.id)); return null
    case 'ask_article_chat': {
      if (!['web', 'article'].includes(args.answerMode) || typeof args.useCliTools !== 'boolean') {
        throw new Error('Expected an explicit answer mode and CLI tools setting')
      }
      if (args.context?.kind === 'concept' && Object.keys(args.context).sort().join(',') !== 'kind,label,text') {
        throw new Error('A new keyword question should only attach its label and saved explanation')
      }
      const mode = nextMode.get(args.id)
      nextMode.delete(args.id)
      const finish = () => answer(args)
      if (mode === 'hold') {
        return new Promise<ArticleChatAnswer>((resolve, reject) => pending.set(args.requestId, { finish, resolve, reject }))
      }
      if (mode === 'fail') {
        throw { code: 'model_fixture_failure', message: 'The offline provider failed once.', action: 'retry', retryable: true }
      }
      return finish()
    }
    case 'cancel_article_chat': {
      const request = pending.get(args.requestId)
      if (!request) throw new Error(`No held request to cancel: ${args.requestId}`)
      pending.delete(args.requestId)
      request.reject({ code: 'cancelled', message: 'Article question was cancelled.', action: 'retry', retryable: true })
      return null
    }
    default:
      unknown.push(command)
      throw new Error(`Unexpected native command: ${command}`)
  }
}
