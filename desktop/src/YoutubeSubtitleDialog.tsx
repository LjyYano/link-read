import { useId } from "react"
import { AudioLines, FileUp, KeyRound, X } from "lucide-react"
import { useArticleDialog } from "./articleDialog"
import { localizedDetail, tr } from "./language"
import type { YoutubeSubtitlePrompt } from "./youtubeGuidance"
import "./article-dialog.css"

export function YoutubeSubtitleDialog({
  prompt,
  onConfigureCookies,
  onConfigureAsr,
  onImportSubtitles,
  onClose,
}: {
  prompt: YoutubeSubtitlePrompt
  onConfigureCookies: () => void
  onConfigureAsr: () => void
  onImportSubtitles: () => void
  onClose: () => void
}) {
  const id = useId()
  const dialog = useArticleDialog()
  const isAsrOffer = prompt.kind === "offer_asr"
  const title = prompt.kind === "configure_cookies"
    ? tr("Configure YouTube cookies in Settings")
    : prompt.kind === "fix_cookies"
    ? tr("YouTube cookie verification failed")
    : tr("No downloadable YouTube subtitles found")
  const body = prompt.kind === "configure_cookies"
    ? tr("LinkRead prioritizes downloading YouTube subtitles first. YouTube cookies are not configured yet, so subtitles could not be retrieved. Choose a signed-in browser or cookies.txt in Settings first; if subtitles still aren't available afterward, speech recognition will be offered.")
    : prompt.kind === "fix_cookies"
    ? tr("The configured YouTube cookies could not be read or are no longer valid. Check browser permissions, make sure you are signed in to YouTube, or reselect cookies.txt in Settings.")
    : tr("Your configured YouTube cookies were used, and no downloadable subtitles were found for this video. You can now enable speech recognition in Settings or import a local subtitle file.")

  return <dialog ref={dialog} className="article-dialog" aria-labelledby={`${id}-title`}
    onCancel={event => { event.preventDefault(); event.stopPropagation(); onClose() }}
    onKeyDown={event => {
      if (event.key === "Escape") {
        event.stopPropagation()
        if (event.repeat || event.nativeEvent.isComposing) event.preventDefault()
      }
    }}>
    <header>
      <h2 id={`${id}-title`}>{title}</h2>
      <button className="icon-button" type="button" aria-label={tr("Close")} onClick={onClose}>
        <X size={18} aria-hidden="true" />
      </button>
    </header>
    <div className="article-dialog-body">
      <p className="article-dialog-subtitle">{body}</p>
      {prompt.detail && <p className="article-source-feedback" role="status">
        {localizedDetail(prompt.detail, title)}
      </p>}
    </div>
    <footer>
      <button type="button" className="secondary" onClick={onClose}>{tr("Not now")}</button>
      <button type="button" className="secondary" onClick={onImportSubtitles}>
        <FileUp size={14} aria-hidden="true" />{tr("Import subtitles")}
      </button>
      {isAsrOffer ? (
        <button type="button" className="primary" onClick={onConfigureAsr}>
          <AudioLines size={14} aria-hidden="true" />{tr("Set up transcription")}
        </button>
      ) : (
        <button type="button" className="primary" onClick={onConfigureCookies}>
          <KeyRound size={14} aria-hidden="true" />{tr("Configure cookies in Settings")}
        </button>
      )}
    </footer>
  </dialog>
}
