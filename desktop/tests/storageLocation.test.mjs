import assert from "node:assert/strict"
import test from "node:test"
import { setLocale } from "../src/language.ts"
import {
  defaultMigrateChoice,
  displayLibraryPath,
  shouldOfferMigration,
  storageStatusBadge,
  storageSwitchNotice,
} from "../src/storageLocation.ts"

test("displayLibraryPath shortens iCloud Drive and home directory paths cleanly", () => {
  assert.equal(
    displayLibraryPath("/Users/yano/Library/Mobile Documents/com~apple~CloudDocs/LinkRead"),
    "iCloud Drive / LinkRead",
  )
  assert.equal(
    displayLibraryPath("/Users/yano/Library/Mobile Documents/com~apple~CloudDocs/Notes/LinkRead"),
    "iCloud Drive / Notes/LinkRead",
  )
  assert.equal(
    displayLibraryPath("/Users/yano/Library/Application Support/com.yano.linkread/library"),
    "~/Library/Application Support/com.yano.linkread/library",
  )
  assert.equal(displayLibraryPath("/Volumes/ExternalSSD/LinkRead"), "/Volumes/ExternalSSD/LinkRead")
})

test("storageStatusBadge distinguishes env override, iCloud Drive, custom and default", () => {
  setLocale("zh-CN")
  const base = {
    mode: "default",
    activePath: "/Users/yano/Library/Application Support/com.yano.linkread/library",
    defaultPath: "/Users/yano/Library/Application Support/com.yano.linkread/library",
    icloudPath: "/Users/yano/Library/Mobile Documents/com~apple~CloudDocs/LinkRead",
    icloudAvailable: true,
    customPath: null,
    isInIcloudDrive: false,
    envOverride: false,
    articleCount: 0,
  }
  assert.deepEqual(storageStatusBadge(base), { text: "仅本机存储", active: false })
  assert.deepEqual(
    storageStatusBadge({ ...base, mode: "icloud", isInIcloudDrive: true }),
    { text: "iCloud Drive 同步", active: true },
  )
  assert.deepEqual(
    storageStatusBadge({ ...base, mode: "custom", isInIcloudDrive: true }),
    { text: "iCloud Drive 同步", active: true },
  )
  assert.deepEqual(
    storageStatusBadge({ ...base, mode: "custom", isInIcloudDrive: false }),
    { text: "自定义位置", active: false },
  )
  assert.deepEqual(
    storageStatusBadge({ ...base, envOverride: true, isInIcloudDrive: true }),
    { text: "环境变量指定", active: false },
  )
})

test("migration prompt only appears when current library has articles or positions", () => {
  const empty = {
    mode: "icloud",
    currentPath: "/a",
    targetPath: "/b",
    sameLocation: false,
    currentArticleCount: 0,
    currentPositionCount: 0,
    targetExists: true,
    targetArticleCount: 12,
    targetOtherEntries: 0,
    isIcloudTarget: true,
  }
  assert.equal(shouldOfferMigration(empty), false)
  assert.equal(defaultMigrateChoice(empty), false)

  const populated = { ...empty, currentArticleCount: 4 }
  assert.equal(shouldOfferMigration(populated), true)
  assert.equal(defaultMigrateChoice(populated), true)

  const same = { ...populated, sameLocation: true }
  assert.equal(shouldOfferMigration(same), false)
})

test("storageSwitchNotice formats migration and direct switch outcomes in zh-CN and en", () => {
  const status = {
    mode: "icloud",
    activePath: "/Users/yano/Library/Mobile Documents/com~apple~CloudDocs/LinkRead",
    defaultPath: "/Users/yano/Library/Application Support/com.yano.linkread/library",
    icloudPath: "/Users/yano/Library/Mobile Documents/com~apple~CloudDocs/LinkRead",
    icloudAvailable: true,
    customPath: null,
    isInIcloudDrive: true,
    envOverride: false,
    articleCount: 8,
  }
  setLocale("zh-CN")
  assert.match(
    storageSwitchNotice({
      status,
      migratedArticles: 5,
      skippedArticles: 3,
      migratedPositions: 2,
      previousPath: status.defaultPath,
    }),
    /已迁移 5 篇文章，跳过 3 篇已有文章/,
  )
  assert.match(
    storageSwitchNotice({
      status,
      migratedArticles: 0,
      skippedArticles: 0,
      migratedPositions: 0,
      previousPath: status.defaultPath,
    }),
    /已加载 8 篇文章/,
  )

  setLocale("en")
  assert.match(
    storageSwitchNotice({
      status,
      migratedArticles: 5,
      skippedArticles: 0,
      migratedPositions: 2,
      previousPath: status.defaultPath,
    }),
    /Switched to iCloud Drive \(5 articles migrated/,
  )
  setLocale("zh-CN")
})
