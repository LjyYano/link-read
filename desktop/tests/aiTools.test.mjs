import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { aiTools, cliTools, isProvider, parseAiToolRegistry, providerNames, providers, toolOf } from "../src/aiTools.ts"
import { setLocale } from "../src/language.ts"

const cases = JSON.parse(readFileSync(new URL("../../tests/fixtures/ai_tools_registry.json", import.meta.url), "utf8"))
const text = c => JSON.stringify({ version: c.version ?? 1, tools: c.tools })

test("the hand-written provider list matches the registry order", () => {
  assert.deepEqual(providers, aiTools.map(t => t.id))
  assert.deepEqual(providers, ["codex", "claude", "api", "copilot", "antigravity"])
  assert.deepEqual(cliTools.map(t => t.id), providers.filter(id => id !== "api"))
})

for (const c of cases.valid) test(`shared valid registry: ${c.name}`, () => {
  const tools = parseAiToolRegistry(text(c))
  assert.deepEqual(tools.map(t => t.id), c.ids)
  assert.deepEqual(tools.filter(t => t.kind === "cli").map(t => t.id), c.cliIds)
})

for (const c of cases.invalid) test(`shared invalid registry: ${c.name}`, () => {
  assert.throws(() => parseAiToolRegistry(text(c)))
})

test("provider names follow the interface language", () => {
  setLocale("zh-CN")
  assert.equal(providerNames.api, "自定义 API")
  assert.equal(providerNames.claude, "Claude Code")
  setLocale("en")
  assert.equal(providerNames.api, "Custom API")
  assert.equal(providerNames.codex, "Codex")
  setLocale("zh-CN")
})

test("isProvider and toolOf work on registry ids only", () => {
  assert.equal(isProvider("codex"), true)
  assert.equal(isProvider("Codex"), false)
  assert.equal(isProvider("nope"), false)
  assert.equal(toolOf("api").kind, "api")
})
