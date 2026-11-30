import { isTauri } from "@tauri-apps/api/core"
import { useCallback, useEffect, useRef, useState } from "react"
import {
  checkAppUpdate, downloadAppUpdate, getAppUpdateInfo, installAppUpdate,
  type UpdateReleaseInfo,
} from "./api"
import {
  classifyCheckFailure, PERIODIC_CHECK_INTERVAL_MS, RESUME_CHECK_COOLDOWN_MS,
  shouldRunBackgroundCheck, STARTUP_CHECK_DELAY_MS, updateErrorMessage,
  type AppUpdateStatus, type UpdateInstallBlocker,
} from "./appUpdateState"
import { tr } from "./language.ts"
import type { UpdatePreferences } from "./updatePreferences"

export type AppUpdatesController = {
  currentVersion: string
  configured: boolean
  status: AppUpdateStatus
  dialogOpen: boolean
  lastCheckedAt: number | null
  openDialog: () => void
  dismissDialog: () => void
  check: (manual?: boolean) => void
  download: () => Promise<void>
  install: () => Promise<void>
}

export function useAppUpdates({
  preferences,
  preferencesReady,
  getInstallBlocker,
  saveBeforeRestart,
}: {
  preferences: UpdatePreferences
  preferencesReady: boolean
  getInstallBlocker: () => UpdateInstallBlocker | undefined
  saveBeforeRestart: () => Promise<void>
}): AppUpdatesController {
  const [currentVersion, setCurrentVersion] = useState("")
  const [configured, setConfigured] = useState(false)
  const [startupLoaded, setStartupLoaded] = useState(!isTauri())
  const [status, setStatus] = useState<AppUpdateStatus>({ kind: "idle" })
  const [dialogOpen, setDialogOpen] = useState(false)
  const [lastCheckedAt, setLastCheckedAt] = useState<number | null>(null)

  const statusRef = useRef<AppUpdateStatus>(status)
  statusRef.current = status
  const currentVersionRef = useRef(currentVersion)
  currentVersionRef.current = currentVersion
  const configuredRef = useRef(configured)
  configuredRef.current = configured
  const preferencesRef = useRef(preferences)
  preferencesRef.current = preferences
  const lastCheckedAtRef = useRef<number | null>(lastCheckedAt)
  lastCheckedAtRef.current = lastCheckedAt
  const getBlockerRef = useRef(getInstallBlocker)
  getBlockerRef.current = getInstallBlocker
  const saveBeforeRestartRef = useRef(saveBeforeRestart)
  saveBeforeRestartRef.current = saveBeforeRestart

  const checkInFlight = useRef<{ manual: boolean } | null>(null)
  const downloadInFlight = useRef(false)
  const installInFlight = useRef(false)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const startDownload = useCallback(async (release: UpdateReleaseInfo, manual: boolean) => {
    if (downloadInFlight.current || installInFlight.current) return
    downloadInFlight.current = true
    setStatus({
      kind: "downloading",
      release,
      progress: { downloadedBytes: 0, totalBytes: null, percent: 0 },
    })
    try {
      const ready = await downloadAppUpdate(release.version, progress => {
        if (!mounted.current) return
        setStatus(current => (
          current.kind === "downloading" && current.release.version === release.version
            ? { ...current, progress }
            : current
        ))
      })
      if (!mounted.current) return
      setStatus({ kind: "ready", release: ready })
    } catch (error) {
      if (!mounted.current) return
      const message = updateErrorMessage(error, "download")
      setStatus({
        kind: "available",
        release,
        error: manual ? message : undefined,
      })
    } finally {
      downloadInFlight.current = false
    }
  }, [])

  const check = useCallback((manual = true) => {
    if (!isTauri()) return
    const current = statusRef.current
    if (installInFlight.current) {
      if (manual) setDialogOpen(true)
      return
    }
    if (downloadInFlight.current || current.kind === "downloading") {
      if (manual) setDialogOpen(true)
      return
    }
    if (manual && current.kind === "ready") {
      setDialogOpen(true)
      return
    }
    if (checkInFlight.current) {
      if (manual) {
        checkInFlight.current.manual = true
        setDialogOpen(true)
      }
      return
    }

    const previous = current
    const request = { manual }
    checkInFlight.current = request
    if (manual) setDialogOpen(true)
    setStatus({ kind: "checking" })

    void checkAppUpdate().then(result => {
      if (!mounted.current) return
      const now = Date.now()
      setLastCheckedAt(now)
      lastCheckedAtRef.current = now

      if (result.currentVersion) {
        setCurrentVersion(result.currentVersion)
        currentVersionRef.current = result.currentVersion
      }

      if (result.status === "unconfigured") {
        setConfigured(false)
        configuredRef.current = false
        setStatus({ kind: "unconfigured", currentVersion: result.currentVersion })
        return
      }

      setConfigured(true)
      configuredRef.current = true

      if (result.status === "current") {
        setStatus({ kind: "current", currentVersion: result.currentVersion })
        return
      }

      if (result.status === "ready") {
        const release: UpdateReleaseInfo = {
          currentVersion: result.currentVersion,
          version: result.version,
          notes: result.notes,
          pubDate: result.pubDate,
          sizeBytes: result.sizeBytes,
        }
        setStatus({ kind: "ready", release })
        return
      }

      const release: UpdateReleaseInfo = {
        currentVersion: result.currentVersion,
        version: result.version,
        notes: result.notes,
        pubDate: result.pubDate,
      }
      setStatus({ kind: "available", release })
      if (preferencesRef.current.autoDownload) {
        void startDownload(release, request.manual)
      }
    }, error => {
      if (!mounted.current) return
      if (previous.kind === "ready") {
        setStatus(previous)
        return
      }
      if (request.manual) {
        setStatus({
          kind: "checkFailed",
          currentVersion: currentVersionRef.current,
          reason: classifyCheckFailure(error),
        })
      } else {
        setStatus(previous.kind === "checking" ? { kind: "idle" } : previous)
      }
    }).finally(() => {
      if (checkInFlight.current === request) checkInFlight.current = null
    })
  }, [startDownload])

  // Load current version, configured flag, and restore any previously verified update package.
  useEffect(() => {
    if (!isTauri()) return
    let active = true
    void getAppUpdateInfo().then(info => {
      if (!active) return
      setCurrentVersion(info.currentVersion)
      currentVersionRef.current = info.currentVersion
      setConfigured(info.configured)
      configuredRef.current = info.configured
      if (info.readyUpdate) {
        setStatus({ kind: "ready", release: info.readyUpdate })
      } else if (!info.configured) {
        setStatus({ kind: "unconfigured", currentVersion: info.currentVersion })
      }
    }, () => {
      // Keep idle defaults when update info cannot be read.
    }).finally(() => {
      if (active) setStartupLoaded(true)
    })
    return () => { active = false }
  }, [])

  // Startup delayed check + periodic 6h background check + foreground resume check (4h cooldown).
  useEffect(() => {
    if (!isTauri() || !startupLoaded || !preferencesReady || !configured || !preferences.autoCheck) return

    const startupTimer = window.setTimeout(() => {
      if (shouldRunBackgroundCheck({
        configured: configuredRef.current,
        autoCheck: preferencesRef.current.autoCheck,
        statusKind: statusRef.current.kind,
        lastCheckedAt: lastCheckedAtRef.current,
        now: Date.now(),
        cooldownMs: RESUME_CHECK_COOLDOWN_MS,
      })) {
        check(false)
      }
    }, STARTUP_CHECK_DELAY_MS)

    const periodicTimer = window.setInterval(() => {
      if (shouldRunBackgroundCheck({
        configured: configuredRef.current,
        autoCheck: preferencesRef.current.autoCheck,
        statusKind: statusRef.current.kind,
        lastCheckedAt: lastCheckedAtRef.current,
        now: Date.now(),
        cooldownMs: PERIODIC_CHECK_INTERVAL_MS,
      })) {
        check(false)
      }
    }, PERIODIC_CHECK_INTERVAL_MS)

    const handleResume = () => {
      if (document.visibilityState === "hidden") return
      if (shouldRunBackgroundCheck({
        configured: configuredRef.current,
        autoCheck: preferencesRef.current.autoCheck,
        statusKind: statusRef.current.kind,
        lastCheckedAt: lastCheckedAtRef.current,
        now: Date.now(),
        cooldownMs: RESUME_CHECK_COOLDOWN_MS,
      })) {
        check(false)
      }
    }
    window.addEventListener("focus", handleResume)
    document.addEventListener("visibilitychange", handleResume)

    return () => {
      window.clearTimeout(startupTimer)
      window.clearInterval(periodicTimer)
      window.removeEventListener("focus", handleResume)
      document.removeEventListener("visibilitychange", handleResume)
    }
  }, [startupLoaded, preferencesReady, configured, preferences.autoCheck, check])

  const openDialog = useCallback(() => {
    if (statusRef.current.kind === "idle") {
      check(true)
      return
    }
    setDialogOpen(true)
  }, [check])

  const dismissDialog = useCallback(() => {
    if (installInFlight.current) return
    setDialogOpen(false)
  }, [])

  const download = useCallback(async () => {
    const current = statusRef.current
    if (current.kind !== "available") return
    await startDownload(current.release, true)
  }, [startDownload])

  const install = useCallback(async () => {
    const current = statusRef.current
    if (current.kind !== "ready" || installInFlight.current) return
    if (getBlockerRef.current()) {
      setDialogOpen(true)
      return
    }
    const release = current.release
    installInFlight.current = true
    setDialogOpen(true)
    setStatus({ kind: "installing", release })
    try {
      await saveBeforeRestartRef.current()
    } catch {
      installInFlight.current = false
      if (mounted.current) {
        setStatus({
          kind: "ready",
          release,
          error: tr("Could not save the task history. Resolve the save error before installing the update."),
        })
      }
      return
    }
    try {
      await installAppUpdate(release.version)
    } catch (error) {
      installInFlight.current = false
      if (!mounted.current) return
      const message = updateErrorMessage(error, "install")
      if (error === "update_not_ready" || error === "update_verify_failed") {
        setStatus({ kind: "available", release, error: message })
      } else {
        setStatus({ kind: "ready", release, error: message })
      }
    }
  }, [])

  return {
    currentVersion,
    configured,
    status,
    dialogOpen,
    lastCheckedAt,
    openDialog,
    dismissDialog,
    check,
    download,
    install,
  }
}
