/**
 * D1 access for Telegram (migrations/0009_telegram.sql). Plain Effect functions over `Db`.
 */
import { Effect, Option, Schema } from "effect"
import { Db, sql, type Statement } from "../auth/Db.js"
import { formatPhone } from "./format.js"

const withDb = <A, E, R>(f: (db: Db["Service"]) => Effect.Effect<A, E, R>): Effect.Effect<A, E, R | Db> =>
  Effect.gen(function* () {
    return yield* f(yield* Db)
  })

const bool = (n: number) => n === 1
const int = (b: boolean) => (b ? 1 : 0)

// ── Connections ──────────────────────────────────────────────────────────────

export const TelegramSettings = Schema.Struct({
  /** Post each new text to the linked chats. */
  forwardTexts: Schema.Boolean,
  /** Include the words of texts (and approval drafts); off: only that one arrived. */
  includeText: Schema.Boolean,
  /** Post pending agent approvals with Approve / Deny buttons. */
  approvals: Schema.Boolean,
  alerts: Schema.Struct({
    deviceOffline: Schema.Boolean,
    webhookDisabled: Schema.Boolean,
    usage: Schema.Boolean
  })
})
export type TelegramSettings = typeof TelegramSettings.Type

export const DEFAULT_SETTINGS: TelegramSettings = {
  forwardTexts: true,
  includeText: true,
  approvals: true,
  alerts: { deviceOffline: false, webhookDisabled: false, usage: false }
}

const ConnectionRow = Schema.Struct({
  id: Schema.String,
  workspace_id: Schema.String,
  bot_id: Schema.Number,
  bot_username: Schema.String,
  bot_name: Schema.String,
  token_ciphertext: Schema.String,
  webhook_secret_hash: Schema.String,
  timezone: Schema.String,
  forward_texts: Schema.Number,
  include_text: Schema.Number,
  approvals: Schema.Number,
  alert_device_offline: Schema.Number,
  alert_webhook_disabled: Schema.Number,
  alert_usage: Schema.Number,
  created_by: Schema.NullOr(Schema.String),
  created_at: Schema.Number,
  updated_at: Schema.Number
})
type ConnectionRow = typeof ConnectionRow.Type
const CONNECTION_COLUMNS = Object.keys(ConnectionRow.fields).join(", ")

export interface Connection {
  readonly id: string
  readonly workspaceId: string
  readonly botId: number
  readonly botUsername: string
  readonly botName: string
  readonly tokenCiphertext: string
  readonly webhookSecretHash: string
  readonly timeZone: string
  readonly settings: TelegramSettings
  readonly createdBy: string | null
  readonly createdAt: number
  readonly updatedAt: number
}

const toConnection = (r: ConnectionRow): Connection => ({
  id: r.id,
  workspaceId: r.workspace_id,
  botId: r.bot_id,
  botUsername: r.bot_username,
  botName: r.bot_name,
  tokenCiphertext: r.token_ciphertext,
  webhookSecretHash: r.webhook_secret_hash,
  timeZone: r.timezone,
  settings: {
    forwardTexts: bool(r.forward_texts),
    includeText: bool(r.include_text),
    approvals: bool(r.approvals),
    alerts: { deviceOffline: bool(r.alert_device_offline), webhookDisabled: bool(r.alert_webhook_disabled), usage: bool(r.alert_usage) }
  },
  createdBy: r.created_by,
  createdAt: r.created_at,
  updatedAt: r.updated_at
})

export const findConnection = (id: string) =>
  withDb((db) => db.first(ConnectionRow, sql(`SELECT ${CONNECTION_COLUMNS} FROM telegram_connections WHERE id = ?`, id))).pipe(
    Effect.map(Option.map(toConnection))
  )

export const connectionForWorkspace = (workspaceId: string) =>
  withDb((db) =>
    db.first(ConnectionRow, sql(`SELECT ${CONNECTION_COLUMNS} FROM telegram_connections WHERE workspace_id = ?`, workspaceId))
  ).pipe(Effect.map(Option.map(toConnection)))

/** The workspace (if any) that already uses this bot. */
export const workspaceOfBot = (botId: number) =>
  withDb((db) => db.first(Schema.Struct({ workspace_id: Schema.String }), sql("SELECT workspace_id FROM telegram_connections WHERE bot_id = ?", botId))).pipe(
    Effect.map(Option.map((r) => r.workspace_id))
  )

export interface NewConnection {
  readonly id: string
  readonly workspaceId: string
  readonly botId: number
  readonly botUsername: string
  readonly botName: string
  readonly tokenCiphertext: string
  readonly webhookSecretHash: string
  readonly timeZone: string
  readonly createdBy: string
}

/**
 * Stores a connection, replacing the workspace's previous one. Linked chats (and the threads
 * they hold) are kept when it is the same bot with a new token, dropped for another bot.
 */
export const saveConnection = (c: NewConnection, previous: Option.Option<Connection>, now: number) =>
  withDb((db) => {
    const statements: Array<Statement> = []
    if (Option.isSome(previous) && previous.value.botId !== c.botId) {
      statements.push(sql("DELETE FROM telegram_connections WHERE id = ?", previous.value.id))
    }
    statements.push(
      sql(
        `INSERT INTO telegram_connections (id, workspace_id, bot_id, bot_username, bot_name, token_ciphertext, webhook_secret_hash,
           timezone, created_by, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)
         ON CONFLICT(id) DO UPDATE SET bot_username = ?4, bot_name = ?5, token_ciphertext = ?6, webhook_secret_hash = ?7,
           timezone = ?8, updated_at = ?10`,
        c.id,
        c.workspaceId,
        c.botId,
        c.botUsername,
        c.botName,
        c.tokenCiphertext,
        c.webhookSecretHash,
        c.timeZone,
        c.createdBy,
        now
      )
    )
    return db.batch(statements)
  })

export const saveSettings = (id: string, s: TelegramSettings, timeZone: string, now: number) =>
  withDb((db) =>
    db.run(
      sql(
        `UPDATE telegram_connections SET forward_texts = ?, include_text = ?, approvals = ?, alert_device_offline = ?,
           alert_webhook_disabled = ?, alert_usage = ?, timezone = ?, updated_at = ? WHERE id = ?`,
        int(s.forwardTexts),
        int(s.includeText),
        int(s.approvals),
        int(s.alerts.deviceOffline),
        int(s.alerts.webhookDisabled),
        int(s.alerts.usage),
        timeZone,
        now,
        id
      )
    )
  ).pipe(Effect.asVoid)

export const deleteConnection = (id: string) =>
  withDb((db) =>
    db.batch([sql("DELETE FROM telegram_connections WHERE id = ?", id), sql("DELETE FROM telegram_updates WHERE connection_id = ?", id)])
  )

/** Connections with one of the given settings on. */
export const connectionsWith = (column: "approvals" | "alert_webhook_disabled" | "alert_usage" | "alert_device_offline") =>
  withDb((db) => db.all(ConnectionRow, sql(`SELECT ${CONNECTION_COLUMNS} FROM telegram_connections WHERE ${column} = 1`))).pipe(
    Effect.map((rows) => rows.map(toConnection))
  )

// ── Link codes ───────────────────────────────────────────────────────────────

export const insertLinkCode = (connectionId: string, codeHash: string, userId: string, now: number, expiresAt: number) =>
  withDb((db) =>
    db.batch([
      // Expired codes are useless; keep the table small.
      sql("DELETE FROM telegram_link_codes WHERE connection_id = ? AND expires_at < ?", connectionId, now - 24 * 60 * 60 * 1000),
      sql(
        "INSERT INTO telegram_link_codes (code_hash, connection_id, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
        codeHash,
        connectionId,
        userId,
        now,
        expiresAt
      )
    ])
  )

/** Uses a code once. False when unknown, expired, used, or another bot's. */
export const consumeLinkCode = (connectionId: string, codeHash: string, now: number) =>
  withDb((db) =>
    db.run(
      sql(
        "UPDATE telegram_link_codes SET used_at = ?1 WHERE code_hash = ?2 AND connection_id = ?3 AND used_at IS NULL AND expires_at > ?1",
        now,
        codeHash,
        connectionId
      )
    )
  ).pipe(Effect.map((r) => r.changes === 1))

// ── Chats ────────────────────────────────────────────────────────────────────

export const ChatKind = Schema.Literals(["private", "group", "supergroup", "channel"])
export type ChatKind = typeof ChatKind.Type

const ChatRow = Schema.Struct({
  id: Schema.String,
  connection_id: Schema.String,
  chat_id: Schema.Number,
  kind: ChatKind,
  title: Schema.String,
  username: Schema.NullOr(Schema.String),
  linked_by: Schema.NullOr(Schema.String),
  active: Schema.Number,
  inactive_reason: Schema.NullOr(Schema.String),
  linked_at: Schema.Number,
  updated_at: Schema.Number
})
const CHAT_COLUMNS = Object.keys(ChatRow.fields).join(", ")

export interface LinkedChat {
  readonly id: string
  readonly chatId: number
  readonly kind: ChatKind
  readonly title: string
  readonly username: string | null
  readonly linkedBy: string | null
  readonly active: boolean
  readonly inactiveReason: string | null
  readonly linkedAt: number
}

const toChat = (r: typeof ChatRow.Type): LinkedChat => ({
  id: r.id,
  chatId: r.chat_id,
  kind: r.kind,
  title: r.title,
  username: r.username,
  linkedBy: r.linked_by,
  active: bool(r.active),
  inactiveReason: r.inactive_reason,
  linkedAt: r.linked_at
})

export const listChats = (connectionId: string) =>
  withDb((db) => db.all(ChatRow, sql(`SELECT ${CHAT_COLUMNS} FROM telegram_chats WHERE connection_id = ? ORDER BY linked_at`, connectionId))).pipe(
    Effect.map((rows) => rows.map(toChat))
  )

export const activeChats = (connectionId: string) => listChats(connectionId).pipe(Effect.map((chats) => chats.filter((c) => c.active)))

/** The chat if it is linked and active: the only chats the bot listens to. */
export const findActiveChat = (connectionId: string, chatId: number) =>
  withDb((db) =>
    db.first(ChatRow, sql(`SELECT ${CHAT_COLUMNS} FROM telegram_chats WHERE connection_id = ? AND chat_id = ? AND active = 1`, connectionId, chatId))
  ).pipe(Effect.map(Option.map(toChat)))

export const linkChat = (
  input: { readonly id: string; readonly connectionId: string; readonly chatId: number; readonly kind: ChatKind; readonly title: string; readonly username: string | null; readonly linkedBy: string },
  now: number
) =>
  withDb((db) =>
    db.run(
      sql(
        `INSERT INTO telegram_chats (id, connection_id, chat_id, kind, title, username, linked_by, active, linked_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, ?8, ?8)
         ON CONFLICT(connection_id, chat_id) DO UPDATE SET kind = ?4, title = ?5, username = ?6, linked_by = ?7, active = 1,
           inactive_reason = NULL, linked_at = ?8, updated_at = ?8`,
        input.id,
        input.connectionId,
        input.chatId,
        input.kind,
        input.title,
        input.username,
        input.linkedBy,
        now
      )
    )
  ).pipe(Effect.asVoid)

export const deactivateChat = (connectionId: string, chatId: number, reason: "blocked" | "removed", now: number) =>
  withDb((db) =>
    db.run(
      sql(
        "UPDATE telegram_chats SET active = 0, inactive_reason = ?, updated_at = ? WHERE connection_id = ? AND chat_id = ? AND active = 1",
        reason,
        now,
        connectionId,
        chatId
      )
    )
  ).pipe(Effect.map((r) => r.changes > 0))

/** A group became a supergroup (new chat id). */
export const migrateChat = (connectionId: string, from: number, to: number, now: number) =>
  withDb((db) =>
    db.batch([
      sql("UPDATE OR IGNORE telegram_chats SET chat_id = ?, kind = 'supergroup', updated_at = ? WHERE connection_id = ? AND chat_id = ?", to, now, connectionId, from),
      sql("UPDATE OR IGNORE telegram_threads SET chat_id = ? WHERE connection_id = ? AND chat_id = ?", to, connectionId, from)
    ])
  )

export const removeChat = (connectionId: string, id: string) =>
  withDb((db) =>
    db.first(Schema.Struct({ chat_id: Schema.Number }), sql("DELETE FROM telegram_chats WHERE connection_id = ? AND id = ? RETURNING chat_id", connectionId, id))
  ).pipe(Effect.map(Option.map((r) => r.chat_id)))

export const unlinkChat = (connectionId: string, chatId: number) =>
  withDb((db) => db.run(sql("DELETE FROM telegram_chats WHERE connection_id = ? AND chat_id = ?", connectionId, chatId))).pipe(Effect.asVoid)

// ── Updates (dedupe) ─────────────────────────────────────────────────────────

/** True the first time an update id is seen for this connection. */
export const claimUpdate = (connectionId: string, updateId: number, now: number) =>
  withDb((db) =>
    db.run(sql("INSERT INTO telegram_updates (connection_id, update_id, received_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING", connectionId, updateId, now))
  ).pipe(Effect.map((r) => r.changes === 1))

// ── Threads: bot message → conversation ──────────────────────────────────────

export interface Thread {
  readonly connectionId: string
  readonly chatId: number
  readonly tgMessageId: number
  readonly workspaceId: string
  readonly contact: string
  readonly deviceId: string | null
  readonly simSlot: number | null
  readonly messageId: string | null
}

const ThreadRow = Schema.Struct({
  workspace_id: Schema.String,
  contact: Schema.String,
  device_id: Schema.NullOr(Schema.String),
  sim_slot: Schema.NullOr(Schema.Number),
  message_id: Schema.NullOr(Schema.String)
})

export const insertThread = (t: Thread, now: number) =>
  withDb((db) =>
    db.run(
      sql(
        `INSERT INTO telegram_threads (connection_id, chat_id, tg_message_id, workspace_id, contact, device_id, sim_slot, message_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
        t.connectionId,
        t.chatId,
        t.tgMessageId,
        t.workspaceId,
        t.contact,
        t.deviceId,
        t.simSlot,
        t.messageId,
        now
      )
    )
  ).pipe(Effect.asVoid)

export const findThread = (connectionId: string, chatId: number, tgMessageId: number) =>
  withDb((db) =>
    db.first(
      ThreadRow,
      sql(
        "SELECT workspace_id, contact, device_id, sim_slot, message_id FROM telegram_threads WHERE connection_id = ? AND chat_id = ? AND tg_message_id = ?",
        connectionId,
        chatId,
        tgMessageId
      )
    )
  ).pipe(
    Effect.map(
      Option.map(
        (r): Thread => ({
          connectionId,
          chatId,
          tgMessageId,
          workspaceId: r.workspace_id,
          contact: r.contact,
          deviceId: r.device_id,
          simSlot: r.sim_slot,
          messageId: r.message_id
        })
      )
    )
  )

// ── Sends: SMS sent from Telegram and the bot message showing their status ───

const SendRow = Schema.Struct({
  message_id: Schema.String,
  connection_id: Schema.String,
  chat_id: Schema.Number,
  tg_message_id: Schema.Number,
  shown: Schema.String
})
export type SendRow = typeof SendRow.Type

export const insertSend = (s: Omit<SendRow, "shown"> & { readonly shown: string }, now: number) =>
  withDb((db) =>
    db.run(
      sql(
        "INSERT INTO telegram_sends (message_id, connection_id, chat_id, tg_message_id, shown, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
        s.message_id,
        s.connection_id,
        s.chat_id,
        s.tg_message_id,
        s.shown,
        now
      )
    )
  ).pipe(Effect.asVoid)

export const findSend = (messageId: string) =>
  withDb((db) => db.first(SendRow, sql("SELECT message_id, connection_id, chat_id, tg_message_id, shown FROM telegram_sends WHERE message_id = ?", messageId)))

/** Compare-and-set of what the status message shows, so concurrent edits never go backwards. */
export const markSendShown = (messageId: string, from: string, to: string) =>
  withDb((db) => db.run(sql("UPDATE telegram_sends SET shown = ? WHERE message_id = ? AND shown = ?", to, messageId, from))).pipe(
    Effect.map((r) => r.changes === 1)
  )

// ── Approval posts ───────────────────────────────────────────────────────────

const PostRow = Schema.Struct({
  approval_id: Schema.String,
  connection_id: Schema.String,
  chat_id: Schema.Number,
  tg_message_id: Schema.Number,
  shown: Schema.String,
  decided_by_name: Schema.NullOr(Schema.String)
})
export type PostRow = typeof PostRow.Type
const POST_COLUMNS = Object.keys(PostRow.fields).join(", ")

/** Pending approvals of workspaces that want them in Telegram and that weren't posted yet. */
export const unpostedApprovals = (now: number, limit: number) =>
  withDb((db) =>
    db.all(
      Schema.Struct({ id: Schema.String, workspace_id: Schema.String }),
      sql(
        `SELECT p.id, p.workspace_id FROM telegram_connections c
         JOIN agent_approvals p ON p.workspace_id = c.workspace_id AND p.status = 'pending' AND p.expires_at > ?1
         WHERE c.approvals = 1
           AND NOT EXISTS (SELECT 1 FROM telegram_approval_posts t WHERE t.approval_id = p.id)
         ORDER BY p.created_at LIMIT ?2`,
        now,
        limit
      )
    )
  )

/**
 * Claims posting an approval to a chat: a placeholder row (tg_message_id 0) so concurrent
 * syncs don't post twice. The real message id replaces it after the post.
 */
export const claimApprovalPost = (approvalId: string, connectionId: string, chatId: number, now: number) =>
  withDb((db) =>
    db.run(
      sql(
        `INSERT INTO telegram_approval_posts (approval_id, connection_id, chat_id, tg_message_id, shown, created_at)
         VALUES (?, ?, ?, 0, 'pending', ?) ON CONFLICT DO NOTHING`,
        approvalId,
        connectionId,
        chatId,
        now
      )
    )
  ).pipe(Effect.map((r) => r.changes === 1))

export const setApprovalPostMessage = (approvalId: string, chatId: number, tgMessageId: number) =>
  withDb((db) => db.run(sql("UPDATE telegram_approval_posts SET tg_message_id = ? WHERE approval_id = ? AND chat_id = ?", tgMessageId, approvalId, chatId))).pipe(
    Effect.asVoid
  )

export const dropApprovalPost = (approvalId: string, chatId: number) =>
  withDb((db) => db.run(sql("DELETE FROM telegram_approval_posts WHERE approval_id = ? AND chat_id = ?", approvalId, chatId))).pipe(Effect.asVoid)

export const approvalPosts = (approvalId: string) =>
  withDb((db) => db.all(PostRow, sql(`SELECT ${POST_COLUMNS} FROM telegram_approval_posts WHERE approval_id = ? AND tg_message_id <> 0`, approvalId)))

export const setDecidedByName = (approvalId: string, name: string) =>
  withDb((db) => db.run(sql("UPDATE telegram_approval_posts SET decided_by_name = ? WHERE approval_id = ?", name, approvalId))).pipe(Effect.asVoid)

/** Posts still showing "pending" whose approval was decided or expired since. */
export const staleApprovalPosts = (now: number, since: number, limit: number) =>
  withDb((db) =>
    db.all(
      Schema.Struct({ approval_id: Schema.String, workspace_id: Schema.String }),
      sql(
        `SELECT DISTINCT t.approval_id, p.workspace_id FROM telegram_approval_posts t
         JOIN agent_approvals p ON p.id = t.approval_id
         WHERE t.shown = 'pending' AND t.created_at > ?2 AND t.tg_message_id <> 0
           AND (p.status <> 'pending' OR p.expires_at <= ?1)
         LIMIT ?3`,
        now,
        since,
        limit
      )
    )
  )

/** Approved posts whose send later failed (status moved on from what they show). */
export const markApprovalPostShown = (approvalId: string, chatId: number, from: string, to: string) =>
  withDb((db) =>
    db.run(sql("UPDATE telegram_approval_posts SET shown = ? WHERE approval_id = ? AND chat_id = ? AND shown = ?", to, approvalId, chatId, from))
  ).pipe(Effect.map((r) => r.changes === 1))

// ── Presence and alerts ──────────────────────────────────────────────────────

/**
 * Records a presence change for phones of workspaces whose bot sends offline alerts. Only a
 * newer change replaces the stored one. Returns whether the phone was offline-alerted before
 * this change (so "back online" can follow).
 */
export const recordPresence = (deviceId: string, online: boolean, at: number) =>
  withDb((db) =>
    Effect.gen(function* () {
      const before = yield* db.first(
        Schema.Struct({ online: Schema.Number, alerted: Schema.Number, changed_at: Schema.Number }),
        sql("SELECT online, alerted, changed_at FROM telegram_presence WHERE device_id = ?", deviceId)
      )
      if (Option.isSome(before) && before.value.changed_at >= at) return { wasAlerted: false, changed: false }
      const res = yield* db.run(
        sql(
          `INSERT INTO telegram_presence (device_id, workspace_id, online, changed_at, alerted)
           SELECT d.id, d.workspace_id, ?2, ?3, 0 FROM devices d
           WHERE d.id = ?1 AND EXISTS (SELECT 1 FROM telegram_connections c WHERE c.workspace_id = d.workspace_id AND c.alert_device_offline = 1)
           ON CONFLICT(device_id) DO UPDATE SET online = ?2, changed_at = ?3, alerted = 0 WHERE excluded.changed_at > telegram_presence.changed_at`,
          deviceId,
          int(online),
          at
        )
      )
      return { wasAlerted: Option.isSome(before) && before.value.online === 0 && before.value.alerted === 1, changed: res.changes > 0 }
    })
  )

/** Phones offline since before `before` that weren't alerted about yet. */
export const offlineUnalerted = (before: number) =>
  withDb((db) =>
    db.all(
      Schema.Struct({ device_id: Schema.String, workspace_id: Schema.String, name: Schema.String, changed_at: Schema.Number }),
      sql(
        `SELECT p.device_id, p.workspace_id, d.name, p.changed_at FROM telegram_presence p JOIN devices d ON d.id = p.device_id
         WHERE p.online = 0 AND p.alerted = 0 AND p.changed_at <= ? AND d.revoked_at IS NULL LIMIT 50`,
        before
      )
    )
  )

export const markPresenceAlerted = (deviceId: string, changedAt: number) =>
  withDb((db) => db.run(sql("UPDATE telegram_presence SET alerted = 1 WHERE device_id = ? AND changed_at = ? AND online = 0", deviceId, changedAt))).pipe(
    Effect.map((r) => r.changes === 1)
  )

/** True the first time `key` is claimed for this connection. */
export const claimAlert = (connectionId: string, key: string, now: number) =>
  withDb((db) =>
    db.run(sql("INSERT INTO telegram_alerts (connection_id, key, sent_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING", connectionId, key, now))
  ).pipe(Effect.map((r) => r.changes === 1))

/** Webhook endpoints auto-disabled since `since`, for workspaces that want to know. */
export const recentlyDisabledEndpoints = (since: number) =>
  withDb((db) =>
    db.all(
      Schema.Struct({ id: Schema.String, workspace_id: Schema.String, url: Schema.String, updated_at: Schema.Number }),
      sql(
        `SELECT e.id, e.workspace_id, e.url, e.updated_at FROM webhook_endpoints e
         JOIN telegram_connections c ON c.workspace_id = e.workspace_id AND c.alert_webhook_disabled = 1
         WHERE e.enabled = 0 AND e.disabled_reason = 'failing' AND e.updated_at > ? LIMIT 50`,
        since
      )
    )
  )

/** Housekeeping: old dedupe rows, threads and statuses nobody will reply to. */
export const prune = (now: number) =>
  withDb((db) =>
    db.batch([
      sql("DELETE FROM telegram_updates WHERE received_at < ?", now - 2 * 24 * 60 * 60 * 1000),
      sql("DELETE FROM telegram_threads WHERE created_at < ?", now - 90 * 24 * 60 * 60 * 1000),
      sql("DELETE FROM telegram_sends WHERE created_at < ?", now - 7 * 24 * 60 * 60 * 1000),
      sql("DELETE FROM telegram_alerts WHERE sent_at < ?", now - 30 * 24 * 60 * 60 * 1000)
    ])
  )

// ── Lookups in other modules' tables ─────────────────────────────────────────

const SimRow = Schema.Struct({
  label: Schema.NullOr(Schema.String),
  phone_number: Schema.NullOr(Schema.String),
  slot: Schema.NullOr(Schema.Number),
  device_name: Schema.NullOr(Schema.String)
})

/** Label inputs for (device, slot): the SIM row when known, else just the phone's name. */
export const simInfo = (deviceId: string, simSlot: number | null) =>
  withDb((db) =>
    db.first(
      SimRow,
      sql(
        `SELECT s.label, s.phone_number, ?2 AS slot, d.name AS device_name FROM devices d
         LEFT JOIN device_sims s ON s.device_id = d.id AND s.slot = ?2
         WHERE d.id = ?1 ORDER BY s.present DESC, s.last_seen_at DESC LIMIT 1`,
        deviceId,
        simSlot
      )
    )
  ).pipe(
    Effect.map((row) =>
      Option.match(row, {
        onNone: () => ({ label: null, phoneNumber: null, slot: simSlot, deviceName: null }),
        onSome: (r) => ({ label: r.label, phoneNumber: r.phone_number, slot: r.slot, deviceName: r.device_name })
      })
    )
  )

export const workspaceName = (workspaceId: string) =>
  withDb((db) => db.first(Schema.Struct({ name: Schema.String }), sql("SELECT name FROM workspaces WHERE id = ?", workspaceId))).pipe(
    Effect.map((r) => Option.match(r, { onNone: () => "your workspace", onSome: (x) => x.name }))
  )

export const userName = (userId: string) =>
  withDb((db) => db.first(Schema.Struct({ name: Schema.NullOr(Schema.String), email: Schema.String }), sql("SELECT name, email FROM users WHERE id = ?", userId))).pipe(
    Effect.map(Option.map((u) => u.name ?? u.email.split("@")[0] ?? u.email))
  )

/** Labels of a phone's SIMs that are in it, for /status. */
export const simLabels = (deviceId: string) =>
  withDb((db) =>
    db.all(
      Schema.Struct({ label: Schema.NullOr(Schema.String), phone_number: Schema.NullOr(Schema.String), slot: Schema.Number, sending_enabled: Schema.Number }),
      sql("SELECT label, phone_number, slot, sending_enabled FROM device_sims WHERE device_id = ? AND present = 1 ORDER BY slot", deviceId)
    )
  ).pipe(
    Effect.map((rows) =>
      rows.map((r) => {
        const name = r.label ?? (r.phone_number === null ? `SIM ${r.slot + 1}` : formatPhone(r.phone_number))
        const withNumber = r.label !== null && r.phone_number !== null ? `${name} (${formatPhone(r.phone_number)})` : name
        return r.sending_enabled === 1 ? withNumber : `${withNumber} · sending off`
      })
    )
  )
