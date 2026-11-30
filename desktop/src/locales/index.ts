import type { Catalog } from "./catalog.ts"
import { zhCN } from "./zh-CN.ts"

/** English is the source text written in code, so it has no catalog. */
export const sourceLocale = "en"

/**
 * Registered translations, keyed by locale code. To add a language, create `locales/<code>.ts`
 * exporting a Catalog and register it here.
 */
export const catalogs = { "zh-CN": zhCN } as const satisfies Readonly<Record<string, Catalog>>

export type CatalogLocale = keyof typeof catalogs
