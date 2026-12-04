import { Schema } from "effect"

/**
 * What the dashboard, webhooks and alerts say about a phone. Android freezes
 * Simline in the background on many phones, so a dropped socket is normal: the server wakes
 * the phone over FCM when there is work. Only a phone that doesn't answer is a problem.
 *
 * - `connected`: the live link is open.
 * - `asleep`: not connected, but it can be woken (FCM token registered) and hasn't failed to
 *   answer yet. Texts still go out: a send wakes it.
 * - `unreachable`: a wake went unanswered for {@link WAKE_ANSWER_MS}, or check-ins keep going
 *   unanswered ({@link CHECKIN_FAILURES_UNREACHABLE} in a row), or it can't be woken at all
 *   (no FCM token) and has been disconnected for {@link NO_PUSH_UNREACHABLE_MS}.
 * - `update_required`: the app is below the minimum supported version. The server
 *   refuses it (`updateRequired`, close 4003): no sends, no wakes, until it is updated.
 * - `unpaired`: the device was unpaired.
 */
export const Presence = Schema.Literals(["connected", "asleep", "unreachable", "update_required", "unpaired"])
export type Presence = typeof Presence.Type

/** A wake (or check-in) that got no `hello` within this long counts as unanswered. */
export const WAKE_ANSWER_MS = 5 * 60_000
/** A phone without an FCM token can't be woken: unreachable after this long disconnected. */
export const NO_PUSH_UNREACHABLE_MS = 10 * 60_000
/**
 * Check-ins are normal priority, which Android may hold back until the next Doze maintenance
 * window, so one late answer proves nothing. Two unanswered in a row (30 + 60 minutes apart
 * at the default interval) does.
 */
export const CHECKIN_FAILURES_UNREACHABLE = 2

export interface PresenceInput {
  readonly now: number
  readonly unpaired: boolean
  /** The app's last `hello` was refused as below the minimum version, and still would be. */
  readonly updateRequired: boolean
  /** A socket is open. */
  readonly connected: boolean
  readonly fcmRegistered: boolean
  /** When the last socket closed; null if it never connected. */
  readonly disconnectedAt: number | null
  /** First high-priority wake sent since the last `hello` (null: none, or answered). */
  readonly wakeUnansweredSince: number | null
  /** Check-ins in a row that got no `hello` within {@link WAKE_ANSWER_MS}. */
  readonly checkinFailures: number
}

/** Pure: the presence for a snapshot of the session's state. */
export const derivePresence = (i: PresenceInput): Presence => {
  if (i.unpaired) return "unpaired"
  if (i.updateRequired) return "update_required"
  if (i.connected) return "connected"
  if (i.wakeUnansweredSince !== null && i.now - i.wakeUnansweredSince >= WAKE_ANSWER_MS) return "unreachable"
  if (i.checkinFailures >= CHECKIN_FAILURES_UNREACHABLE) return "unreachable"
  if (!i.fcmRegistered && (i.disconnectedAt === null || i.now - i.disconnectedAt >= NO_PUSH_UNREACHABLE_MS)) return "unreachable"
  return "asleep"
}

/**
 * When the phone turns unreachable if nothing else happens (no hello, no token change), so
 * the DO alarm can report it on time. Null when no timer runs (connected, or nothing pending).
 * Check-in failures are settled by their own alarm.
 */
export const unreachableAt = (i: PresenceInput): number | null => {
  if (i.unpaired || i.updateRequired || i.connected) return null
  const at: Array<number> = []
  if (i.wakeUnansweredSince !== null) at.push(i.wakeUnansweredSince + WAKE_ANSWER_MS)
  if (!i.fcmRegistered && i.disconnectedAt !== null) at.push(i.disconnectedAt + NO_PUSH_UNREACHABLE_MS)
  return at.length === 0 ? null : Math.min(...at)
}
