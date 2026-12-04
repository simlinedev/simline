import { X } from "lucide-react"
import { type ReactNode, useEffect, useId, useRef } from "react"

/**
 * A native modal `<dialog>` (focus trap, Escape, top layer). Mount it to open it; it calls
 * `onClose` on Escape, the close button or a backdrop click, and gives focus back to
 * whatever had it before.
 */
export const Dialog = ({
  title,
  description,
  onClose,
  children,
  footer,
  size = "md"
}: {
  readonly title: string
  readonly description?: ReactNode
  readonly onClose: () => void
  readonly children: ReactNode
  readonly footer?: ReactNode
  readonly size?: "sm" | "md"
}) => {
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const descriptionId = useId()

  useEffect(() => {
    const dialog = ref.current
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (dialog && !dialog.open) dialog.showModal()
    return () => previous?.focus()
  }, [])

  return (
    <dialog
      ref={ref}
      className={size === "sm" ? "dialog dialog-sm" : "dialog"}
      aria-labelledby={titleId}
      {...(description ? { "aria-describedby": descriptionId } : {})}
      onCancel={(e) => {
        e.preventDefault()
        onClose()
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="dialog-head">
        <div>
          <h2 id={titleId} className="dialog-title">
            {title}
          </h2>
          {description ? (
            <p id={descriptionId} className="muted">
              {description}
            </p>
          ) : null}
        </div>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
          <X size={18} aria-hidden />
        </button>
      </div>
      <div className="dialog-body">{children}</div>
      {footer ? <div className="dialog-foot">{footer}</div> : null}
    </dialog>
  )
}
