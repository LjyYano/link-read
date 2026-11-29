export type UpdatePreferences = {
  autoCheck: boolean
  autoDownload: boolean
}

export const updatePreferencesKey = "linkread-update-preferences"

export function defaultUpdatePreferences(): UpdatePreferences {
  return {
    autoCheck: true,
    autoDownload: true,
  }
}

export function normalizeUpdatePreferences(raw: unknown): UpdatePreferences {
  const defaults = defaultUpdatePreferences()
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return defaults
  const obj = raw as Record<string, unknown>
  return {
    autoCheck: typeof obj.autoCheck === "boolean" ? obj.autoCheck : defaults.autoCheck,
    autoDownload: typeof obj.autoDownload === "boolean" ? obj.autoDownload : defaults.autoDownload,
  }
}

export function loadUpdatePreferences(): UpdatePreferences {
  try {
    return normalizeUpdatePreferences(JSON.parse(localStorage.getItem(updatePreferencesKey) ?? "null"))
  } catch {
    return defaultUpdatePreferences()
  }
}

export function saveUpdatePreferencesLocal(value: UpdatePreferences) {
  localStorage.setItem(updatePreferencesKey, JSON.stringify(normalizeUpdatePreferences(value)))
}
