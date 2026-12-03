// Native transport test double. The App is real; only IPC is answered here.
// No command reaches a model, ASR, a system dialog or the network.
import type { Article, Provider } from "../../src/api"
import type { TaskJournal } from "../../src/taskJournal"
import type { ReaderThemePreference } from "../../src/readingPreferences"

type FixtureState = {
  foundTools: string[]
  token: string | null
  theme: "system" | "light" | "dark"
  language: "zh-CN" | "en"
  asrEnabled: boolean
  modelCatalogDelayMs?: number
  failCopilotModelList?: boolean
  antigravityModelListAvailable?: boolean
  claudeUsesGlm?: boolean
  readerTheme?: ReaderThemePreference
  provider?: Provider
  journal?: TaskJournal
  articles?: Article[]
  calls: Array<{ command: string; args: unknown }>
  unknown: string[]
}
let current: FixtureState | undefined
function state(): FixtureState {
  const w = window as unknown as { __settingsFixture?: Partial<FixtureState> }
  if (!current) {
    current = {
      foundTools: ["codex", "claude", "antigravity"], token: "fixture-token", theme: "system", language: "zh-CN", asrEnabled: false,
      ...(w.__settingsFixture ?? {}), calls: [], unknown: [],
    }
    w.__settingsFixture = current
  }
  return current
}

export const isTauri = () => true
export class Channel<T> {
  onmessage: (message: T) => void
  constructor(callback: (message: T) => void) { this.onmessage = callback }
}
export const getCurrentWebview = () => ({ onDragDropEvent: async () => () => {}, listen: async () => () => {} })
export const getCurrentWindow = () => ({ onCloseRequested: async () => () => {}, destroy: async () => {} })

const storage = {
  mode: "default",
  activePath: "/Users/fixture/Library/Application Support/com.yano.linkread/library",
  defaultPath: "/Users/fixture/Library/Application Support/com.yano.linkread/library",
  icloudPath: "/Users/fixture/Library/Mobile Documents/com~apple~CloudDocs/LinkRead",
  icloudAvailable: true,
  customPath: null,
  isInIcloudDrive: false,
  envOverride: false,
  articleCount: 12,
}
const answeredWithNull = [
  "set_ui_language", "sync_menu_context", "save_preferences", "save_api_token", "delete_api_token", "save_asr_token",
  "delete_asr_token", "save_task_journal", "open_library_folder", "open_external",
  "locate_ffmpeg", "pick_executable", "pick_library_folder", "pick_cookies_file",
]

export async function invoke<T>(command: string, args: any = {}): Promise<T> {
  const s = state()
  s.calls.push({ command, args })
  let result: any
  switch (command) {
    case "runtime_platform": result = null; break;
    case "load_task_journal": result = s.journal ?? null; break;
    case "list_cli_models":
      result = null
      if (args.provider === "claude" && s.claudeUsesGlm) {
        if (s.modelCatalogDelayMs) await new Promise(resolve => setTimeout(resolve, s.modelCatalogDelayMs))
        result = {
          source: "cache", defaultModel: "glm-5.4[1m]", supportedEfforts: [],
          models: [
            { id: "glm-5.4[1m]", label: "glm-5.4", efforts: [] },
            { id: "glm-5.3-flash[1m]", label: "glm-5.3-flash", efforts: [] },
          ],
        }
      } else if (args.provider === "copilot") {
        if (s.modelCatalogDelayMs) await new Promise(resolve => setTimeout(resolve, s.modelCatalogDelayMs))
        if (s.failCopilotModelList) break
        const model = args.executable === "/fixture/copilot" ? "copilot-custom" : "copilot-default-path"
        result = { source: "cli", models: [{ id: model, label: model, efforts: [] }], supportedEfforts: [] }
      } else if (args.provider === "antigravity" && s.antigravityModelListAvailable) {
        if (s.modelCatalogDelayMs) await new Promise(resolve => setTimeout(resolve, s.modelCatalogDelayMs))
        result = { source: "cli", models: [{ id: "agy-example", label: "agy-example", efforts: [] }], supportedEfforts: [] }
      }
      break
    case "load_preferences":
      result = {
        version: 1,
        preferences: {
          provider: s.provider ?? "codex", paths: { codex: "", claude: "" }, api: { baseUrl: "", model: "" },
          asr: { enabled: s.asrEnabled, reuseToken: false, baseUrl: "https://dashscope.aliyuncs.com/api/v1",
            model: "paraformer-v2", maxMinutes: 120, chunkMinutes: 5, ffmpegPath: "" },
        },
        language: { interfaceLanguage: s.language, pageLanguage: "original" },
        theme: s.theme,
        reading: s.readerTheme ? { theme: s.readerTheme } : undefined,
      }
      break
    case "load_api_token": result = s.token; break
    case "load_asr_token": result = null; break
    // Answered per tool, so the list can show a dot for some rows and not others.
    case "check_tool": {
      const provider = String(args.provider)
      result = s.foundTools.includes(provider) ? { executable: `/fixture/${provider}`, keyAvailable: true }
        : { executable: null, keyAvailable: false }
      break
    }
    case "get_storage_location": result = storage; break
    case "get_app_update_info": result = { currentVersion: "1.0.0", configured: true, readyUpdate: null }; break
    case "check_app_update": result = { status: "current", currentVersion: "1.0.0" }; break
    case "list_articles": result = { articles: s.articles ?? [], unavailable: 0 }; break
    case "prepare_article": result = { revision: "settings-split", readingKey: args.id }; break
    case "list_reading_positions": result = []; break
    case "list_system_fonts": result = ["PingFang SC", "Songti SC", "Helvetica Neue"]; break
    case "check_ffmpeg": result = { state: "ready", path: "/fixture/ffmpeg", version: "7.1", message: "" }; break
    case "test_api_connection": case "test_asr_connection": case "test_youtube_cookies":
      throw new Error("fixture: network tests are disabled")
    default:
      if (!answeredWithNull.includes(command)) s.unknown.push(command)
      result = null
  }
  return result as T
}
