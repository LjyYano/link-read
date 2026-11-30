import { locale } from "./language.ts"
import registry from "../../src/linkread_desktop/ai/tools.json" with { type: "json" }

export type ReasoningEffort = "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra"
export const EFFORT_VOCABULARY: readonly ReasoningEffort[] = [
  "minimal", "low", "medium", "high", "xhigh", "max", "ultra",
]

export const providers = ["codex", "claude", "api", "copilot", "antigravity"] as const
export type Provider = (typeof providers)[number]
export type CliProvider = Exclude<Provider, "api">

export type AiTool = {
  id: Provider
  kind: "cli" | "api"
  name: string
  nameEn?: string
  executables?: string[]
  searchDirs?: string[]
  efforts?: ReasoningEffort[]
}

const ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const TOOL_KEYS = new Set(["id", "kind", "name", "nameEn", "executables", "searchDirs", "efforts"])
const CLI_ONLY_KEYS = ["executables", "searchDirs", "efforts"]
const MAX_NAME_CHARS = 64
const MAX_EXECUTABLE_BYTES = 255
const utf8Bytes = (value: string) => new TextEncoder().encode(value).byteLength

type RegistryTool = Record<string, unknown>

function isRecord(value: unknown): value is RegistryTool {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function checkedLabel(id: string, key: string, value: unknown): string {
  if (typeof value !== "string" || !value) throw new Error(`rule 5: tool '${id}' ${key} must be a non-empty string`)
  if (value.length > MAX_NAME_CHARS) throw new Error(`rule 5: tool '${id}' ${key} must be at most ${MAX_NAME_CHARS} characters`)
  return value
}

function checkedStringList(id: string, key: string, value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error(`rule 6: tool '${id}' ${key} must be an array`)
  for (const item of value) {
    if (typeof item !== "string" || !item) throw new Error(`rule 6: tool '${id}' ${key} entries must be non-empty strings`)
  }
  return value
}

function checkedEfforts(id: string, efforts: string[]): ReasoningEffort[] {
  for (const effort of efforts) {
    if (!(EFFORT_VOCABULARY as readonly string[]).includes(effort)) {
      throw new Error(`rule 6: tool '${id}' effort '${effort}' is outside the vocabulary`)
    }
  }
  return efforts as ReasoningEffort[]
}

function checkedCliFields(id: string, tool: RegistryTool): {
  executables: string[]
  searchDirs?: string[]
  efforts?: ReasoningEffort[]
} {
  const raw = tool.executables
  if (raw === undefined || raw === null) throw new Error(`rule 6: cli tool '${id}' needs a non-empty executables array`)
  const executables = checkedStringList(id, "executables", raw)
  if (!executables.length) throw new Error(`rule 6: cli tool '${id}' needs a non-empty executables array`)
  for (const item of executables) {
    if (item.includes("/")) throw new Error(`rule 6: tool '${id}' executable must not contain '/': '${item}'`)
    if (item.startsWith("-")) throw new Error(`rule 6: tool '${id}' executable must not start with '-': '${item}'`)
    if (utf8Bytes(item) > MAX_EXECUTABLE_BYTES) throw new Error(`rule 6: tool '${id}' executable exceeds ${MAX_EXECUTABLE_BYTES} bytes: '${item}'`)
  }
  const searchDirs = "searchDirs" in tool ? checkedStringList(id, "searchDirs", tool.searchDirs) : undefined
  for (const dir of searchDirs ?? []) {
    if (dir.startsWith("/") || dir.endsWith("/")) throw new Error(`rule 6: tool '${id}' search dir must not start or end with '/': '${dir}'`)
    if (dir.split("/").some(segment => segment === "." || segment === "..")) {
      throw new Error(`rule 6: tool '${id}' search dir must not contain '.' or '..' segments: '${dir}'`)
    }
  }
  const efforts = "efforts" in tool ? checkedEfforts(id, checkedStringList(id, "efforts", tool.efforts)) : undefined
  return { executables, searchDirs, efforts }
}

/** Validate a registry manifest against the eight shared rules; throws on any violation. */
export function parseAiToolRegistry(text: string): AiTool[] {
  const data: unknown = JSON.parse(text)
  if (!isRecord(data)) throw new Error("rule 1: registry top level must be an object")
  if (data.version !== 1) throw new Error("rule 1: registry version must be 1")
  if (!Array.isArray(data.tools) || !data.tools.length) throw new Error("rule 1: registry tools must be a non-empty array")

  const tools: AiTool[] = []
  const seenIds = new Set<string>()
  let apiCount = 0
  let apiId = ""
  for (const entry of data.tools) {
    if (!isRecord(entry)) throw new Error("rule 2: each tool must be an object")
    for (const key of Object.keys(entry)) {
      if (!TOOL_KEYS.has(key)) throw new Error(`rule 2: tool has unknown key: '${key}'`)
    }
    const id = entry.id
    if (typeof id !== "string" || !ID_PATTERN.test(id)) {
      throw new Error(`rule 3: tool id must match ${ID_PATTERN.source}: ${JSON.stringify(id)}`)
    }
    if (seenIds.has(id)) throw new Error(`rule 3: duplicate tool id '${id}'`)
    seenIds.add(id)
    const kind = entry.kind
    if (kind !== "cli" && kind !== "api") {
      throw new Error(`rule 4: tool '${id}' kind must be 'cli' or 'api', got ${JSON.stringify(kind)}`)
    }
    const name = checkedLabel(id, "name", entry.name)
    const nameEn = "nameEn" in entry ? checkedLabel(id, "nameEn", entry.nameEn) : undefined
    const tool: AiTool = { id: id as Provider, kind, name }
    if (nameEn !== undefined) tool.nameEn = nameEn
    if (kind === "cli") {
      const fields = checkedCliFields(id, entry)
      tool.executables = fields.executables
      if (fields.searchDirs !== undefined) tool.searchDirs = fields.searchDirs
      if (fields.efforts !== undefined) tool.efforts = fields.efforts
    } else {
      const present = CLI_ONLY_KEYS.filter(key => key in entry)
      if (present.length) throw new Error(`rule 7: api tool '${id}' must not define ${present.join(", ")}`)
    }
    if (kind === "api") { apiCount += 1; apiId = id }
    tools.push(tool)
  }
  if (apiCount !== 1 || apiId !== "api") {
    throw new Error("rule 8: exactly one api tool is required and its id must be 'api'")
  }
  for (const requiredId of ["codex", "claude"] as const) {
    const tool = tools.find(item => item.id === requiredId)
    if (!tool || tool.kind !== "cli") throw new Error(`rule 8: a cli tool with id '${requiredId}' is required`)
  }
  return tools
}

export const aiTools: readonly AiTool[] = parseAiToolRegistry(JSON.stringify(registry))
export const cliTools: readonly AiTool[] = aiTools.filter(tool => tool.kind === "cli")

export function isProvider(value: unknown): value is Provider {
  return typeof value === "string" && (providers as readonly string[]).includes(value)
}

export function toolOf(provider: Provider): AiTool {
  const tool = aiTools.find(tool => tool.id === provider)
  if (!tool) throw new Error(`unknown AI tool: ${provider}`)
  return tool
}

const toolName = (tool: AiTool) => (locale() === "en" && tool.nameEn ? tool.nameEn : tool.name)

export const providerNames: Readonly<Record<Provider, string>> = Object.defineProperties(
  {} as Record<Provider, string>,
  Object.fromEntries(aiTools.map(tool => [tool.id, { enumerable: true, get: () => toolName(tool) }])),
)

export const toolNotes: Readonly<Partial<Record<CliProvider, string>>> = {
  antigravity: "Antigravity keeps each conversation in its history. LinkRead leaves that history intact.",
}

