import assert from "node:assert/strict"
import test from "node:test"
import {
  articleChatSession, attachContext, beginAsk, beginLoad, buildConceptPrompt,
  buildSelectionExplainPrompt, cancelAsk, clampChatPanelWidth, clearContext,
  failAsk, failLoad, finishAsk, finishLoad, markCleared, parseChatAnswer, setDraft,
} from "../src/articleChatState.ts"

const selection = { kind: "selection", label: "Selected passage", text: "The original wording",
  startSegmentIndex: 1, endSegmentIndex: 2, timeLabel: "00:08" }
const question = "How does this work?"
const pending = (requestId, context = selection) => ({ requestId, question, context, startedAt: 42 })
const data = (articleId, messages = []) => ({ articleId, messages, suggestedQuestions: ["What is the main idea?"], hasAnalysis: true })
const message = (id, role, content) => ({ id, role, content, citations: [], followUps: [] })
const answer = articleId => {
  const userMessage = message(`${articleId}-question`, "user", question)
  const assistantMessage = message(`${articleId}-answer`, "assistant", `Answer for ${articleId}`)
  return { ...data(articleId, [userMessage, assistantMessage]), userMessage, assistantMessage }
}

test("a late answer, drafts, loading, and pending requests stay in their own article", () => {
  let state = beginLoad({}, "a")
  state = finishLoad(state, "a", data("a"))
  state = beginAsk(state, "a", pending("req-a"))
  state = attachContext(state, "b", selection, "My draft for B")
  state = beginLoad(state, "b")
  state = finishLoad(state, "b", data("b", answer("b").messages))
  state = beginAsk(state, "b", pending("req-b"))
  const b = articleChatSession(state, "b")

  assert.equal(finishAsk(state, "b", "req-a", answer("a")), state)
  assert.equal(finishAsk(state, "a", "req-b", answer("a")), state)
  assert.equal(finishAsk(state, "a", "req-a", answer("b")), state)
  state = finishAsk(state, "a", "req-a", answer("a"))
  assert.deepEqual(articleChatSession(state, "a").messages, answer("a").messages)
  assert.equal(articleChatSession(state, "a").pending, null)
  assert.equal(articleChatSession(state, "b"), b)
  assert.equal(b.draft, "My draft for B")
  assert.equal(b.pending.requestId, "req-b")

  const cleared = markCleared(state, "a")
  assert.deepEqual(articleChatSession(cleared, "a").messages, [])
  assert.equal(articleChatSession(cleared, "b"), b)
  assert.equal(markCleared(cleared, "b"), cleared)
})

test("failed or cancelled turns retain their context for edit and retry and reject stale completions", () => {
  let state = beginLoad({}, "a")
  state = failLoad(state, "a", "Offline")
  assert.equal(articleChatSession(state, "a").loadError, "Offline")
  state = finishLoad(beginLoad(state, "a"), "a", data("a"))
  state = attachContext(setDraft(state, "a", ` ${question} `), "a", selection)
  state = beginAsk(state, "a", pending("first"))
  assert.equal(articleChatSession(state, "a").draft, "")
  assert.equal(articleChatSession(state, "a").attachedContext, null)

  const failure = { message: "Provider timed out", code: "model_timeout", retryable: true, action: "retry" }
  state = failAsk(state, "a", "first", failure)
  let session = articleChatSession(state, "a")
  assert.equal(session.error, failure)
  assert.deepEqual(session.lastFailed, { question, context: selection })
  state = attachContext(state, "a", session.lastFailed.context, session.lastFailed.question)
  assert.equal(articleChatSession(state, "a").draft, question)
  assert.equal(articleChatSession(clearContext(state, "a"), "a").attachedContext, null)

  state = beginAsk(state, "a", { ...session.lastFailed, requestId: "retry", startedAt: 43 })
  assert.equal(finishAsk(state, "a", "first", answer("a")), state)
  state = cancelAsk(state, "a", "retry")
  session = articleChatSession(state, "a")
  assert.equal(session.pending, null)
  assert.equal(session.error.code, "cancelled")
  assert.deepEqual(session.lastFailed, { question, context: selection })
  assert.equal(finishAsk(state, "a", "retry", answer("a")), state)

  state = beginAsk(state, "a", { ...session.lastFailed, requestId: "last", startedAt: 44 })
  state = finishAsk(state, "a", "last", answer("a"))
  assert.equal(articleChatSession(state, "a").lastFailed, null)
  assert.equal(articleChatSession(state, "a").error, null)
})

test("answer blocks support lists, bold, code and known citations without interpreting HTML", () => {
  const citation = { id: 1, startSegmentIndex: 0, endSegmentIndex: 0, timeLabel: "00:00", quote: "Verbatim source" }
  const content = "A **finding [1]** and `[1]` [99].\nWrapped text.\n\n- Bullet\n- `code`\n\n3. <img src=x onerror=alert(1)>\n4. [click](javascript:alert(1))"
  const text = value => ({ type: "text", text: value })
  assert.deepEqual(parseChatAnswer(content, [citation]), [
    { type: "paragraph", children: [text("A "), { type: "bold", children: [text("finding "), { type: "citation", citation }] },
      text(" and "), { type: "code", text: "[1]" }, text(" "), text("[99]"), text(". Wrapped text.")] },
    { type: "list", ordered: false, start: 1, items: [[text("Bullet")], [{ type: "code", text: "code" }]] },
    { type: "list", ordered: true, start: 3, items: [[text("<img src=x onerror=alert(1)>")], [text("[click](javascript:alert(1))")]] },
  ])
  assert.deepEqual(parseChatAnswer("[1]", []), [{ type: "paragraph", children: [text("[1]")] }])
  assert.deepEqual(parseChatAnswer(" \n\n", []), [])
})

test("concept and selection prompts follow the UI language", () => {
  assert.equal(buildConceptPrompt({ term: "Remixing" }, "en"),
    "Explain “Remixing” in the context of this article and point me to the relevant passages.")
  assert.equal(buildConceptPrompt({ term: "重混" }, "zh-CN"), "请结合文章解释「重混」，并指出原文中的相关段落。")
  assert.equal(buildSelectionExplainPrompt("en"), "Briefly explain the selected passage in the context of this article.")
  assert.equal(buildSelectionExplainPrompt("zh-CN"), "请结合上下文，简要解释选中的这段话。")
})

test("docked pane sizes stay within the configured range and available room", () => {
  assert.equal(clampChatPanelWidth(309), 320)
  assert.equal(clampChatPanelWidth(900), 480)
  assert.equal(clampChatPanelWidth(368), 368)
  assert.equal(clampChatPanelWidth(440, 376), 376)
})
