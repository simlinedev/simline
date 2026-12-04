import type { Message } from "../../api/messages"

/** Short, human reason for a failure code from the phone or the server. */
export const failureReason = (code: string | null): string => {
  if (!code) return "Not sent"
  const known: Record<string, string> = {
    RESULT_ERROR_NO_SERVICE: "No signal",
    RESULT_ERROR_RADIO_OFF: "Phone radio off",
    RESULT_ERROR_GENERIC_FAILURE: "Carrier error",
    RESULT_ERROR_NULL_PDU: "Couldn't encode",
    RESULT_ERROR_LIMIT_EXCEEDED: "Phone's SMS limit reached",
    RESULT_ERROR_SHORT_CODE_NOT_ALLOWED: "Short code blocked",
    RESULT_ERROR_SHORT_CODE_NEVER_ALLOWED: "Short code blocked",
    RESULT_ERROR_UNKNOWN: "Unknown phone error",
    SIM_DISABLED: "SIM sending off",
    SIM_UNAVAILABLE: "SIM not available",
    EXPIRED: "Expired before sending",
    DISPATCH_FAILED: "Phone unreachable",
    DELIVERY_FAILED: "Not delivered",
    CANCELLED: "Cancelled",
    BODY_TOO_LONG: "Too long",
    EMPTY_BODY: "Empty message",
    RADIO_RESULT_TIMEOUT: "Phone didn't confirm",
    RADIO_RESULT_LOST: "Phone didn't confirm"
  }
  const hit = known[code]
  if (hit) return hit
  if (code.startsWith("RESULT_ERROR_") || code.startsWith("RADIO_EXCEPTION_")) return "Phone error"
  if (code.startsWith("TP_STATUS_")) return "Not delivered"
  const words = code.toLowerCase().replace(/_/g, " ")
  return words.charAt(0).toUpperCase() + words.slice(1)
}

/** Label for each state of the timeline (and the status line). */
export const stateLabel: Record<string, string> = {
  queued: "Queued",
  dispatched: "Sent to phone",
  accepted: "Phone is sending",
  sent: "Sent",
  delivered: "Delivered",
  failed: "Failed",
  received: "Received"
}

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" })
const weekdayFormat = new Intl.DateTimeFormat(undefined, { weekday: "short" })
const weekdayLongFormat = new Intl.DateTimeFormat(undefined, { weekday: "long" })
const shortDateFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" })
const longDateFormat = new Intl.DateTimeFormat(undefined, { month: "long", day: "numeric", year: "numeric" })
const fullFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" })

export const formatTime = (iso: string) => timeFormat.format(new Date(iso))
const secondsFormat = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" })
/** "9:02:14 AM": steps of a status timeline are seconds apart. */
export const formatTimeExact = (iso: string) => secondsFormat.format(new Date(iso))
export const formatFull = (iso: string) => fullFormat.format(new Date(iso))

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
const daysAgo = (iso: string, now: Date) => Math.round((startOfDay(now) - startOfDay(new Date(iso))) / 86_400_000)

/** Conversation list: "9:52", "Yesterday", "Mon", "Nov 3". */
export const formatListTime = (iso: string, now = new Date()) => {
  const days = daysAgo(iso, now)
  if (days <= 0) return formatTime(iso)
  if (days === 1) return "Yesterday"
  if (days < 7) return weekdayFormat.format(new Date(iso))
  return shortDateFormat.format(new Date(iso))
}

/** Day separator: "Today", "Yesterday", "Monday", "November 3, 2026". */
export const formatDay = (iso: string, now = new Date()) => {
  const days = daysAgo(iso, now)
  if (days <= 0) return "Today"
  if (days === 1) return "Yesterday"
  if (days < 7) return weekdayLongFormat.format(new Date(iso))
  return longDateFormat.format(new Date(iso))
}

export const dayKey = (iso: string) => startOfDay(new Date(iso))

export type StatusTone = "pending" | "sent" | "delivered" | "failed" | "received"

export interface StatusSummary {
  readonly tone: StatusTone
  /** "Delivered 10:42", "Failed · No signal", "Queued · phone offline". */
  readonly text: string
  /** The status won't change: delivered, failed, or Sent from an iPhone (no delivery reports). */
  readonly final: boolean
}

/** Sent from an iPhone through Simline for Mac: no delivery report will ever come. */
export const isFinalSent = (m: Pick<Message, "status" | "finalStatus">) => m.status === "sent" && m.finalStatus === true

/** The status won't change any more (stop polling). Older APIs don't send `finalStatus`. */
export const isSettled = (m: Pick<Message, "status" | "finalStatus">) =>
  m.finalStatus === true || m.status === "delivered" || m.status === "failed" || m.status === "received"

/** One line under a bubble. `deviceOnline` false adds "phone offline" to waiting states. */
export const statusSummary = (m: Message, deviceOnline: boolean | null): StatusSummary => {
  if (m.direction === "inbound") return { tone: "received", text: formatTime(m.createdAt), final: true }
  switch (m.status) {
    case "delivered":
      return { tone: "delivered", text: `Delivered ${formatTime(m.deliveredAt ?? m.updatedAt)}`, final: true }
    case "sent":
      return { tone: "sent", text: `Sent ${formatTime(m.sentAt ?? m.updatedAt)}`, final: isFinalSent(m) }
    case "failed":
      return { tone: "failed", text: `Failed · ${failureReason(m.errorCode)}`, final: true }
    default: {
      const label = stateLabel[m.status] ?? "Queued"
      return { tone: "pending", text: deviceOnline === false ? `${label} · phone offline` : label, final: false }
    }
  }
}
