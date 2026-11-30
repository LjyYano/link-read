import { useSyncExternalStore } from "react"
import { listCliModels } from "./api"
import type { CliModelCatalog } from "./cliModels"

type LiveCliProvider = "copilot" | "antigravity"

type CatalogEntry = {
  executable: string
  state: "loading" | "ready" | "unavailable"
  completedAt?: number
  catalog?: CliModelCatalog
}

const FRESH_FOR_MS = 5 * 60 * 1000
const RETRY_AFTER_MS = 10 * 1000
const catalogs = new Map<LiveCliProvider, CatalogEntry>()
const listeners = new Set<() => void>()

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
    publish(provider, {
      executable,
      state: available ? "ready" : "unavailable",
      completedAt: performance.now(),
      catalog: available ? catalog : pending.catalog,
    })
  }
  void listCliModels(provider, executable).then(finish, () => finish())
}
