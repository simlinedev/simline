import { CircleAlert } from "lucide-react"
import { isApiError } from "../api/client"

/**
 * Human wording for an API failure. `overrides` maps API error codes (or `status:404`
 * style keys) to copy that fits the action the person just tried.
 */
export const describeError = (error: unknown, overrides: Readonly<Record<string, string>> = {}): string => {
  if (!isApiError(error)) return "Something went wrong. Try again."
  const byStatus = overrides[`status:${error.status}`]
  const byCode = overrides[error.code]
  if (byCode) return byCode
  if (byStatus) return byStatus
  switch (error.code) {
    case "not_configured":
      return "This isn't set up on the server yet. Try again later."
    case "rate_limited":
      return "Too many attempts. Wait a few minutes and try again."
    case "unauthorized":
      return "Your session ended. Sign in again."
    case "network":
    case "invalid_response":
      return error.message
    default:
      return sentence(error.message) || "Something went wrong. Try again."
  }
}

/** "a workspace needs at least one owner" → "A workspace needs at least one owner." */
const sentence = (text: string) => {
  const trimmed = text.trim()
  if (!trimmed) return ""
  const capitalised = trimmed.charAt(0).toUpperCase() + trimmed.slice(1)
  return /[.!?]$/.test(capitalised) ? capitalised : `${capitalised}.`
}

export const ErrorAlert = ({
  error,
  overrides
}: {
  readonly error: unknown
  readonly overrides?: Readonly<Record<string, string>>
}) => (
  <div className="alert" role="alert">
    <CircleAlert size={16} aria-hidden />
    <span>{describeError(error, overrides)}</span>
  </div>
)
