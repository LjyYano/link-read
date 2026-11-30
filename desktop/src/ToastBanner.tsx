import { CircleAlert, CircleCheck, X } from "lucide-react"
import type { Article } from "./api"
import { tr } from "./language.ts"

export function ToastBanner({
  readyArticle,
  extraCompletedCount,
  notice,
  onOpenArticle,
  onDismissCompleted,
  onDismissNotice,
}: {
  readyArticle?: Article
  extraCompletedCount: number
  notice?: string
  onOpenArticle: (article: Article) => void
  onDismissCompleted: () => void
  onDismissNotice: () => void
}) {
  if (!readyArticle && !notice) return null

  return (
    <div className="toast-stack">
      {notice && (
        <div className="completion-toast completion-toast-error" role="alert">
          <CircleAlert size={18} aria-hidden="true" />
          <div className="completion-toast-content">
            <span>{notice}</span>
          </div>
          <button
            className="icon-button"
            type="button"
            aria-label={tr("Dismiss notice")}
            onClick={onDismissNotice}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      )}
      {readyArticle && (
        <div className="completion-toast" role="status" aria-live="polite">
          <CircleCheck size={18} aria-hidden="true" />
          <div className="completion-toast-content">
            <strong>{tr("Article ready")}</strong>
            <span>
              {readyArticle.title}
              {extraCompletedCount > 0 ? tr(" · {0} more completed", extraCompletedCount) : ""}
            </span>
          </div>
          <button className="text-button" type="button" onClick={() => onOpenArticle(readyArticle)}>
            {tr("Open article")}
          </button>
          <button
            className="icon-button"
            type="button"
            aria-label={tr("Dismiss completion notice")}
            onClick={onDismissCompleted}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  )
}
