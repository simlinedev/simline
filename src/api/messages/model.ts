import { Effect, Schema } from "effect"
import { BadRequest } from "../auth/errors.js"
import { MessageLifecycleState } from "../device/events.js"

/**
 * The REST API's message resources. Outbound messages move through the device lifecycle
 * (docs/protocol.md "Message lifecycle"); inbound ones are always `received`.
 */
export const MessageStatus = Schema.Literals(["queued", "dispatched", "accepted", "sent", "delivered", "failed", "received"])
export type MessageStatus = typeof MessageStatus.Type

export const Direction = Schema.Literals(["outbound", "inbound"])
export type Direction = typeof Direction.Type

/**
 * How a message travels. Outbound: what was asked for (`sms_or_imessage`: Simline for Mac sends
 * SMS first, then iMessage if the SMS fails); inbound: what it arrived as.
 */
export const MessageChannel = Schema.Literals(["sms", "imessage", "sms_or_imessage"])
export type MessageChannel = typeof MessageChannel.Type

export const Message = Schema.Struct({
  id: Schema.String,
  direction: Direction,
  status: MessageStatus,
  /**
   * True once `status` will not change: `delivered`, `failed`, `received`, or `sent` from a
   * device without delivery reports (an iPhone through Simline for Mac).
   */
  finalStatus: Schema.Boolean,
  channel: MessageChannel,
  /** The other party: E.164 for outbound, E.164 or an alphanumeric sender for inbound. */
  contact: Schema.String,
  body: Schema.String,
  deviceId: Schema.NullOr(Schema.String),
  simSlot: Schema.NullOr(Schema.Number),
  parts: Schema.NullOr(Schema.Number),
  attempt: Schema.Number,
  errorCode: Schema.NullOr(Schema.String),
  idempotencyKey: Schema.NullOr(Schema.String),
  apiKeyId: Schema.NullOr(Schema.String),
  userId: Schema.NullOr(Schema.String),
  agentId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  sentAt: Schema.NullOr(Schema.String),
  deliveredAt: Schema.NullOr(Schema.String),
  readAt: Schema.NullOr(Schema.String)
})
export type Message = typeof Message.Type

export const MessageTimelineEntry = Schema.Struct({
  state: Schema.String,
  attempt: Schema.Number,
  at: Schema.String,
  errorCode: Schema.optionalKey(Schema.String),
  parts: Schema.optionalKey(Schema.Number)
})
export type MessageTimelineEntry = typeof MessageTimelineEntry.Type

export const Conversation = Schema.Struct({
  contact: Schema.String,
  unreadCount: Schema.Number,
  lastMessageAt: Schema.String,
  lastMessage: Message,
  /** Device and SIM of the last message: where a reply goes by default. */
  lastDeviceId: Schema.NullOr(Schema.String),
  lastSimSlot: Schema.NullOr(Schema.Number)
})
export type Conversation = typeof Conversation.Type

/**
 * Forward order of outbound states. `delivered` and `failed` are both final. A status never
 * moves backwards (a late `sent` after `delivered` is ignored), with one exception the DO
 * makes too: a message the server expired (`EXPIRED`) that the phone then reports sent or
 * delivered — the SMS really left the phone. A higher `attempt` always wins.
 */
export const STATUS_RANK: Record<MessageLifecycleState, number> = {
  queued: 0,
  dispatched: 1,
  accepted: 2,
  sent: 3,
  delivered: 4,
  failed: 4
}

export const EXPIRED = "EXPIRED"

/**
 * `Message.finalStatus`. `deliveryReports` is false for devices that never report `delivered`
 * (Simline for Mac): for their messages `sent` is the end of the line.
 */
export const isFinalStatus = (status: MessageStatus, deliveryReports: boolean): boolean =>
  status === "delivered" || status === "failed" || status === "received" || (status === "sent" && !deliveryReports)

/** Pure version of the consumer's SQL guard; used by unit tests and documentation. */
export const isForward = (
  current: { readonly status: MessageLifecycleState; readonly attempt: number; readonly errorCode: string | null },
  next: { readonly state: MessageLifecycleState; readonly attempt: number }
): boolean => {
  if (next.attempt !== current.attempt) return next.attempt > current.attempt
  if (STATUS_RANK[next.state] > STATUS_RANK[current.status]) return true
  return current.status === "failed" && current.errorCode === EXPIRED && (next.state === "sent" || next.state === "delivered")
}

/** SQL for `STATUS_RANK` over an expression. */
export const rankSql = (expr: string) =>
  `(CASE ${expr} WHEN 'queued' THEN 0 WHEN 'dispatched' THEN 1 WHEN 'accepted' THEN 2 WHEN 'sent' THEN 3 ELSE 4 END)`

// ── Cursors ────────────────────────────────────────────────────────────────

/** Opaque keyset cursor: `(sort time, tiebreak id)` of the last row returned. */
export interface Cursor {
  readonly at: number
  readonly key: string
}

const CursorJson = Schema.fromJsonString(Schema.Tuple([Schema.Number, Schema.String]))

const toBase64Url = (s: string) => {
  let binary = ""
  for (const b of new TextEncoder().encode(s)) binary += String.fromCharCode(b)
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}
const fromBase64Url = (s: string) =>
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
    Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0))
  )

export const encodeCursor = (cursor: Cursor): string => toBase64Url(JSON.stringify([cursor.at, cursor.key]))

export const decodeCursor = (value: string | null): Effect.Effect<Cursor | null, BadRequest> => {
  if (value === null || value === "") return Effect.succeed(null)
  return Effect.try({ try: () => fromBase64Url(value), catch: () => new BadRequest({ reason: "invalid cursor" }) }).pipe(
    Effect.flatMap((json) =>
      Schema.decodeUnknownEffect(CursorJson)(json).pipe(Effect.mapError(() => new BadRequest({ reason: "invalid cursor" })))
    ),
    Effect.map(([at, key]) => ({ at, key }))
  )
}

export const DEFAULT_PAGE_SIZE = 50
export const MAX_PAGE_SIZE = 100

export const pageSize = (value: string | null): Effect.Effect<number, BadRequest> => {
  if (value === null) return Effect.succeed(DEFAULT_PAGE_SIZE)
  const n = Number(value)
  return Number.isInteger(n) && n >= 1 && n <= MAX_PAGE_SIZE
    ? Effect.succeed(n)
    : Effect.fail(new BadRequest({ reason: `limit must be an integer from 1 to ${MAX_PAGE_SIZE}` }))
}

const hex = (bytes: ArrayBuffer | Uint8Array) =>
  Array.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("")

/** `msg_` + 32 hex chars. Alphanumeric, as the device protocol's `MessageId` requires. */
export const newMessageId = (): string => `msg_${hex(crypto.getRandomValues(new Uint8Array(16)))}`

/** Deterministic id for an inbound text, so redelivered events map to the same row. */
export const inboundMessageId = async (deviceId: string, localId: string): Promise<string> =>
  `msg_${hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${deviceId}\n${localId}`))).slice(0, 32)}`
