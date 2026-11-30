import { useSyncExternalStore } from "react"
import { listCliModels } from "./api"
import { isValidCliModel, providerReasoningEfforts, type CliModelCatalog, type CliModelOption } from "./cliModels"

type LiveCliProvider = "copilot" | "antigravity"

type CatalogEntry = {
  executable: string
  state: "loading" | "ready" | "unavailable"
  completedAt?: number
  catalog?: CliModelCatalog
}

const FRESH_FOR_MS = 5 * 60 * 1000
const RETRY_AFTER_MS = 10 * 1000
const MAX_STORED_CATALOG_CHARS = 1024 * 1024
const catalogs = new Map<LiveCliProvider, CatalogEntry>()
const listeners = new Set<() => void>()

function catalogStorageKey(provider: LiveCliProvider) {
  return `linkread-cli-model-catalog-v1-${provider}`
}

function modelMetadata(provider: LiveCliProvider, rows: unknown): CliModelOption[] {
  if (!Array.isArray(rows)) return []
  const allowedEfforts = providerReasoningEfforts(provider)
  const ids = new Set<string>()
  const models: CliModelOption[] = []
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue
    const { id, label, efforts, defaultEffort } = row as Record<string, unknown>
    if (typeof id !== "string" || !isValidCliModel(id) || !/^[\w.:/+\-]+$/.test(id) || ids.has(id)) continue
    ids.add(id)
    const validEfforts = allowedEfforts.filter(effort => Array.isArray(efforts) && efforts.includes(effort))
    const defaultValue = validEfforts.find(effort => effort === defaultEffort)
    const name = typeof label === "string" && label.trim() && label.length <= 240
      && !/[\u0000-\u001f\u007f-\u009f]/.test(label) ? label : id
    models.push({ id, label: name, efforts: validEfforts, defaultEffort: defaultValue })
  }
  return models
}

function loadCatalog(provider: LiveCliProvider): CatalogEntry | undefined {
  try {
    const stored = localStorage.getItem(catalogStorageKey(provider))
    if (!stored || stored.length > MAX_STORED_CATALOG_CHARS) return
    const { executable, savedAt, models } = JSON.parse(stored) as Record<string, unknown>
    if (typeof executable !== "string" || executable.length > 4096
        || typeof savedAt !== "number" || !Number.isSafeInteger(savedAt) || savedAt <= 0) return
    const metadata = modelMetadata(provider, models)
    if (!metadata.length) return
    const age = Date.now() - savedAt
    return {
      executable,
      state: "ready",
      completedAt: performance.now() - (age >= 0 ? age : FRESH_FOR_MS),
      catalog: { source: "cli", models: metadata, supportedEfforts: [...providerReasoningEfforts(provider)] },
    }
  } catch {}
}

function saveCatalog(provider: LiveCliProvider, executable: string, catalog: CliModelCatalog) {
  try {
    const models = modelMetadata(provider, catalog.models)
    if (!models.length) return
    const stored = JSON.stringify({ executable, savedAt: Date.now(), models })
    if (stored.length <= MAX_STORED_CATALOG_CHARS) localStorage.setItem(catalogStorageKey(provider), stored)
  } catch {}
}

for (const provider of ["copilot", "antigravity"] as const) {
  const stored = loadCatalog(provider)
  if (stored) catalogs.set(provider, stored)
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function entryFor(provider: LiveCliProvider | undefined, executable: string) {
  const entry = provider && catalogs.get(provider)
  return entry?.executable === executable.trim() ? entry : undefined
}

export function useLiveCliCatalog(provider: LiveCliProvider | undefined, executable: string) {
  return useSyncExternalStore(subscribe, () => entryFor(provider, executable), () => undefined)
}

function publish(provider: LiveCliProvider, entry: CatalogEntry) {
  catalogs.set(provider, entry)
  listeners.forEach(listener => listener())
}

export function refreshLiveCliCatalog(provider: LiveCliProvider, path: string, force = false) {
  const executable = path.trim()
  const previous = entryFor(provider, executable)
  if (previous?.state === "loading") return
  const reuseFor = previous?.state === "unavailable" ? RETRY_AFTER_MS : FRESH_FOR_MS
  if (!force && previous?.completedAt !== undefined && performance.now() - previous.completedAt < reuseFor) return

  const pending: CatalogEntry = { executable, state: "loading", catalog: previous?.catalog }
  publish(provider, pending)
  function finish(catalog?: CliModelCatalog) {
    // A path change can start a new request while the old CLI is still running.
    if (catalogs.get(provider) !== pending) return
    const available = catalog?.source === "cli" && catalog.models.length > 0
    if (available) saveCatalog(provider, executable, catalog)
    publish(provider, {
      executable,
      state: available ? "ready" : "unavailable",
      completedAt: performance.now(),
      catalog: available ? catalog : pending.catalog,
    })
  }
  void listCliModels(provider, executable).then(finish, () => finish())
}
