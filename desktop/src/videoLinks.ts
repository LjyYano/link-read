import { tr } from "./language.ts"
/** Share text and Markdown resolve to one video or podcast episode identity. */
export function normalizeVideoLink(source: string): string {
  let text = source.trim()
  if (/https?\\*:/i.test(text)) {
    text = text.replace(/\\+([:/?.=&_#%\-])/g, "$1").replace(/&(?:amp|#38|#x26);/gi, "&")
    const matches = [...new Set((text.match(
      /https?:\/\/podcasts\.apple\.com\/(?:[A-Za-z]{2}\/)?podcast\/(?:(?:(?!\]\()[^/\s<>"])+\/)?id[1-9][0-9]*[^\s<>"\[\]【】「」]*|https?:\/\/[^\s<>"\[\]【】「」]+/gi,
    ) ?? []).map(value => value.replace(/[).,;!，。；！）']+$/, "")))]
    if (matches.length > 1) throw new Error(tr("Paste one video or podcast episode link at a time"))
    if (matches.length) text = matches[0]
  }
  const authority = text.split("://")[1]?.split(/[/?#]/)[0] ?? ""
  if (!authority || authority.includes(":") || authority.includes("@")) throw new Error(tr("Source links cannot contain a port or credentials"))
  const u = new URL(text)
  if (u.protocol !== "https:" || u.username || u.password || u.port) throw new Error(tr("Enter an HTTPS video or podcast episode link"))
  if (u.pathname.includes("//")) throw new Error(tr("Source URL path cannot contain extra slashes"))
  const trimmedPath = u.pathname.endsWith("/") ? u.pathname.slice(0, -1) : u.pathname
  const path = trimmedPath.split("/").filter(Boolean)
  if (["bilibili.com", "www.bilibili.com", "m.bilibili.com"].includes(u.hostname)) {
    const ids = u.searchParams.getAll("bvid")
    let id: string | undefined
    if (path.length === 2 && path[0] === "video") {
      id = path[1]
      if (ids.length && (ids.length !== 1 || ids[0] !== id)) throw new Error(tr("Conflicting video IDs"))
    } else if (["/list/watchlater", "/medialist/play/watchlater"].includes(u.pathname.replace(/\/$/, ""))) {
      id = ids.length === 1 ? ids[0] : undefined
    }
    const parts = u.searchParams.getAll("p")
    const p = parts[0] ?? "1"
    if (!id || !/^BV[A-Za-z0-9]{10}$/.test(id) || parts.length > 1 || !/^[0-9]{1,4}$/.test(p)
        || Number(p) < 1 || Number(p) > 1000) throw new Error(tr("Invalid Bilibili video ID or part number"))
    return `https://www.bilibili.com/video/${id}?p=${Number(p)}`
  }
  if (["b23.tv", "www.b23.tv"].includes(u.hostname)) {
    if (!/^\/[A-Za-z0-9_-]{1,64}\/?$/.test(u.pathname)) throw new Error(tr("Invalid Bilibili short link"))
    return `https://b23.tv/${path[0]}`
  }
  if (["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be", "www.youtu.be"].includes(u.hostname)) {
    const ids = u.searchParams.getAll("v")
    const id = ["youtu.be", "www.youtu.be"].includes(u.hostname) && path.length === 1 ? path[0]
      : trimmedPath === "/watch" ? (ids.length === 1 ? ids[0] : undefined)
      : path.length === 2 && ["shorts", "live", "embed"].includes(path[0]) ? path[1] : undefined
    if (!id || !/^[A-Za-z0-9_-]{11}$/.test(id)) throw new Error(tr("Enter one YouTube video link"))
    return `https://www.youtube.com/watch?v=${id}`
  }
  if (u.hostname === "podcasts.apple.com") {
    // URL() removes dot segments; inspect the pasted path before that normalization.
    const rawPath = text.match(/^https:\/\/[^/?#]+([^?#]*)/i)?.[1] || ""
    if (rawPath.includes("//") || rawPath.split("/").some(segment => /^(?:\.|%2e){1,2}$/i.test(segment))) {
      throw new Error(tr("Invalid Apple Podcasts link"))
    }
    const match = u.pathname.match(/^\/(?:([A-Za-z]{2})\/)?podcast\/(?:[^/]+\/)?id([1-9][0-9]{0,19})\/?$/)
    const episodes = u.searchParams.getAll("i")
    if (!match || episodes.length !== 1 || !/^[1-9][0-9]{0,19}$/.test(episodes[0])) {
      throw new Error(tr("Copy an Apple Podcasts episode link that includes its episode ID (i=)"))
    }
    return `https://podcasts.apple.com/${(match[1] || "us").toLowerCase()}/podcast/id${match[2]}?i=${episodes[0]}`
  }
  throw new Error(tr("Use a Bilibili, YouTube, or Apple Podcasts episode link"))
}
