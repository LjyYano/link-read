export type Platform = "macos" | "windows" | "other"
type NavigatorLike = { platform?: string; userAgent?: string; runtime_platform?: unknown }

const customReaderOrigin = "linkread-reader://localhost"
const webView2ReaderOrigin = "http://linkread-reader.localhost"

export function detectPlatform(navigatorLike: NavigatorLike = globalThis.navigator ?? {}): Platform {
  const { platform = "", userAgent = "", runtime_platform } = navigatorLike
  if (typeof runtime_platform === "string" && runtime_platform) {
    return runtime_platform === "macos" || runtime_platform === "windows" ? runtime_platform : "other"
  }
  if (/^win/i.test(platform)) return "windows"
  if (/^mac/i.test(platform)) return "macos"
  if (/\bwindows\b/i.test(userAgent)) return "windows"
  if (/\b(?:macintosh|mac os x)\b/i.test(userAgent) && !/\b(?:iphone|ipad|ipod)\b/i.test(userAgent)) return "macos"
  return "other"
}

function currentPlatform(): Platform {
  const platform = globalThis.document?.documentElement.dataset.platform
  return platform === "macos" || platform === "windows" || platform === "other" ? platform : detectPlatform()
}

export function isMacPlatform(navigatorLike?: NavigatorLike): boolean {
  return (navigatorLike ? detectPlatform(navigatorLike) : currentPlatform()) === "macos"
}

export function isWindowsPlatform(navigatorLike?: NavigatorLike): boolean {
  return (navigatorLike ? detectPlatform(navigatorLike) : currentPlatform()) === "windows"
}

export function shortcutLabel(mac: string, nonMac: string): string {
  return isMacPlatform() ? mac : nonMac
}

export function readerProtocolOrigin(platform = currentPlatform()): string {
  return platform === "windows" ? webView2ReaderOrigin : customReaderOrigin
}

export function readerArticleUrl(pathAndQuery: string, platform?: Platform): string {
  return `${readerProtocolOrigin(platform)}/${pathAndQuery.replace(/^\/+/, "")}`
}

export function readerCoverUrl(coverUrl: string, platform?: Platform): string | undefined {
  if (/[\\\u0000-\u001f]/.test(coverUrl)) return
  const text = coverUrl.trim()
  if (text.length > 2048 || text.includes("#")) return
  const origin = [customReaderOrigin, webView2ReaderOrigin].find(candidate => text.startsWith(`${candidate}/cover/`))
  if (!origin) return
  try {
    const path = text.slice(origin.length).split("?")[0]
    if (decodeURIComponent(path).includes("..")) return
    const url = new URL(text)
    if (!url.pathname.startsWith("/cover/")) return
    return `${readerProtocolOrigin(platform)}${url.href.slice(origin.length)}`
  } catch { /* Invalid metadata has no local cover. */ }
}

export function isAllowedReaderOrigin(origin: string): boolean {
  return origin === customReaderOrigin || origin === webView2ReaderOrigin || origin === "null"
}
