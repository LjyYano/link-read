import { catalogs, sourceLocale, type CatalogLocale } from "./locales/index.ts"

/** Interface languages: English (the source text in code) plus every registered catalog. */
export type Locale = typeof sourceLocale | CatalogLocale
export type InterfaceLanguage = Locale | "system"
/** Languages the Python renderer can write generated pages in. */
export const pageLocales = ["zh-CN", "en"] as const
export type PageLanguage = "original" | (typeof pageLocales)[number]
export type LanguageSettings = { interfaceLanguage: InterfaceLanguage; pageLanguage: PageLanguage }

export const languageKey = "linkread-language-settings"
let currentLocale: Locale = "zh-CN"

/** Picker order: registered catalogs, then English. */
export const locales: readonly Locale[] = [...(Object.keys(catalogs) as CatalogLocale[]), sourceLocale]

export function isLocale(value: unknown): value is Locale {
  return typeof value === "string" && locales.includes(value as Locale)
}

export const isInterfaceLanguage = (value: unknown): value is InterfaceLanguage => value === "system" || isLocale(value)

export const isPageLanguage = (value: unknown): value is PageLanguage =>
  value === "original" || (pageLocales as readonly unknown[]).includes(value)

export const localeName = (target: Locale): string => target === sourceLocale ? "English" : catalogs[target].name

export function normalizeLanguageSettings(value: unknown): LanguageSettings {
  const saved = value as Partial<LanguageSettings> | null
  const ui = saved?.interfaceLanguage, page = saved?.pageLanguage
  return {
    interfaceLanguage: isInterfaceLanguage(ui) ? ui : "system",
    pageLanguage: isPageLanguage(page) ? page : "original",
  }
}

export function loadLanguageSettings(): LanguageSettings {
  try { return normalizeLanguageSettings(JSON.parse(localStorage.getItem(languageKey) ?? "null")) }
  catch { return normalizeLanguageSettings(null) }
}

export function resolveLocale(setting: InterfaceLanguage, primary = globalThis.navigator?.language ?? ""): Locale {
  if (setting !== "system") return setting
  const wanted = primary.toLowerCase().replace(/_/g, "-")
  const language = wanted.split("-")[0]
  return locales.find(code => code.toLowerCase() === wanted)
    ?? locales.find(code => code.toLowerCase().split("-")[0] === language)
    ?? sourceLocale
}

export function setLocale(locale: Locale) {
  currentLocale = locale
  if (typeof document !== "undefined" && document.documentElement.lang !== locale) document.documentElement.lang = locale
}

export const locale = () => currentLocale

function translate(target: Locale, message: string): string {
  if (target === sourceLocale) return message
  const messages = catalogs[target].messages
  return Object.prototype.hasOwnProperty.call(messages, message) ? messages[message] : message
}

export function tr(message: string, ...values: (string | number | null | undefined)[]): string {
  const template = translate(currentLocale, message)
  return values.length ? template.replace(/\{(\d+)\}/g, (match, index) => String(values[Number(index)] ?? match)) : template
}

const slot = /\{(\d+)\}/g
/** Shorter fixed text would let a template swallow unrelated messages. */
const minTemplateLiteral = 8
/** Catalog key that tells how a language joins "message (detail)". */
const detailKey = "{0} ({1})"

type Template = { key: string; regex: RegExp; order: number[] }
const templateCache = new Map<CatalogLocale, Template[]>()

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const fill = (template: string, values: Record<number, string>) =>
  template.replace(slot, (whole, index) => values[Number(index)] ?? whole)

function templatesFor(target: CatalogLocale): Template[] {
  let found = templateCache.get(target)
  if (found) return found
  const ranked: (Template & { literal: number })[] = []
  for (const key of Object.keys(catalogs[target].messages)) {
    const order: number[] = []
    let source = "", end = 0
    for (const match of key.matchAll(slot)) {
      source += escapeRegExp(key.slice(end, match.index)) + "(.*?)"
      order.push(Number(match[1]))
      end = match.index + match[0].length
    }
    const literal = key.replace(slot, "").length
    if (!order.length || literal < minTemplateLiteral) continue
    ranked.push({ key, order, literal, regex: new RegExp(`^${source}${escapeRegExp(key.slice(end))}$`, "s") })
  }
  found = ranked.sort((a, b) => b.literal - a.literal)
  templateCache.set(target, found)
  return found
}

type ValueKind = "diagnostic" | "publication" | "fields" | "schema"

// Diagnose only slots that carry app-generated text. Other slots can contain titles,
// paths, or provider output that happens to equal a catalog key.
const valueKinds = new Map<string, Readonly<Record<number, ValueKind>>>([
  ["AI is generating {0} (one call)", { 0: "publication" }],
  ["Finished preparing {0}", { 0: "publication" }],
  ["Structure validation failed for {0} ({1}); retrying once with the constraints", { 0: "publication", 1: "fields" }],
  ["Structure validation failed for {0} ({1})", { 0: "publication", 1: "fields" }],
  ["Failed to generate {0}: {1}", { 0: "publication", 1: "fields" }],
  ["Batch {0}/{1}: Structure validation failed ({2}); retrying once with the constraints", { 2: "diagnostic" }],
  ["Batch {0}/{1}: The AI response does not match the structure or subtitle index constraints ({2})", { 2: "diagnostic" }],
  ["Segment {0}/{1} · {2}", { 2: "diagnostic" }],
  ["Fields do not match the schema or length/type constraints: {0}", { 0: "schema" }],
  ["Subtitle translation batch {0}/{1} failed validation ({2})", { 2: "diagnostic" }],
  ["The library category and tags for {0} are invalid: {1}", { 1: "diagnostic" }],
  ["The article summary and contents file {0} is invalid: {1}", { 1: "diagnostic" }],
  ["The quotes file is invalid: {0}", { 0: "diagnostic" }],
])

function translateValue(target: CatalogLocale, value: string, kind: ValueKind | undefined): string {
  const diagnosis = (text: string) => translateKnown(target, text) ?? translateComposite(target, text) ?? text
  switch (kind) {
    case "diagnostic": return diagnosis(value)
    case "publication":
      return value.split(", ").map(label => translate(target, label)).join(translate(target, ", "))
    case "schema":
      return value.split("; ").join(translate(target, "; "))
    case "fields": {
      if (!/^(?:reading|mindmap|quotes|catalog): /.test(value)) return diagnosis(value)
      return value.split(/; (?=(?:reading|mindmap|quotes|catalog): )/).map(field => {
        const colon = field.indexOf(": ")
        return fill(translate(target, "{0}: {1}"), { 0: field.slice(0, colon), 1: diagnosis(field.slice(colon + 2)) })
      }).join(translate(target, "; "))
    }
    default: return value
  }
}

/** The backend emits English: match a whole message, then a catalog template such as "Batch {0}/{1}: Complete". */
function translateKnown(target: CatalogLocale, text: string): string | undefined {
  const messages = catalogs[target].messages
  if (Object.prototype.hasOwnProperty.call(messages, text)) return messages[text]
  for (const { key, regex, order } of templatesFor(target)) {
    const match = regex.exec(text)
    if (!match) continue
    const values: Record<number, string> = {}
    const kinds = valueKinds.get(key)
    order.forEach((index, position) => { values[index] = translateValue(target, match[position + 1], kinds?.[index]) })
    return fill(messages[key], values)
  }
  return undefined
}

/** Rust composes diagnostics as "message (detail)": translate the message and keep the raw detail. */
function translateComposite(target: CatalogLocale, text: string): string | undefined {
  if (!text.endsWith(")")) return undefined
  for (let at = text.indexOf(" ("); at > 0; at = text.indexOf(" (", at + 1)) {
    const head = translateKnown(target, text.slice(0, at))
    if (head === undefined) continue
    const joiner = Object.prototype.hasOwnProperty.call(catalogs[target].messages, detailKey) ? catalogs[target].messages[detailKey] : detailKey
    return fill(joiner, { 0: head, 1: translateValue(target, text.slice(at + 2, -1), "diagnostic") })
  }
  return undefined
}

/** Translate an English diagnostic from Rust or Python; unknown text is returned unchanged. */
export function translateDetail(message: string): string {
  if (currentLocale === sourceLocale) return message
  return translateKnown(currentLocale, message) ?? translateComposite(currentLocale, message) ?? message
}

/** Versions before English-first diagnostics persisted Chinese messages; other languages cannot show those. */
const legacyLocale = "zh-CN"
const legacyDetail = /^[^(（:\n：]*\p{Script=Han}{2}/u

export function localizedDetail(message: string, fallback: string): string {
  const localized = translateDetail(message)
  if (currentLocale !== legacyLocale && localized === message && legacyDetail.test(message)
    && (translateKnown(legacyLocale, message) ?? translateComposite(legacyLocale, message)) === undefined) return fallback
  return localized
}
