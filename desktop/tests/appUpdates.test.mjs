import assert from "node:assert/strict"
import test from "node:test"
import {
  classifyCheckFailure, downloadProgressLabel, formatUpdateBytes, installBlockerMessage,
  localizedReleaseNotes, menuStatusForUpdate, PERIODIC_CHECK_INTERVAL_MS,
  shouldRunBackgroundCheck, updateErrorMessage,
} from "../src/appUpdateState.ts"
import { setLocale } from "../src/language.ts"
import {
  defaultUpdatePreferences, normalizeUpdatePreferences,
} from "../src/updatePreferences.ts"

test("update preferences default to automatic checking and background downloading", () => {
  assert.deepEqual(defaultUpdatePreferences(), { autoCheck: true, autoDownload: true })
  assert.deepEqual(normalizeUpdatePreferences(null), { autoCheck: true, autoDownload: true })
  assert.deepEqual(normalizeUpdatePreferences("bad"), { autoCheck: true, autoDownload: true })
  assert.deepEqual(normalizeUpdatePreferences({ autoCheck: false }), { autoCheck: false, autoDownload: true })
  assert.deepEqual(normalizeUpdatePreferences({ autoDownload: false }), { autoCheck: true, autoDownload: false })
  assert.deepEqual(normalizeUpdatePreferences({ autoCheck: "yes", autoDownload: 0 }), { autoCheck: true, autoDownload: true })
})

test("background check policy respects configuration, active operations, and cooldown", () => {
  const base = {
    configured: true,
    autoCheck: true,
    statusKind: "idle",
    lastCheckedAt: null,
    now: 10_000,
    cooldownMs: PERIODIC_CHECK_INTERVAL_MS,
  }
  assert.equal(shouldRunBackgroundCheck(base), true)
  assert.equal(shouldRunBackgroundCheck({ ...base, configured: false }), false)
  assert.equal(shouldRunBackgroundCheck({ ...base, autoCheck: false }), false)
  for (const activeKind of ["checking", "downloading", "installing"]) {
    assert.equal(shouldRunBackgroundCheck({ ...base, statusKind: activeKind }), false)
  }
  assert.equal(
    shouldRunBackgroundCheck({ ...base, lastCheckedAt: 5_000, now: 10_000, cooldownMs: 60_000 }),
    false,
  )
  assert.equal(
    shouldRunBackgroundCheck({ ...base, lastCheckedAt: 5_000, now: 65_000, cooldownMs: 60_000 }),
    true,
  )
})

test("byte and progress formatting handles known and unknown totals cleanly", () => {
  setLocale("zh-CN")
  assert.equal(formatUpdateBytes(0), "1 KB")
  assert.equal(formatUpdateBytes(512 * 1024), "512 KB")
  assert.equal(formatUpdateBytes(15 * 1024 * 1024), "15.0 MB")
  assert.equal(
    downloadProgressLabel({ downloadedBytes: 10 * 1024 * 1024, totalBytes: 25 * 1024 * 1024, percent: 40 }),
    "10.0 MB / 25.0 MB (40%)",
  )
  assert.equal(
    downloadProgressLabel({ downloadedBytes: 2 * 1024 * 1024, totalBytes: null, percent: null }),
    "已下载 2.0 MB",
  )
  assert.equal(
    downloadProgressLabel({ downloadedBytes: 0, totalBytes: null, percent: null }),
    "正在连接下载服务器…",
  )
})

test("menu update status, errors, and install blockers map accurately across locales", () => {
  assert.equal(classifyCheckFailure("update_check_timeout"), "timeout")
  assert.equal(classifyCheckFailure("update_check_failed"), "network")

  assert.deepEqual(menuStatusForUpdate({ kind: "idle" }), { phase: "idle" })
  assert.deepEqual(
    menuStatusForUpdate({
      kind: "downloading",
      release: { currentVersion: "0.1.0", version: "0.2.0" },
      progress: { downloadedBytes: 5, totalBytes: 10, percent: 50 },
    }),
    { phase: "downloading", version: "0.2.0", percent: 50 },
  )
  assert.deepEqual(
    menuStatusForUpdate({
      kind: "ready",
      release: { currentVersion: "0.1.0", version: "0.2.0" },
    }),
    { phase: "ready", version: "0.2.0", percent: 100 },
  )

  setLocale("zh-CN")
  assert.match(updateErrorMessage("update_verify_failed", "download"), /签名校验/)
  assert.match(updateErrorMessage("update_install_failed", "install"), /应用程序/)
  assert.match(installBlockerMessage("unsavedSettings") ?? "", /未保存/)

  setLocale("en")
  assert.match(updateErrorMessage("update_verify_failed", "download"), /signature/i)
  assert.match(installBlockerMessage("unsavedSettings") ?? "", /unsaved settings/i)
  assert.equal(installBlockerMessage(undefined), undefined)
  setLocale("zh-CN")
})

test("localizedReleaseNotes selects matching bilingual changelog section and preserves plain notes", () => {
  const bilingual = [
    "### Changelog",
    "",
    "1. Added macOS menu bar icon.",
    "2. Added background update downloads.",
    "",
    "### 更新日志",
    "",
    "1. 新增 macOS 状态栏常驻图标。",
    "2. 新增后台自动下载与立即升级按钮。",
  ].join("\n")

  assert.equal(
    localizedReleaseNotes(bilingual, "en"),
    "1. Added macOS menu bar icon.\n2. Added background update downloads.",
  )
  assert.equal(
    localizedReleaseNotes(bilingual, "zh-CN"),
    "1. 新增 macOS 状态栏常驻图标。\n2. 新增后台自动下载与立即升级按钮。",
  )
  assert.equal(localizedReleaseNotes("Single language note", "zh-CN"), "Single language note")
  assert.equal(localizedReleaseNotes("   ", "en"), undefined)
})
