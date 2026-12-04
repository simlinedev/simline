import type { ReactNode } from "react"
import { Dialog } from "./Dialog"
import { ErrorAlert } from "./ErrorAlert"

/** "Are you sure?" for destructive actions. Stays open on failure and shows why. */
export const ConfirmDialog = ({
  title,
  children,
  confirmLabel,
  pendingLabel,
  pending,
  error,
  errorOverrides,
  confirmDisabled = false,
  onConfirm,
  onClose
}: {
  readonly title: string
  readonly children: ReactNode
  readonly confirmLabel: string
  readonly pendingLabel: string
  readonly pending: boolean
  readonly error: unknown
  readonly errorOverrides?: Readonly<Record<string, string>>
  readonly confirmDisabled?: boolean
  readonly onConfirm: () => void
  readonly onClose: () => void
}) => (
  <Dialog
    title={title}
    size="sm"
    onClose={onClose}
    footer={
      <>
        <button type="button" className="btn btn-secondary" onClick={onClose}>
          Cancel
        </button>
        <button type="button" className="btn btn-danger" onClick={onConfirm} disabled={pending || confirmDisabled}>
          {pending ? pendingLabel : confirmLabel}
        </button>
      </>
    }
  >
    <div className="stack-lg">
      {children}
      {error ? <ErrorAlert error={error} {...(errorOverrides ? { overrides: errorOverrides } : {})} /> : null}
    </div>
  </Dialog>
)
