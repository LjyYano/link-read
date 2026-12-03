import { useCallback, useRef, useState } from "react"
import {
  askArticleChat, cancelArticleChat, clearArticleChat, loadArticleChat, normalizeGenerationFailure,
  type ArticleChatContext, type ArticleChatMode,
} from "./api"
import {
  appendAskDelta, articleChatSession, attachContext, beginAsk, beginLoad, cancelAsk, clearContext, failAsk, failLoad,
  finishAsk, finishLoad, markCleared, setDraft, type ArticleChatSessions,
} from "./articleChatState"
import { locale, tr } from "./language.ts"

export type ArticleChatConfiguration = Pick<Parameters<typeof askArticleChat>[0],
  "provider" | "executable" | "baseUrl" | "model" | "reasoningEffort"> & {
  providerLabel: string
  toolWarning?: string
  ready: boolean
}

export function articleChatToolLabel({ providerLabel, model, provider }: ArticleChatConfiguration) {
  return [providerLabel, model || (provider === "api" ? "" : tr("CLI default"))].filter(Boolean).join(" · ")
}

export function useArticleChat() {
  const [articleChats, setArticleChats] = useState<ArticleChatSessions>({})
  const current = useRef(articleChats)
  const loads = useRef(new Map<string, Promise<void>>())
  const languages = useRef(new Map<string, string>())
  const clears = useRef(new Map<string, symbol>())
  const stops = useRef(new Map<string, Promise<boolean>>())

  const commit = useCallback((next: ArticleChatSessions) => {
    if (current.current === next) return
    current.current = next
    setArticleChats(next)
  }, [])

  const load = useCallback((id: string, retry = false): Promise<void> => {
    const loading = loads.current.get(id)
    if (loading) return loading
    const session = articleChatSession(current.current, id)
    const language = locale()
    const refresh = !session.pending && languages.current.get(id) !== language
    if ((session.status === "ready" && !refresh) || (session.status === "error" && !retry) || clears.current.has(id))
      return Promise.resolve()

    commit(beginLoad(current.current, id, refresh))
    const request = loadArticleChat(id).then(data => {
      if (loads.current.get(id) !== request || locale() !== language) return
      if (data.articleId !== id) throw new Error(tr("Could not load this conversation."))
      languages.current.set(id, language)
      commit(finishLoad(current.current, id, data))
    }).catch(error => {
      if (loads.current.get(id) === request && locale() === language)
        commit(failLoad(current.current, id, error instanceof Error ? error.message : String(error)))
    }).finally(() => {
      if (loads.current.get(id) !== request) return
      loads.current.delete(id)
      if (locale() !== language) return load(id, true)
    })
    loads.current.set(id, request)
    return request
  }, [commit])

  async function ask(id: string, question: string, context: ArticleChatContext | null, configuration: ArticleChatConfiguration,
    answerMode: ArticleChatMode, useCliTools: boolean) {
    const { provider, executable, baseUrl, model, reasoningEffort, ready, toolWarning } = configuration
    if (!ready || toolWarning || !question.trim() || clears.current.has(id) || articleChatSession(current.current, id).pending) return

    const requestId = crypto.getRandomValues(new Uint32Array(4)).join("-")
    const toolLabel = articleChatToolLabel(configuration)
    const usedCliTools = answerMode === "web" && provider !== "api" && useCliTools
    commit(beginAsk(current.current, id, { requestId, question, context, toolLabel, answerMode, usedCliTools, startedAt: Date.now() }))
    try {
      await load(id, true)
      const session = articleChatSession(current.current, id)
      if (session.pending?.requestId !== requestId) return
      if (await stops.current.get(requestId)) {
        commit(cancelAsk(current.current, id, requestId))
        return
      }
      if (session.status === "error") throw session.loadError
      const answer = await askArticleChat({ provider, executable, baseUrl, model, reasoningEffort,
        id, requestId, question: session.pending.question, context: context ?? undefined, answerMode, useCliTools: usedCliTools },
      delta => commit(appendAskDelta(current.current, id, requestId, delta)))
      if (await stops.current.get(requestId)) commit(cancelAsk(current.current, id, requestId))
      else if (answer.articleId === id) commit(finishAsk(current.current, id, requestId, answer))
      else throw new Error(tr("Could not load this conversation."))
    } catch (error) {
      const failure = normalizeGenerationFailure(error)
      if (failure.code === "cancelled" || await stops.current.get(requestId)) commit(cancelAsk(current.current, id, requestId))
      else commit(failAsk(current.current, id, requestId, failure))
    } finally {
      stops.current.delete(requestId)
    }
  }

  async function stop(id: string, requestId: string) {
    if (articleChatSession(current.current, id).pending?.requestId !== requestId || stops.current.has(requestId)) return
    const request = cancelArticleChat(requestId)
    const stopping = request.then(() => true, () => false)
    stops.current.set(requestId, stopping)
    try {
      await request
      commit(cancelAsk(current.current, id, requestId))
    }
    catch (error) {
      if (stops.current.get(requestId) === stopping) stops.current.delete(requestId)
      throw error
    }
  }

  async function clear(id: string) {
    const session = articleChatSession(current.current, id)
    if (session.status !== "ready" || session.pending || !session.messages.length || clears.current.has(id)) return
    const marker = Symbol()
    clears.current.set(id, marker)
    try {
      await clearArticleChat(id)
      if (clears.current.get(id) === marker) commit(markCleared(current.current, id))
    } finally {
      if (clears.current.get(id) === marker) clears.current.delete(id)
    }
  }

  return {
    articleChats, load, ask, stop, clear,
    draft(id: string, text: string) { commit(setDraft(current.current, id, text)) },
    attach(id: string, context: ArticleChatContext | null, draft?: string) {
      let next = context ? attachContext(current.current, id, context, draft) : clearContext(current.current, id)
      if (!context && draft !== undefined) next = setDraft(next, id, draft)
      commit(next)
    },
    forget(id: string) {
      loads.current.delete(id)
      clears.current.delete(id)
      languages.current.delete(id)
      if (Object.prototype.hasOwnProperty.call(current.current, id)) {
        const next = { ...current.current }
        delete next[id]
        commit(next)
      }
    },
    reset() {
      loads.current.clear()
      clears.current.clear()
      languages.current.clear()
      commit({})
    },
  }
}
