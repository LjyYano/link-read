import assert from "node:assert/strict"
import test from "node:test"
import {
  appendAskDelta, articleChatSession, attachContext, beginAsk, beginLoad, buildConceptPrompt,
  buildSelectionExplainPrompt, cancelAsk, clampChatPanelWidth, cleanStreamingAnswer, clearContext,
  failAsk, failLoad, finishAsk, finishLoad, loadArticleChatMode, loadArticleChatOverride, loadArticleChatUseCliTools,
  markCleared, parseChatAnswer, saveArticleChatMode, saveArticleChatOverride, saveArticleChatUseCliTools, setDraft,
} from "../src/articleChatState.ts"

const selection = { kind: "selection", label: "Selected passage", text: "The original wording",
  startSegmentIndex: 1, endSegmentIndex: 2, timeLabel: "00:08" }
const question = "How does this work?"
const pending = (requestId, context = selection) => ({ requestId, question, context, startedAt: 42, answerMode: "web", usedCliTools: false })
const data = (articleId, messages = []) => ({ articleId, messages, suggestedQuestions: ["What is the main idea?"], hasAnalysis: true })
const message = (id, role, content) => ({ id, role, content, citations: [], followUps: [] })
const answer = articleId => {
  const userMessage = message(`${articleId}-question`, "user", question)
  const assistantMessage = message(`${articleId}-answer`, "assistant", `Answer for ${articleId}`)
  return { ...data(articleId, [userMessage, assistantMessage]), userMessage, assistantMessage }
}

test("incremental answer text belongs to the active request and article", () => {
  let state = beginAsk({}, "a", pending("request-a"))
  state = beginAsk(state, "b", pending("request-b"))
  assert.equal(articleChatSession(state, "a").pending.streamingText, "")
  assert.equal(appendAskDelta(state, "b", "request-a", "Misrouted"), state)
  assert.equal(appendAskDelta(state, "unopened", "request-a", "Misrouted"), state)
  state = appendAskDelta(state, "a", "request-a", "Live")
  state = appendAskDelta(state, "a", "request-a", " text")
  assert.equal(articleChatSession(state, "a").pending.streamingText, "Live text")
  assert.equal(articleChatSession(state, "b").pending.streamingText, "")
  state = cancelAsk(state, "a", "request-a")
  assert.equal(appendAskDelta(state, "a", "request-a", "Cancelled"), state)
  state = beginAsk(state, "a", pending("retry-a"))
  assert.equal(appendAskDelta(state, "a", "request-a", "Stale"), state)
  state = finishAsk(state, "a", "retry-a", answer("a"))
  assert.equal(appendAskDelta(state, "a", "retry-a", "Already finished"), state)
})

test("streaming Markdown hides unfinished protocol markers until the answer is grounded", () => {
  for (const tail of ["[[", "[[cu", "[[cue:", "[[cue:12", "[[cue:12]", "<", "<follow_up", "<follow_ups>", "<follow_ups>\n- Question?"]) {
    assert.equal(cleanStreamingAnswer(`**Answer** ${tail}`), "**Answer**")
  }
  assert.equal(cleanStreamingAnswer("First [[cue:1]].\nSecond [[cue:2-3]]!\n<follow_ups>\nQuestion?\n</follow_ups>"),
    "First.\nSecond!")
  assert.equal(cleanStreamingAnswer("Markdown [link](https://example.org) and [1]."), "Markdown [link](https://example.org) and [1].")
})

test("dedicated Q&A model round trips without using the generation settings key", () => {
  const values = new Map()
  const storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) }
  const key = "linkread.articleChat.override"
  assert.equal(loadArticleChatOverride(storage), null)
  saveArticleChatOverride({ provider: "claude", model: " glm-5.3-flash[1m] " }, storage)
  assert.deepEqual(loadArticleChatOverride(storage), { provider: "claude", model: "glm-5.3-flash[1m]" })
  assert.deepEqual([...values.keys()], [key])
  saveArticleChatOverride({ provider: "codex", model: "" }, storage)
  assert.deepEqual(loadArticleChatOverride(storage), { provider: "codex", model: "" })
  for (const unsafe of [{ provider: "unknown", model: "text" }, { provider: "claude", model: "bad\n" },
    { provider: "codex", model: "--flag" }, { provider: "api", model: "" }]) {
    storage.setItem(key, JSON.stringify(unsafe))
    assert.equal(loadArticleChatOverride(storage), null)
    saveArticleChatOverride(unsafe, storage)
    assert.equal(storage.getItem(key), "null")
  }
  storage.setItem(key, "{broken")
  assert.equal(loadArticleChatOverride(storage), null)
  saveArticleChatOverride(null, storage)
  assert.equal(loadArticleChatOverride(storage), null)
})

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

test("headings keep their level and allow formatting beside safe links and verified citations", () => {
  const citation = { id: 1, startSegmentIndex: 0, endSegmentIndex: 0, timeLabel: "00:00", quote: "Verbatim source" }
  const content = "First paragraph\n# **Overview**\r\n## Evidence\n- Paragraph [1]\n### Links\n#### Next steps\n"
    + "**[Guide](https://example.org/topic_(river))** and [Local guide](http://example.org) with `[1]` and [1].\n\n##### Plain heading\n#No space"
  const text = text => ({ type: "text", text })
  assert.deepEqual(parseChatAnswer(content, [citation]), [
    { type: "paragraph", children: [text("First paragraph")] },
    { type: "heading", level: 1, children: [{ type: "bold", children: [text("Overview")] }] },
    { type: "heading", level: 2, children: [text("Evidence")] },
    { type: "list", ordered: false, start: 1, items: [[text("Paragraph "), { type: "citation", citation }]] },
    { type: "heading", level: 3, children: [text("Links")] },
    { type: "heading", level: 4, children: [text("Next steps")] },
    { type: "paragraph", children: [
      { type: "bold", children: [{ type: "link", label: "Guide", url: "https://example.org/topic_(river)" }] },
      text(" and "), { type: "link", label: "Local guide", url: "http://example.org" }, text(" with "),
      { type: "code", text: "[1]" }, text(" and "), { type: "citation", citation }, text("."),
    ] },
    { type: "paragraph", children: [text("##### Plain heading #No space")] },
  ])
})

test("only valid absolute HTTP and HTTPS Markdown links become clickable", () => {
  for (const url of ["javascript:alert(1)", "data:text/html,hello", "file:///tmp/article.html",
    "linkread-reader://localhost/article", "//example.org/article", "https://#fragment", "relative/path"]) {
    const literal = `[Open](${url})`
    assert.deepEqual(parseChatAnswer(literal, []), [{ type: "paragraph", children: [{ type: "text", text: literal }] }])
  }
})

test("Q&A preferences store explicit options and fall back safely when storage is unavailable", () => {
  const values = new Map()
  const storage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) }
  assert.equal(loadArticleChatMode(storage), "web")
  assert.equal(loadArticleChatUseCliTools(storage), false)

  saveArticleChatMode("article", storage)
  saveArticleChatUseCliTools(true, storage)
  assert.equal(values.get("linkread.articleChat.mode"), "article")
  assert.equal(values.get("linkread.articleChat.useCliTools"), "true")
  assert.equal(loadArticleChatMode(storage), "article")
  assert.equal(loadArticleChatUseCliTools(storage), true)

  saveArticleChatMode("web", storage)
  saveArticleChatUseCliTools(false, storage)
  assert.equal(values.get("linkread.articleChat.mode"), "web")
  assert.equal(values.get("linkread.articleChat.useCliTools"), "false")
  values.set("linkread.articleChat.mode", "unknown")
  values.set("linkread.articleChat.useCliTools", "TRUE")
  assert.equal(loadArticleChatMode(storage), "web")
  assert.equal(loadArticleChatUseCliTools(storage), false)

  const unavailable = () => { throw new Error("Storage unavailable") }
  const denied = { getItem: unavailable, setItem: unavailable }
  assert.equal(loadArticleChatMode(denied), "web")
  assert.equal(loadArticleChatUseCliTools(denied), false)
  assert.doesNotThrow(() => saveArticleChatMode("article", denied))
  assert.doesNotThrow(() => saveArticleChatUseCliTools(true, denied))
})

test("keyword and selection prompts follow the UI language", () => {
  assert.equal(buildConceptPrompt({ term: "Remixing" }, "en"),
    "Explain “Remixing” in the context of this article.")
  assert.equal(buildConceptPrompt({ term: "重混" }, "zh-CN"), "请结合文章解释「重混」。")
  assert.equal(buildSelectionExplainPrompt("en"), "Briefly explain the selected passage in the context of this article.")
  assert.equal(buildSelectionExplainPrompt("zh-CN"), "请结合上下文，简要解释选中的这段话。")
})

test("docked pane sizes stay within the configured range and available room", () => {
  assert.equal(clampChatPanelWidth(309), 320)
  assert.equal(clampChatPanelWidth(900), 480)
  assert.equal(clampChatPanelWidth(368), 368)
  assert.equal(clampChatPanelWidth(440, 376), 376)
})
