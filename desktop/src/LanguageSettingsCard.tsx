import { ChevronDown, Monitor, Moon, Sun } from "lucide-react"
import { localeName, locales, pageLocales, resolveLocale, tr, type InterfaceLanguage, type LanguageSettings, type PageLanguage } from "./language.ts"
import type { ThemeMode } from "./themeState"

export function LanguageSettingsCard({ value, onChange, theme, onThemeChange, disabled = false, error, saveStatus }: {
  value: LanguageSettings
  onChange: (value: LanguageSettings) => void
  theme: ThemeMode
  onThemeChange: (theme: ThemeMode) => void
  disabled?: boolean
  error: string
  saveStatus?: { text: string; saved: boolean }
}) {
  const system = localeName(resolveLocale("system"))
  const themeOptions: ReadonlyArray<{ id: ThemeMode; label: string; icon: typeof Monitor }> = [
    { id: "system", label: tr("System default"), icon: Monitor },
    { id: "light", label: tr("Light"), icon: Sun },
    { id: "dark", label: tr("Dark"), icon: Moon },
  ]
  return <section className="settings-card" aria-labelledby="settings-language-heading">
    <header className="settings-card-header">
      <h2 id="settings-language-heading">{tr("Language and appearance")}</h2>
      {saveStatus?.text && (
        <span className="settings-auto-save" role="status" data-state={saveStatus.saved ? "saved" : undefined}>
          {saveStatus.text}
        </span>
      )}
    </header>
    <div className="settings-card-body">
      <div className="settings-field">
        <span className="settings-label" id="settings-theme-label">{tr("Appearance")}</span>
        <div className="settings-field-control">
          <div className="settings-segmented" role="radiogroup" aria-labelledby="settings-theme-label" id="settings-theme-mode">
            {themeOptions.map(option => {
              const Icon = option.icon
              const selected = theme === option.id
              return (
                <label key={option.id} className={[selected ? "is-selected" : "", disabled ? "is-disabled" : ""].filter(Boolean).join(" ")}>
                  <input type="radio" name="settings-theme" value={option.id} checked={selected} disabled={disabled}
                    onChange={() => onThemeChange(option.id)} />
                  <Icon size={14} aria-hidden="true" />
                  <span>{option.label}</span>
                </label>
              )
            })}
          </div>
        </div>
      </div>
      <label className="settings-field">
        <span className="settings-label">{tr("Interface language")}</span>
        <span className="settings-select settings-field-control">
          <select value={value.interfaceLanguage} disabled={disabled}
            onChange={event => onChange({ ...value, interfaceLanguage: event.target.value as InterfaceLanguage })}>
            <option value="system">{tr("System default ({0})", system)}</option>
            {locales.map(code => <option key={code} value={code} lang={code}>{localeName(code)}</option>)}
          </select>
          <ChevronDown size={15} aria-hidden="true" />
        </span>
      </label>
      <label className="settings-field">
        <span className="settings-label">{tr("Generated page language")}</span>
        <span className="settings-select settings-field-control">
          <select value={value.pageLanguage} disabled={disabled}
            onChange={event => onChange({ ...value, pageLanguage: event.target.value as PageLanguage })}>
            <option value="original">{tr("Original subtitle language")}</option>
            {pageLocales.map(code => <option key={code} value={code} lang={code}>{localeName(code)}</option>)}
          </select>
          <ChevronDown size={15} aria-hidden="true" />
        </span>
      </label>
      {error && <p className="error-line" role="alert">{error}</p>}
    </div>
  </section>
}
