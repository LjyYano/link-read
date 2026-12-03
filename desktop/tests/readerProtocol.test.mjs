import assert from "node:assert/strict"
import test from "node:test"
import { localCoverSource } from "../src/coverSource.ts"
import {
  detectPlatform, isAllowedReaderOrigin, isMacPlatform, isWindowsPlatform,
  readerArticleUrl, readerCoverUrl, readerProtocolOrigin,
} from "../src/readerProtocol.ts"

const macOrigin = "linkread-reader://localhost"
const windowsOrigin = "http://linkread-reader.localhost"

test("detectPlatform uses the native target when available, then browser hints", () => {
  assert.equal(detectPlatform({ platform: "MacIntel" }), "macos")
  assert.equal(detectPlatform({ platform: "Win32" }), "windows")
  assert.equal(detectPlatform({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" }), "macos")
  assert.equal(detectPlatform({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" }), "windows")
  assert.equal(detectPlatform({ platform: "Linux x86_64" }), "other")
  assert.equal(detectPlatform({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)" }), "other")
  assert.equal(detectPlatform({ platform: "MacIntel", runtime_platform: "windows" }), "windows")
  assert.equal(detectPlatform({ platform: "Win32", runtime_platform: "macos" }), "macos")
  assert.equal(detectPlatform({ platform: "Win32", runtime_platform: "linux" }), "other")
  assert.equal(isMacPlatform({ platform: "MacIntel" }), true)
  assert.equal(isMacPlatform({ platform: "Win32" }), false)
  assert.equal(isWindowsPlatform({ platform: "Win32" }), true)
  assert.equal(isWindowsPlatform({ platform: "MacIntel" }), false)
})

test("article URLs preserve reader paths, revision queries, and fragments on each platform", () => {
  const path = "preview/%E6%96%87%E7%AB%A0?v=123&platform=local#shownotes"
  assert.equal(readerProtocolOrigin("other"), macOrigin)
  assert.equal(readerArticleUrl(path, "macos"), `${macOrigin}/${path}`)
  assert.equal(readerArticleUrl(`///${path}`, "windows"), `${windowsOrigin}/${path}`)
  assert.equal(readerArticleUrl("//untrusted.example/page", "windows"), `${windowsOrigin}/untrusted.example/page`)
})

test("both local cover forms resolve to the current platform and preserve the revision", () => {
  const path = "/cover/%E6%96%87%E7%AB%A0%20%5Byoutube-1-Fo8McCD9w%5D?v=123-456"
  for (const input of [`${macOrigin}${path}`, `${windowsOrigin}${path}`]) {
    assert.equal(readerCoverUrl(input, "macos"), `${macOrigin}${path}`)
    assert.equal(readerCoverUrl(input, "windows"), `${windowsOrigin}${path}`)
    assert.equal(localCoverSource(input, "macos"), `${macOrigin}${path}`)
    assert.equal(localCoverSource(input, "windows"), `${windowsOrigin}${path}`)
  }
})

test("the reader accepts exact origins and rejects untrusted or non-cover URLs", () => {
  for (const origin of [macOrigin, windowsOrigin, "null"]) assert.equal(isAllowedReaderOrigin(origin), true)
  for (const origin of [
    "http://localhost", "https://linkread-reader.localhost", "http://linkread-reader.localhost.evil.example",
    "http://linkread-reader.localhost:80", "linkread-reader://untrusted.example", `${windowsOrigin}/cover/a`, "",
  ]) assert.equal(isAllowedReaderOrigin(origin), false, origin)

  for (const url of [
    "http://linkread-reader.localhost.evil.example/cover/a", "https://linkread-reader.localhost/cover/a",
    "http://linkread-reader.localhost:80/cover/a", "http://linkread-reader.localhost@evil.example/cover/a",
    "linkread-reader://user@localhost/cover/a", "javascript:alert(1)", "file:///cover/a",
    `${macOrigin}/article/a`, `${windowsOrigin}/cover/a#fragment`, `${windowsOrigin}/cover/a/%2e%2e/b`,
  ]) {
    assert.equal(readerCoverUrl(url, "windows"), undefined, url)
    assert.equal(localCoverSource(url, "macos"), undefined, url)
  }
})
