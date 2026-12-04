import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { Db, type SqlParam, sql, type Statement } from "../auth/Db.js"
import type { DbError } from "../auth/errors.js"
import type { MessageLifecycleState } from "../device/events.js"
import {
  type Conversation,
  type Cursor,
  Direction,
  type Message,
  MessageStatus,
  type MessageTimelineEntry,
  isFinalStatus,
  MessageChannel,
  rankSql
} from "./model.js"

/** Tables: `messages`, `message_events`, `conversations` (migrations/0002_messages.sql). */

const MessageRow = Schema.Struct({
  id: Schema.String,
  workspace_id: Schema.String,
  device_id: Schema.NullOr(Schema.String),
  sim_slot: Schema.NullOr(Schema.Number),
  direction: Direction,
  contact: Schema.String,
  body: Schema.String,
  status: MessageStatus,
  error_code: Schema.NullOr(Schema.String),
  parts: Schema.NullOr(Schema.Number),
  attempt: Schema.Number,
  api_key_id: Schema.NullOr(Schema.String),
  agent_id: Schema.NullOr(Schema.String),
  user_id: Schema.NullOr(Schema.String),
  idempotency_key: Schema.NullOr(Schema.String),
  read_at: Schema.NullOr(Schema.Number),
  created_at: Schema.Number,
  updated_at: Schema.Number,
  sent_at: Schema.NullOr(Schema.Number),
  delivered_at: Schema.NullOr(Schema.Number),
  channel: MessageChannel,
  delivery_reports: Schema.Number
})
type MessageRow = typeof MessageRow.Type

const COLUMNS = `id, workspace_id, device_id, sim_slot, direction, contact, body, status, error_code, parts, attempt,
  api_key_id, agent_id, user_id, idempotency_key, read_at, created_at, updated_at, sent_at, delivered_at, channel, delivery_reports`
const prefixed = (alias: string) =>
  COLUMNS.split(",")
    .map((c) => `${alias}.${c.trim()}`)
    .join(", ")

const EventRow = Schema.Struct({
  state: Schema.String,
  attempt: Schema.Number,
  at: Schema.Number,
  detail: Schema.NullOr(Schema.String)
})
const EventDetail = Schema.fromJsonString(
  Schema.Struct({ errorCode: Schema.optionalKey(Schema.String), parts: Schema.optionalKey(Schema.Number) })
)
const decodeDetail = Schema.decodeUnknownOption(EventDetail)

const ConversationRow = Schema.Struct({
  ...MessageRow.fields,
  conversation_contact: Schema.String,
  unread_count: Schema.Number,
  last_message_at: Schema.Number
})

const CountRow = Schema.Struct({ n: Schema.Number })
const WorkspaceRow = Schema.Struct({ workspace_id: Schema.String })

const iso = (ms: number) => new Date(ms).toISOString()
const isoOrNull = (ms: number | null) => (ms === null ? null : iso(ms))

export const toMessage = (row: MessageRow): Message => ({
  id: row.id,
  direction: row.direction,
  status: row.status,
  finalStatus: isFinalStatus(row.status, row.delivery_reports === 1),
  channel: row.channel,
  contact: row.contact,
  body: row.body,
  deviceId: row.device_id,
  simSlot: row.sim_slot,
  parts: row.parts,
  attempt: row.attempt,
  errorCode: row.error_code,
  idempotencyKey: row.idempotency_key,
  apiKeyId: row.api_key_id,
  userId: row.user_id,
  agentId: row.agent_id,
  createdAt: iso(row.created_at),
  updatedAt: iso(row.updated_at),
  sentAt: isoOrNull(row.sent_at),
  deliveredAt: isoOrNull(row.delivered_at),
  readAt: isoOrNull(row.read_at)
})

/** A message as stored, with its workspace (for hooks that fan out per workspace). */
export interface StoredMessage {
  readonly workspaceId: string
  readonly message: Message
}

const stored = (row: MessageRow): StoredMessage => ({ workspaceId: row.workspace_id, message: toMessage(row) })

export interface NewOutboundMessage {
  readonly id: string
  readonly workspaceId: string
  readonly deviceId: string
  readonly simSlot: number | null
  readonly to: string
  readonly body: string
  readonly apiKeyId: string | null
  readonly userId: string | null
  readonly agentId: string | null
  readonly idempotencyKey: string | null
  readonly channel: MessageChannel
  /** The sending device reports `delivered`; false: `sent` is final (Simline for Mac). */
  readonly deliveryReports: boolean
}

export interface NewInboundMessage {
  readonly id: string
  readonly workspaceId: string
  readonly deviceId: string
  readonly localId: string
  readonly simSlot: number | null
  readonly from: string
  readonly body: string
  readonly receivedAt: number
  readonly channel: "sms" | "imessage"
}

/** A lifecycle state to record for an outbound message (from the DO or the device). */
export interface StateChange {
  readonly id: string
  readonly attempt: number
  readonly state: MessageLifecycleState
  readonly at: number
  readonly errorCode?: string | undefined
  readonly parts?: number | undefined
  readonly deviceId?: string | undefined
}

export interface MessageFilters {
  readonly contact?: string | undefined
  readonly status?: MessageStatus | undefined
  readonly deviceId?: string | undefined
  readonly direction?: Direction | undefined
}

export interface Page<T> {
  readonly items: ReadonlyArray<T>
  readonly next: Cursor | null
}

/**
 * Recomputes a conversation row from `messages`. Idempotent, so it can run after every
 * insert or read-marking (and again on a redelivered event) without drifting.
 */
const refreshConversation = (workspaceId: string, contact: string, now: number): Statement =>
  sql(
    `INSERT INTO conversations (workspace_id, contact, last_message_id, last_message_at, unread_count, updated_at)
     SELECT ?1, ?2, m.id, m.created_at,
       (SELECT COUNT(*) FROM messages u
         WHERE u.workspace_id = ?1 AND u.contact = ?2 AND u.direction = 'inbound' AND u.read_at IS NULL),
       ?3
     FROM messages m WHERE m.workspace_id = ?1 AND m.contact = ?2
     ORDER BY m.created_at DESC, m.id DESC LIMIT 1
     ON CONFLICT(workspace_id, contact) DO UPDATE SET
       last_message_id = excluded.last_message_id, last_message_at = excluded.last_message_at,
       unread_count = excluded.unread_count, updated_at = excluded.updated_at`,
    workspaceId,
    contact,
    now
  )

const insertEvent = (change: StateChange, now: number): Statement => {
  const detail = {
    ...(change.errorCode === undefined ? {} : { errorCode: change.errorCode }),
    ...(change.parts === undefined ? {} : { parts: change.parts }),
    ...(change.deviceId === undefined ? {} : { deviceId: change.deviceId })
  }
  return sql(
    `INSERT INTO message_events (message_id, attempt, state, at, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(message_id, attempt, state) DO NOTHING`,
    change.id,
    change.attempt,
    change.state,
    change.at,
    Object.keys(detail).length === 0 ? null : JSON.stringify(detail),
    now
  )
}

/** Messages, their status timeline and conversations, in D1. */
export class MessagesRepo extends Context.Service<
  MessagesRepo,
  {
    find(workspaceId: string, id: string): Effect.Effect<Option.Option<Message>, DbError>
    /** The message sent with this idempotency key since `since` (ms). */
    findByIdempotencyKey(workspaceId: string, key: string, since: number): Effect.Effect<Option.Option<Message>, DbError>
    /**
     * Stores a `queued` outbound message with its first timeline entry. Returns false when the
     * idempotency key was taken concurrently (nothing stored). Keys older than `staleBefore`
     * are released first.
     */
    insertOutbound(message: NewOutboundMessage, staleBefore: number): Effect.Effect<boolean, DbError>
    timeline(messageId: string): Effect.Effect<ReadonlyArray<MessageTimelineEntry>, DbError>
    list(workspaceId: string, filters: MessageFilters, cursor: Cursor | null, limit: number): Effect.Effect<Page<Message>, DbError>
    countOutboundSince(workspaceId: string, since: number): Effect.Effect<number, DbError>
    /**
     * Records a lifecycle state: appends it to the timeline (once per message/attempt/state)
     * and moves the message forward if it is newer. Returns the updated message only when it
     * changed; unknown ids, repeats and stale states return none.
     */
    recordState(change: StateChange): Effect.Effect<Option.Option<StoredMessage>, DbError>
    /** Stores an inbound text (idempotent by id). Returns the row and whether it was new. */
    insertInbound(message: NewInboundMessage): Effect.Effect<{ readonly message: StoredMessage; readonly created: boolean }, DbError>
    /** Workspace of a device (also revoked ones: their in-flight events still count). */
    workspaceOfDevice(deviceId: string): Effect.Effect<Option.Option<string>, DbError>
    listConversations(workspaceId: string, cursor: Cursor | null, limit: number): Effect.Effect<Page<Conversation>, DbError>
    findConversation(workspaceId: string, contact: string): Effect.Effect<Option.Option<Conversation>, DbError>
    /** Marks every inbound message from `contact` read. */
    markRead(workspaceId: string, contact: string): Effect.Effect<void, DbError>
  }
>()("simline/api/messages/MessagesRepo") {
  static readonly layer = Layer.effect(
    MessagesRepo,
    Effect.gen(function* () {
      const db = yield* Db

      const findRow = (id: string) => db.first(MessageRow, sql(`SELECT ${COLUMNS} FROM messages WHERE id = ?`, id))

      const find = (workspaceId: string, id: string) =>
        db
          .first(MessageRow, sql(`SELECT ${COLUMNS} FROM messages WHERE id = ? AND workspace_id = ?`, id, workspaceId))
          .pipe(Effect.map(Option.map(toMessage)))

      const findByIdempotencyKey = (workspaceId: string, key: string, since: number) =>
        db
          .first(
            MessageRow,
            sql(
              `SELECT ${COLUMNS} FROM messages WHERE workspace_id = ? AND idempotency_key = ? AND created_at > ?`,
              workspaceId,
              key,
              since
            )
          )
          .pipe(Effect.map(Option.map(toMessage)))

      const insertOutbound = Effect.fn("MessagesRepo.insertOutbound")(function* (m: NewOutboundMessage, staleBefore: number) {
        const now = yield* Clock.currentTimeMillis
        const statements: Array<Statement> = []
        if (m.idempotencyKey !== null) {
          statements.push(
            sql(
              "UPDATE messages SET idempotency_key = NULL WHERE workspace_id = ? AND idempotency_key = ? AND created_at <= ?",
              m.workspaceId,
              m.idempotencyKey,
              staleBefore
            )
          )
        }
        statements.push(
          sql(
            `INSERT INTO messages (id, workspace_id, device_id, sim_slot, direction, contact, body, status, attempt,
               api_key_id, agent_id, user_id, idempotency_key, created_at, updated_at, channel, delivery_reports)
             VALUES (?, ?, ?, ?, 'outbound', ?, ?, 'queued', 1, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT DO NOTHING`,
            m.id,
            m.workspaceId,
            m.deviceId,
            m.simSlot,
            m.to,
            m.body,
            m.apiKeyId,
            m.agentId,
            m.userId,
            m.idempotencyKey,
            now,
            now,
            m.channel,
            m.deliveryReports ? 1 : 0
          ),
          // Only if the insert above happened (a lost idempotency race inserts nothing).
          sql(
            `INSERT INTO message_events (message_id, attempt, state, at, detail, created_at)
             SELECT id, 1, 'queued', ?, ?, ? FROM messages WHERE id = ?
             ON CONFLICT(message_id, attempt, state) DO NOTHING`,
            now,
            JSON.stringify({ deviceId: m.deviceId }),
            now,
            m.id
          ),
          refreshConversation(m.workspaceId, m.to, now)
        )
        yield* db.batch(statements)
        return Option.isSome(yield* findRow(m.id))
      })

      const timeline = (messageId: string) =>
        db
          .all(EventRow, sql(
              // Lifecycle order: device and server clocks differ, so `at` alone can put `sent`
              // before `accepted`. Within a rank (delivered vs. a late failed), time decides.
              `SELECT state, attempt, at, detail FROM message_events WHERE message_id = ?
               ORDER BY attempt, ${rankSql("state")}, at, id`,
              messageId
            )
          )
          .pipe(
            Effect.map((rows) =>
              rows.map((row): MessageTimelineEntry => {
                const detail = row.detail === null ? Option.none() : decodeDetail(row.detail)
                const d = Option.getOrUndefined(detail)
                return {
                  state: row.state,
                  attempt: row.attempt,
                  at: iso(row.at),
                  ...(d?.errorCode === undefined ? {} : { errorCode: d.errorCode }),
                  ...(d?.parts === undefined ? {} : { parts: d.parts })
                }
              })
            )
          )

      const list = Effect.fn("MessagesRepo.list")(function* (
        workspaceId: string,
        filters: MessageFilters,
        cursor: Cursor | null,
        limit: number
      ) {
        const where: Array<string> = ["workspace_id = ?"]
        const params: Array<SqlParam> = [workspaceId]
        const filter = (column: string, value: string | undefined) => {
          if (value === undefined) return
          where.push(`${column} = ?`)
          params.push(value)
        }
        filter("contact", filters.contact)
        filter("status", filters.status)
        filter("device_id", filters.deviceId)
        filter("direction", filters.direction)
        if (cursor !== null) {
          where.push("(created_at < ? OR (created_at = ? AND id < ?))")
          params.push(cursor.at, cursor.at, cursor.key)
        }
        const rows = yield* db.all(
          MessageRow,
          sql(
            `SELECT ${COLUMNS} FROM messages WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ?`,
            ...params,
            limit + 1
          )
        )
        const items = rows.slice(0, limit)
        const last = items.at(-1)
        return {
          items: items.map(toMessage),
          next: rows.length > limit && last ? { at: last.created_at, key: last.id } : null
        } satisfies Page<Message>
      })

      const countOutboundSince = (workspaceId: string, since: number) =>
        db
          .first(
            CountRow,
            sql(
              "SELECT COUNT(*) AS n FROM messages WHERE workspace_id = ? AND created_at >= ? AND direction = 'outbound'",
              workspaceId,
              since
            )
          )
          .pipe(Effect.map(Option.match({ onNone: () => 0, onSome: (r) => r.n })))

      const recordState = Effect.fn("MessagesRepo.recordState")(function* (change: StateChange) {
        const now = yield* Clock.currentTimeMillis
        const existing = yield* findRow(change.id)
        if (Option.isNone(existing) || existing.value.direction !== "outbound") return Option.none<StoredMessage>()
        yield* db.run(insertEvent(change, now))
        // Monotonic, atomic guard (see `isForward` in model.ts). Every expression on the right
        // of SET sees the row's old values, so `attempt < ?2` means "this is a newer attempt".
        const updated = yield* db.first(
          MessageRow,
          sql(
            `UPDATE messages SET
               status = ?1,
               error_code = CASE WHEN ?1 = 'failed' THEN ?3 ELSE NULL END,
               parts = COALESCE(?4, CASE WHEN attempt < ?2 THEN NULL ELSE parts END),
               sent_at = CASE
                 WHEN ?1 IN ('sent', 'delivered') THEN COALESCE(CASE WHEN attempt < ?2 THEN NULL ELSE sent_at END, ?5)
                 WHEN attempt < ?2 THEN NULL ELSE sent_at END,
               delivered_at = CASE WHEN ?1 = 'delivered' THEN ?5 WHEN attempt < ?2 THEN NULL ELSE delivered_at END,
               attempt = ?2,
               updated_at = ?6
             WHERE id = ?7 AND direction = 'outbound' AND (
               attempt < ?2 OR (attempt = ?2 AND (
                 ${rankSql("status")} < ${rankSql("?1")}
                 OR (status = 'failed' AND error_code = 'EXPIRED' AND ?1 IN ('sent', 'delivered'))
               ))
             )
             RETURNING ${COLUMNS}`,
            change.state,
            change.attempt,
            change.state === "failed" ? (change.errorCode ?? "UNKNOWN") : null,
            change.parts ?? null,
            change.at,
            now,
            change.id
          )
        )
        return Option.map(updated, stored)
      })

      const insertInbound = Effect.fn("MessagesRepo.insertInbound")(function* (m: NewInboundMessage) {
        const now = yield* Clock.currentTimeMillis
        const existed = Option.isSome(yield* findRow(m.id))
        yield* db.batch([
          sql(
            `INSERT INTO messages (id, workspace_id, device_id, sim_slot, direction, contact, body, status, attempt,
               device_local_id, created_at, updated_at, channel)
             VALUES (?, ?, ?, ?, 'inbound', ?, ?, 'received', 1, ?, ?, ?, ?)
             ON CONFLICT DO NOTHING`,
            m.id,
            m.workspaceId,
            m.deviceId,
            m.simSlot,
            m.from,
            m.body,
            m.localId,
            m.receivedAt,
            now,
            m.channel
          ),
          sql(
            `INSERT INTO message_events (message_id, attempt, state, at, detail, created_at)
             SELECT id, 1, 'received', ?, ?, ? FROM messages WHERE id = ?
             ON CONFLICT(message_id, attempt, state) DO NOTHING`,
            m.receivedAt,
            JSON.stringify({ deviceId: m.deviceId }),
            now,
            m.id
          ),
          refreshConversation(m.workspaceId, m.from, now)
        ])
        const row = yield* findRow(m.id)
        if (Option.isNone(row)) return yield* Effect.die(new Error(`inbound message ${m.id} missing after insert`))
        return { message: stored(row.value), created: !existed }
      })

      const workspaceOfDevice = (deviceId: string) =>
        db
          .first(WorkspaceRow, sql("SELECT workspace_id FROM devices WHERE id = ?", deviceId))
          .pipe(Effect.map(Option.map((r) => r.workspace_id)))

      const conversationSelect = `SELECT ${prefixed("m")}, c.contact AS conversation_contact, c.unread_count, c.last_message_at
        FROM conversations c JOIN messages m ON m.id = c.last_message_id`

      const toConversation = (row: typeof ConversationRow.Type): Conversation => ({
        contact: row.conversation_contact,
        unreadCount: row.unread_count,
        lastMessageAt: iso(row.last_message_at),
        lastMessage: toMessage(row),
        lastDeviceId: row.device_id,
        lastSimSlot: row.sim_slot
      })

      const listConversations = Effect.fn("MessagesRepo.listConversations")(function* (
        workspaceId: string,
        cursor: Cursor | null,
        limit: number
      ) {
        const rows = yield* db.all(
          ConversationRow,
          cursor === null
            ? sql(`${conversationSelect} WHERE c.workspace_id = ? ORDER BY c.last_message_at DESC, c.contact DESC LIMIT ?`, workspaceId, limit + 1)
            : sql(
                `${conversationSelect} WHERE c.workspace_id = ? AND (c.last_message_at < ? OR (c.last_message_at = ? AND c.contact < ?))
                 ORDER BY c.last_message_at DESC, c.contact DESC LIMIT ?`,
                workspaceId,
                cursor.at,
                cursor.at,
                cursor.key,
                limit + 1
              )
        )
        const items = rows.slice(0, limit)
        const last = items.at(-1)
        return {
          items: items.map(toConversation),
          next: rows.length > limit && last ? { at: last.last_message_at, key: last.conversation_contact } : null
        } satisfies Page<Conversation>
      })

      const findConversation = (workspaceId: string, contact: string) =>
        db
          .first(ConversationRow, sql(`${conversationSelect} WHERE c.workspace_id = ? AND c.contact = ?`, workspaceId, contact))
          .pipe(Effect.map(Option.map(toConversation)))

      const markRead = Effect.fn("MessagesRepo.markRead")(function* (workspaceId: string, contact: string) {
        const now = yield* Clock.currentTimeMillis
        yield* db.batch([
          sql(
            `UPDATE messages SET read_at = ?
             WHERE workspace_id = ? AND contact = ? AND direction = 'inbound' AND read_at IS NULL`,
            now,
            workspaceId,
            contact
          ),
          refreshConversation(workspaceId, contact, now)
        ])
      })

      return MessagesRepo.of({
        find,
        findByIdempotencyKey,
        insertOutbound,
        timeline,
        list,
        countOutboundSince,
        recordState,
        insertInbound,
        workspaceOfDevice,
        listConversations,
        findConversation,
        markRead
      })
    })
  )
}
