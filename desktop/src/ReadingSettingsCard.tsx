import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react"
import { ChevronDown, RotateCcw } from "lucide-react"
import { listSystemFonts } from "./api"
import { locale, tr } from "./language.ts"
import { isMacPlatform } from "./readerProtocol"
import {
  defaultReadingPreferences, isValidCustomFont, maxReaderFontSize, minReaderFontSize,
  readingPreferencesEqual, recommendedSystemFonts, resolveEffectiveReaderTheme,
  type ReaderDefaultTab, type ReaderFontFamily, type ReaderLineSpacing, type ReaderLineWidth,
  type ReaderThemePreference, type ReadingPreferences,
} from "./readingPreferences"
import type { ResolvedTheme } from "./themeState"

const lineHeightValues: Record<ReaderLineSpacing, number> = { compact: 1.7, standard: 1.8, relaxed: 2.05 }
const paragraphGaps: Record<ReaderLineSpacing, string> = { compact: "0.72em", standard: "0.88em", relaxed: "1.12em" }

export function ReadingSettingsCard({
  value, onChange, appResolvedTheme, disabled = false, error, saveStatus,
}: {
  value: ReadingPreferences
  onChange: (next: Partial<ReadingPreferences>) => Promise<void> | void
  appResolvedTheme: ResolvedTheme
  disabled?: boolean
  error?: string
  saveStatus?: { text: string; saved: boolean }
}) {
  const [systemFonts, setSystemFonts] = useState<string[]>([])
  const [fontsLoaded, setFontsLoaded] = useState(false)
  const [draftFontSize, setDraftFontSize] = useState<number>()
  const fontSize = draftFontSize ?? value.fontSize
  const pendingFontSize = useRef<number | undefined>(undefined)
  const fontSaveTimer = useRef<number | undefined>(undefined)
  const fontSaveRevision = useRef(0)
  const persist = useRef(onChange)
  persist.current = onChange

  function flushFontSize() {
    window.clearTimeout(fontSaveTimer.current)
    const size = pendingFontSize.current
    if (size === undefined) return
    pendingFontSize.current = undefined
    const revision = fontSaveRevision.current
    void Promise.resolve(persist.current({ fontSize: size })).then(() => {
      if (fontSaveRevision.current === revision) setDraftFontSize(undefined)
    })
  }

  function changeFontSize(size: number, immediate = false) {
    fontSaveRevision.current++
    setDraftFontSize(size)
    pendingFontSize.current = size
    window.clearTimeout(fontSaveTimer.current)
    if (immediate) flushFontSize()
    else fontSaveTimer.current = window.setTimeout(flushFontSize, 180)
  }

  useEffect(() => () => { flushFontSize(); fontSaveRevision.current++ }, [])

  useEffect(() => {
    let active = true
    listSystemFonts().then(
      fonts => {
        if (!active) return
        setSystemFonts(fonts.filter(isValidCustomFont))
        setFontsLoaded(true)
      },
      () => { if (active) setFontsLoaded(true) },
    )
    return () => { active = false }
  }, [])

  const { recommended, others } = useMemo(() => {
    const installed = new Set(systemFonts)
    const rec = systemFonts.length
      ? recommendedSystemFonts.filter(name => installed.has(name))
      : [...recommendedSystemFonts]
    const recSet = new Set(rec)
    const rest = systemFonts.filter(name => !recSet.has(name))
    return { recommended: rec, others: rest }
  }, [systemFonts])

  const effectiveTheme = resolveEffectiveReaderTheme(value.theme, appResolvedTheme)
  const previewFont = value.fontFamily === "serif" ? "var(--font-serif)"
    : value.fontFamily === "custom" && isValidCustomFont(value.customFont)
      ? `"${value.customFont}", var(--font-sans)`
    : "var(--font-sans)"
  const isDefault = readingPreferencesEqual(value, defaultReadingPreferences())

  function patch(partial: Partial<ReadingPreferences>) {
    if (disabled) return
    if (partial.fontFamily === "custom" && !(partial.customFont || value.customFont)) {
      partial = { ...partial, customFont: recommended[0] ?? others[0] ?? "PingFang SC" }
    }
    void onChange(partial)
  }

  function resetDefaults() {
    window.clearTimeout(fontSaveTimer.current)
    pendingFontSize.current = undefined
    fontSaveRevision.current++
    setDraftFontSize(undefined)
    void onChange(defaultReadingPreferences())
  }

  const themeOptions: ReadonlyArray<{ id: ReaderThemePreference; label: string }> = [
    { id: "auto", label: tr("Match app") },
    { id: "light", label: tr("Light") },
    { id: "sepia", label: tr("Sepia") },
    { id: "dark", label: tr("Dark") },
  ]
  const fontOptions: ReadonlyArray<{ id: ReaderFontFamily; label: string }> = [
    { id: "sans", label: tr("Sans") },
    { id: "serif", label: tr("Serif") },
    { id: "custom", label: tr("System font") },
  ]
  const widthOptions: ReadonlyArray<{ id: ReaderLineWidth; label: string }> = [
    { id: "narrow", label: tr("Narrow") },
    { id: "standard", label: tr("Standard") },
    { id: "wide", label: tr("Wide") },
  ]
  const spacingOptions: ReadonlyArray<{ id: ReaderLineSpacing; label: string }> = [
    { id: "compact", label: tr("Compact") },
    { id: "standard", label: tr("Standard") },
    { id: "relaxed", label: tr("Relaxed") },
  ]
  const tabOptions: ReadonlyArray<{ id: ReaderDefaultTab; label: string }> = [
    { id: "transcript", label: tr("Transcript") },
    { id: "summary", label: tr("Summary") },
  ]

  const currentCustomFont = value.customFont || recommended[0] || others[0] || "PingFang SC"
  const customFontInList = recommended.includes(currentCustomFont) || others.includes(currentCustomFont)

  return <section className="settings-card" aria-labelledby="settings-reading-heading">
    <header className="settings-card-header">
      <h2 id="settings-reading-heading">{tr("Reading & typography")}</h2>
      <div className="settings-card-header-actions">
        {saveStatus?.text && (
          <span className="settings-auto-save" role="status" data-state={saveStatus.saved ? "saved" : undefined}>
            {saveStatus.text}
          </span>
        )}
        <button className="text-button" type="button" disabled={disabled || (isDefault && draftFontSize === undefined)}
          onClick={resetDefaults}>
          <RotateCcw size={13} aria-hidden="true" />{tr("Reset defaults")}
        </button>
      </div>
    </header>
    <div className="settings-card-body">
      <div className="reading-preview-card" data-preview-theme={effectiveTheme} data-preview-width={value.lineWidth} aria-label={tr("Typography preview")}>
        <div className="reading-preview-inner" lang={locale()}
          style={{ fontFamily: previewFont, "--preview-para-gap": paragraphGaps[value.lineSpacing] } as CSSProperties}>
          <div className={`reading-preview-hero${value.showCover ? " has-cover" : ""}`}>
            {value.showCover && <span className="reading-preview-cover" aria-hidden="true" />}
            <span className="reading-preview-title">{tr("Reading preview")}</span>
          </div>
          <p className="reading-preview-sample" style={{
            fontSize: `${fontSize}px`,
            lineHeight: lineHeightValues[value.lineSpacing],
          }}>
            {tr("Archives store pure JSON data. Reading in the app, opening in a browser, and exporting HTML all render on demand with these preferences. ")}
            <strong className={value.showHighlights ? "reading-preview-highlight" : "reading-preview-plain"}>
              {tr("Highlighted quotes appear emphasized like this.")}
            </strong>
          </p>
          <p className="reading-preview-sample" style={{
            fontSize: `${fontSize}px`,
            lineHeight: lineHeightValues[value.lineSpacing],
          }}>
            {tr("Adjust the line spacing to give each paragraph more or less room. Your reading preferences apply to the entire article.")}
          </p>
        </div>
      </div>

      <div className="settings-field">
        <span className="settings-label" id="reading-theme-label">{tr("Reader theme")}</span>
        <div className="settings-field-control">
          <div className="settings-segmented reading-segmented-wide" role="radiogroup" aria-labelledby="reading-theme-label" id="reading-theme">
            {themeOptions.map(option => {
              const selected = value.theme === option.id
              return <label key={option.id} className={[selected ? "is-selected" : "", disabled ? "is-disabled" : ""].filter(Boolean).join(" ")}>
                <input type="radio" name="reading-theme" value={option.id} checked={selected} disabled={disabled}
                  onChange={() => patch({ theme: option.id })} />
                <span>{option.label}</span>
              </label>
            })}
          </div>
        </div>
      </div>

      <div className="settings-field">
        <span className="settings-label" id="reading-font-label">{tr("Body font")}</span>
        <div className="settings-field-control">
          <div className="settings-segmented" role="radiogroup" aria-labelledby="reading-font-label" id="reading-font-family">
            {fontOptions.map(option => {
              const selected = value.fontFamily === option.id
              return <label key={option.id} className={[selected ? "is-selected" : "", disabled ? "is-disabled" : ""].filter(Boolean).join(" ")}>
                <input type="radio" name="reading-font-family" value={option.id} checked={selected} disabled={disabled}
                  onChange={() => patch({ fontFamily: option.id })} />
                <span>{option.label}</span>
              </label>
            })}
          </div>
        </div>
      </div>

      {value.fontFamily === "custom" && (
        <label className="settings-field">
          <span className="settings-label">{tr("System font")}</span>
          <span className="settings-select settings-field-control">
            <select id="reading-custom-font" value={currentCustomFont} disabled={disabled}
              onChange={event => patch({ fontFamily: "custom", customFont: event.target.value })}>
              {!customFontInList && <option value={currentCustomFont}>{currentCustomFont}</option>}
              {recommended.length > 0 && <optgroup label={tr("Recommended reading fonts")}>
                {recommended.map(font => <option key={`rec-${font}`} value={font}>{font}</option>)}
              </optgroup>}
              {others.length > 0 && <optgroup label={tr("All installed fonts")}>
                {others.map(font => <option key={font} value={font}>{font}</option>)}
              </optgroup>}
            </select>
            <ChevronDown size={15} aria-hidden="true" />
          </span>
          <small className="settings-field-hint">
            {fontsLoaded
              ? (isMacPlatform()
                ? tr("Uses fonts installed on this Mac offline. Exported HTML falls back cleanly to system fonts on devices without the chosen font.")
                : tr("Uses fonts installed on this computer offline. Exported HTML uses system fonts on devices without the chosen font."))
              : tr("Loading installed fonts…")}
          </small>
        </label>
      )}

      <div className="settings-field">
        <span className="settings-label" id="reading-size-label">{tr("Font size")}</span>
        <div className="settings-field-control reading-size-row" role="group" aria-labelledby="reading-size-label">
          <button className="secondary reading-size-step" type="button"
            disabled={disabled || fontSize <= minReaderFontSize}
            aria-label={tr("Decrease font size")}
            onClick={() => changeFontSize(fontSize - 1, true)}>A−</button>
          <input className="reading-size-slider" type="range" min={minReaderFontSize} max={maxReaderFontSize} step={1}
            value={fontSize} disabled={disabled} aria-label={tr("Font size")}
            onChange={event => changeFontSize(Number(event.target.value))}
            onPointerUp={flushFontSize} onPointerCancel={flushFontSize} onKeyUp={flushFontSize} onBlur={flushFontSize} />
          <button className="secondary reading-size-step" type="button"
            disabled={disabled || fontSize >= maxReaderFontSize}
            aria-label={tr("Increase font size")}
            onClick={() => changeFontSize(fontSize + 1, true)}>A+</button>
          <span className="reading-size-value" aria-live="polite">{fontSize} px</span>
        </div>
      </div>

      <div className="settings-field">
        <span className="settings-label" id="reading-width-label">{tr("Line width")}</span>
        <div className="settings-field-control">
          <div className="settings-segmented" role="radiogroup" aria-labelledby="reading-width-label" id="reading-line-width">
            {widthOptions.map(option => {
              const selected = value.lineWidth === option.id
              return <label key={option.id} className={[selected ? "is-selected" : "", disabled ? "is-disabled" : ""].filter(Boolean).join(" ")}>
                <input type="radio" name="reading-line-width" value={option.id} checked={selected} disabled={disabled}
                  onChange={() => patch({ lineWidth: option.id })} />
                <span>{option.label}</span>
              </label>
            })}
          </div>
        </div>
      </div>

      <div className="settings-field">
        <span className="settings-label" id="reading-spacing-label">{tr("Line spacing")}</span>
        <div className="settings-field-control">
          <div className="settings-segmented" role="radiogroup" aria-labelledby="reading-spacing-label" id="reading-line-spacing">
            {spacingOptions.map(option => {
              const selected = value.lineSpacing === option.id
              return <label key={option.id} className={[selected ? "is-selected" : "", disabled ? "is-disabled" : ""].filter(Boolean).join(" ")}>
                <input type="radio" name="reading-line-spacing" value={option.id} checked={selected} disabled={disabled}
                  onChange={() => patch({ lineSpacing: option.id })} />
                <span>{option.label}</span>
              </label>
            })}
          </div>
        </div>
      </div>

      <div className="settings-field">
        <span className="settings-label" id="reading-tab-label">{tr("Default tab")}</span>
        <div className="settings-field-control">
          <div className="settings-segmented" role="radiogroup" aria-labelledby="reading-tab-label" id="reading-default-tab">
            {tabOptions.map(option => {
              const selected = value.defaultTab === option.id
              return <label key={option.id} className={[selected ? "is-selected" : "", disabled ? "is-disabled" : ""].filter(Boolean).join(" ")}>
                <input type="radio" name="reading-default-tab" value={option.id} checked={selected} disabled={disabled}
                  onChange={() => patch({ defaultTab: option.id })} />
                <span>{option.label}</span>
              </label>
            })}
          </div>
        </div>
        <small className="settings-field-hint">{tr("Applies the first time you open an unread article. Articles with saved progress still resume where you left off.")}</small>
      </div>

      <label className="settings-field reading-toggle-field">
        <span className="settings-label">{tr("Article cover")}</span>
        <div className="settings-field-control reading-toggle-control">
          <input className="settings-toggle" id="reading-show-cover" type="checkbox" checked={value.showCover} disabled={disabled}
            onChange={event => patch({ showCover: event.target.checked })} />
          <span>{tr("Show the source cover beside the article title")}</span>
        </div>
      </label>

      <label className="settings-field reading-toggle-field">
        <span className="settings-label">{tr("Body highlights")}</span>
        <div className="settings-field-control reading-toggle-control">
          <input className="settings-toggle" id="reading-show-highlights" type="checkbox" checked={value.showHighlights} disabled={disabled}
            onChange={event => patch({ showHighlights: event.target.checked })} />
          <span>{tr("Show bold and red emphasis markers in the transcript")}</span>
        </div>
      </label>

      {error && <p className="error-line" role="alert">{error}</p>}
    </div>
  </section>
}
