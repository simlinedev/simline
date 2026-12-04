/**
 * What sends each notification. Every trigger is idempotent: its key names the event, so a
 * repeat (queue redelivery, a second sign-in, an overlapping cron run) sends nothing.
 *
 * | Email | Trigger | Key | To |
 * |---|---|---|---|
 * | Welcome | first sign-in (account created < 1 h ago) | `welcome:<user>` | the new user |
 * | Phone unreachable | `device.presence` → `unreachable` | `phone_unreachable:<device>:<at>:<user>` | workspace owners |
 * | First text delivered | the workspace's first outbound text reaches a final status | `first_delivered:<workspace>:<user>` | owners + the sender |
 * | Weekly summary | hourly cron, Mondays from 08:00 UTC, opted-in users | `weekly_summary:<monday>:<user>` | the user |
 */
import { Clock, Effect, Option, Schema } from "effect"
import { Db, sql } from "../auth/Db.js"
import type { Presence } from "../device/presence.js"
import type { StoredMessage } from "../messages/MessagesRepo.js"
import { WorkspacePolicy } from "../policy/WorkspacePolicy.js"
import { NotificationsConfig } from "./config.js"
import { alreadyLogged, notify, type Outcome } from "./notify.js"
import { firstDeliveredEmail, phoneUnreachableEmail, type WeeklyWorkspace, weeklySummaryEmail, welcomeEmail } from "./templates.js"

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS
/** A sign-in this soon after the account was created counts as the first one. */
export const WELCOME_WINDOW_MS = HOUR_MS
/** Another "isn't answering" email for the same phone and person waits at least this long. */
export const UNREACHABLE_COOLDOWN_MS = 12 * HOUR_MS
/** Weekly summaries go out on Mondays from this UTC hour. */
export const WEEKLY_HOUR_UTC = 8
/** Log rows older than this are deleted. */
export const LOG_RETENTION_MS = 180 * DAY_MS

const IdRow = Schema.Struct({ user_id: Schema.String })
const CreatedRow = Schema.Struct({ created_at: Schema.Number })
const ExistsRow = Schema.Struct({ x: Schema.Number })

export const workspaceQuery = (workspaceId: string) => `?workspaceId=${encodeURIComponent(workspaceId)}`

export const ownersOf = Effect.fn("notifications.ownersOf")(function* (workspaceId: string) {
  const rows = yield* (yield* Db).all(IdRow, sql("SELECT user_id FROM members WHERE workspace_id = ? AND role = 'owner' ORDER BY created_at", workspaceId))
  return rows.map((r) => r.user_id)
})

const exists = (statement: ReturnType<typeof sql>) => Db.use((db) => db.first(ExistsRow, statement)).pipe(Effect.map(Option.isSome))

// ── Welcome ──────────────────────────────────────────────────────────────────

/** Called on every sign-in; only an account created within the last hour gets it, once. */
export const sendWelcome = Effect.fn("notifications.sendWelcome")(function* (userId: string) {
  const now = yield* Clock.currentTimeMillis
  const user = yield* (yield* Db).first(CreatedRow, sql("SELECT created_at FROM users WHERE id = ?", userId))
  if (Option.isNone(user) || now - user.value.created_at > WELCOME_WINDOW_MS) return "skipped" satisfies Outcome
  const { appUrl } = yield* NotificationsConfig
  return yield* notify({
    key: `welcome:${userId}`,
    kind: "welcome",
    category: "onboarding",
    userId,
    workspaceId: null,
    ref: null,
    reason: "You're getting this because you created a Simline account.",
    content: (r) => welcomeEmail({ name: r.name, appUrl })
  })
})

// ── Phone unreachable ────────────────────────────────────────────────────────

export interface PresenceChange {
  readonly deviceId: string
  readonly online: boolean
  readonly presence?: Presence
  /** ISO time of the change; with the device id it names the incident. */
  readonly at: string
}

const DeviceRow = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  platform: Schema.String,
  workspace_id: Schema.String,
  workspace_name: Schema.String,
  revoked_at: Schema.NullOr(Schema.Number)
})

/**
 * A phone turned unreachable: its owners hear once per incident (the presence change's time
 * is in the key). A phone that keeps flapping emails at most every 12 hours. Unpaired phones,
 * phones refused as too old and phones that merely sleep never email.
 */
export const sendPhoneUnreachable = Effect.fn("notifications.sendPhoneUnreachable")(function* (event: PresenceChange) {
  // An app refused as too old is not unreachable: the dashboard and Telegram say
  // "update required". TODO: a dedicated "update the app" email.
  if (event.online || event.presence === "unpaired" || event.presence === "update_required") return []
  const db = yield* Db
  const device = yield* db.first(
    DeviceRow,
    sql(
      `SELECT d.id, d.name, d.platform, d.workspace_id, w.name AS workspace_name, d.revoked_at
       FROM devices d JOIN workspaces w ON w.id = d.workspace_id WHERE d.id = ?`,
      event.deviceId
    )
  )
  if (Option.isNone(device) || device.value.revoked_at !== null) return []
  const d = device.value
  const now = yield* Clock.currentTimeMillis
  const parsed = Date.parse(event.at)
  const since = Number.isNaN(parsed) ? now : parsed
  const { appUrl } = yield* NotificationsConfig
  const outcomes: Array<Outcome> = []
  for (const userId of yield* ownersOf(d.workspace_id)) {
    const key = `phone_unreachable:${d.id}:${event.at}:${userId}`
    if (yield* alreadyLogged(key)) {
      outcomes.push("duplicate")
      continue
    }
    const recent = yield* exists(
      sql(
        "SELECT 1 AS x FROM notifications WHERE kind = 'phone_unreachable' AND ref = ? AND user_id = ? AND status = 'sent' AND created_at > ? LIMIT 1",
        d.id,
        userId,
        now - UNREACHABLE_COOLDOWN_MS
      )
    )
    if (recent) {
      outcomes.push("duplicate")
      continue
    }
    outcomes.push(
      yield* notify({
        key,
        kind: "phone_unreachable",
        category: "phone_alerts",
        userId,
        workspaceId: d.workspace_id,
        ref: d.id,
        reason: `You're getting this because you own the Simline workspace ${d.workspace_name}.`,
        content: (r) =>
          phoneUnreachableEmail({
            name: r.name,
            deviceName: d.name,
            platform: d.platform === "macos" ? "macos" : "android",
            since,
            deviceUrl: `${appUrl}/devices/${encodeURIComponent(d.id)}${workspaceQuery(d.workspace_id)}`
          })
      })
    )
  }
  return outcomes
})

// ── First text delivered ─────────────────────────────────────────────────────

const NameRow = Schema.Struct({ name: Schema.String })
const MemberRow = Schema.Struct({ user_id: Schema.String })

/**
 * Called after every forward status move. Acts on the first outbound text of a workspace that
 * reaches a final, successful status (`delivered`, or `sent` from a device without delivery
 * reports). Workspaces that already had such a text before this shipped never get it.
 */
export const sendFirstDelivered = Effect.fn("notifications.sendFirstDelivered")(function* (stored: StoredMessage) {
  const m = stored.message
  if (m.direction !== "outbound" || !m.finalStatus || m.status === "failed") return []
  const ws = stored.workspaceId
  // Cheap checks first: already celebrated, or not the first.
  if (yield* exists(sql("SELECT 1 AS x FROM notifications WHERE kind = 'first_delivered' AND ref = ? AND status != 'failed' LIMIT 1", ws))) return []
  const earlier = yield* exists(
    sql(
      `SELECT 1 AS x FROM messages WHERE workspace_id = ? AND direction = 'outbound' AND id != ?
         AND (status = 'delivered' OR (status = 'sent' AND delivery_reports = 0)) AND created_at <= ? LIMIT 1`,
      ws,
      m.id,
      Date.parse(m.createdAt)
    )
  )
  if (earlier) return []
  const db = yield* Db
  const deviceName = m.deviceId
    ? Option.getOrNull(Option.map(yield* db.first(NameRow, sql("SELECT name FROM devices WHERE id = ?", m.deviceId)), (r) => r.name))
    : null
  const recipients = new Set(yield* ownersOf(ws))
  if (m.userId !== null) {
    const member = yield* db.first(MemberRow, sql("SELECT user_id FROM members WHERE workspace_id = ? AND user_id = ?", ws, m.userId))
    if (Option.isSome(member)) recipients.add(m.userId)
  }
  const { appUrl } = yield* NotificationsConfig
  const outcomes: Array<Outcome> = []
  for (const userId of recipients) {
    outcomes.push(
      yield* notify({
        key: `first_delivered:${ws}:${userId}`,
        kind: "first_delivered",
        category: "onboarding",
        userId,
        workspaceId: ws,
        ref: ws,
        reason: "You're getting this because you're setting up Simline.",
        content: (r) =>
          firstDeliveredEmail({
            name: r.name,
            contact: m.contact,
            deviceName,
            delivered: m.status === "delivered",
            appUrl,
            workspaceQuery: workspaceQuery(ws)
          })
      })
    )
  }
  return outcomes
})

// ── Weekly summary ───────────────────────────────────────────────────────────

const WorkspaceRow = Schema.Struct({ id: Schema.String, name: Schema.String })
const StatsRow = Schema.Struct({
  sent: Schema.NullOr(Schema.Number),
  delivered: Schema.NullOr(Schema.Number),
  failed: Schema.NullOr(Schema.Number),
  received: Schema.NullOr(Schema.Number)
})
const CountRow = Schema.Struct({ n: Schema.Number })

/** The Monday (00:00 UTC) of the week `ms` is in. */
export const weekStart = (ms: number): number => {
  const day = new Date(ms).getUTCDay() // 0 = Sunday
  const midnight = ms - (ms % DAY_MS)
  return midnight - ((day + 6) % 7) * DAY_MS
}

/**
 * Mondays from 08:00 UTC: the last seven days (Monday to Sunday) to everyone who turned the
 * summary on. Runs every hour of the day so a missed run catches up; the key holds it to one.
 */
export const sendWeeklySummaries = Effect.fn("notifications.sendWeeklySummaries")(function* () {
  const now = yield* Clock.currentTimeMillis
  const date = new Date(now)
  if (date.getUTCDay() !== 1 || date.getUTCHours() < WEEKLY_HOUR_UTC) return 0
  const to = weekStart(now)
  const from = to - 7 * DAY_MS
  const week = new Date(to).toISOString().slice(0, 10)
  const db = yield* Db
  const { appUrl } = yield* NotificationsConfig
  const users = yield* db.all(
    IdRow,
    sql(
      `SELECT p.user_id FROM user_preferences p WHERE p.email_weekly_summary = 1
         AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.idempotency_key = 'weekly_summary:' || ? || ':' || p.user_id AND n.status != 'failed')`,
      week
    )
  )
  let sent = 0
  for (const { user_id: userId } of users) {
    const workspaces = yield* db.all(
      WorkspaceRow,
      sql("SELECT w.id, w.name FROM members m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = ? ORDER BY m.created_at", userId)
    )
    if (workspaces.length === 0) continue
    const summaries: Array<WeeklyWorkspace> = []
    for (const w of workspaces) {
      const stats = Option.getOrNull(
        yield* db.first(
          StatsRow,
          sql(
            `SELECT SUM(direction = 'outbound') AS sent, SUM(direction = 'outbound' AND status = 'delivered') AS delivered,
                    SUM(direction = 'outbound' AND status = 'failed') AS failed, SUM(direction = 'inbound') AS received
             FROM messages WHERE workspace_id = ? AND created_at >= ? AND created_at < ?`,
            w.id,
            from,
            to
          )
        )
      )
      const phones = Option.match(yield* db.first(CountRow, sql("SELECT COUNT(*) AS n FROM devices WHERE workspace_id = ? AND revoked_at IS NULL", w.id)), {
        onNone: () => 0,
        onSome: (r) => r.n
      })
      summaries.push({
        name: w.name,
        sent: stats?.sent ?? 0,
        delivered: stats?.delivered ?? 0,
        failed: stats?.failed ?? 0,
        received: stats?.received ?? 0,
        phones,
        extraFacts: yield* (yield* WorkspacePolicy).summaryFacts(w.id),
        url: `${appUrl}/messages${workspaceQuery(w.id)}`
      })
    }
    const outcome = yield* notify({
      key: `weekly_summary:${week}:${userId}`,
      kind: "weekly_summary",
      category: "weekly_summary",
      userId,
      workspaceId: null,
      ref: week,
      reason: "You're getting this because you turned on the weekly summary.",
      content: (r) => weeklySummaryEmail({ name: r.name, from, to, workspaces: summaries })
    })
    if (outcome === "sent") sent++
  }
  return sent
})

/** Deletes log rows past {@link LOG_RETENTION_MS}. */
export const pruneLog = Effect.fn("notifications.pruneLog")(function* () {
  const now = yield* Clock.currentTimeMillis
  return (yield* (yield* Db).run(sql("DELETE FROM notifications WHERE created_at < ?", now - LOG_RETENTION_MS))).changes
})
