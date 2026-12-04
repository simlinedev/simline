/**
 * D1 access for webhooks (migrations/0004_webhooks.sql): endpoints, the event outbox,
 * deliveries and the attempt log. Plain Effect functions over `Db`.
 */
import { Effect, Option, Schema } from "effect"
import { newId, sha256Hex } from "../auth/crypto.js"
import { Db, sql, type Statement } from "../auth/Db.js"
import { ATTEMPT_LOG_SIZE, LEASE_MS } from "./model.js"

const withDb = <A, E, R>(f: (db: Db["Service"]) => Effect.Effect<A, E, R>): Effect.Effect<A, E, R | Db> =>
  Effect.gen(function* () {
    return yield* f(yield* Db)
  })

const iso = (ms: number) => new Date(ms).toISOString()
const isoOrNull = (ms: number | null) => (ms === null ? null : iso(ms))
const words = (value: string | null): ReadonlyArray<string> | null =>
  value === null ? null : value.split(" ").filter((w) => w !== "")

// ── Endpoints ────────────────────────────────────────────────────────────────

const EndpointRow = Schema.Struct({
  id: Schema.String,
  workspace_id: Schema.String,
  url: Schema.String,
  description: Schema.NullOr(Schema.String),
  events: Schema.String,
  device_ids: Schema.NullOr(Schema.String),
  enabled: Schema.Number,
  disabled_reason: Schema.NullOr(Schema.String),
  secret: Schema.String,
  previous_secret: Schema.NullOr(Schema.String),
  previous_secret_expires_at: Schema.NullOr(Schema.Number),
  failing_since: Schema.NullOr(Schema.Number),
  created_at: Schema.Number,
  updated_at: Schema.Number
})
export type EndpointRow = typeof EndpointRow.Type
const ENDPOINT_COLUMNS = Object.keys(EndpointRow.fields).join(", ")

/** An endpoint as the API returns it (never the secret). */
export interface WebhookEndpoint {
  readonly id: string
  readonly workspaceId: string
  readonly url: string
  readonly description: string | null
  readonly events: ReadonlyArray<string>
  /** null = every device. */
  readonly deviceIds: ReadonlyArray<string> | null
  readonly enabled: boolean
  /** `failing` when auto-disabled after 3 days of failed deliveries. */
  readonly disabledReason: string | null
  /** Start of the current run of failed attempts (null when the last attempt succeeded). */
  readonly failingSince: string | null
  /** First characters of the secret, to recognise it. */
  readonly secretPrefix: string
  readonly createdAt: string
  readonly updatedAt: string
}

export const toEndpoint = (row: EndpointRow): WebhookEndpoint => ({
  id: row.id,
  workspaceId: row.workspace_id,
  url: row.url,
  description: row.description,
  events: words(row.events) ?? [],
  deviceIds: words(row.device_ids),
  enabled: row.enabled === 1,
  disabledReason: row.disabled_reason,
  failingSince: isoOrNull(row.failing_since),
  secretPrefix: row.secret.slice(0, 10),
  createdAt: iso(row.created_at),
  updatedAt: iso(row.updated_at)
})

/** Secrets to sign with: the current one, plus the rotated-out one during its grace period. */
export const signingSecrets = (row: EndpointRow, now: number): ReadonlyArray<string> =>
  row.previous_secret !== null && (row.previous_secret_expires_at ?? 0) > now ? [row.secret, row.previous_secret] : [row.secret]

export const findEndpoint = (workspaceId: string, id: string) =>
  withDb((db) =>
    db.first(EndpointRow, sql(`SELECT ${ENDPOINT_COLUMNS} FROM webhook_endpoints WHERE id = ? AND workspace_id = ?`, id, workspaceId))
  )

export const listEndpointRows = (workspaceId: string) =>
  withDb((db) =>
    db.all(EndpointRow, sql(`SELECT ${ENDPOINT_COLUMNS} FROM webhook_endpoints WHERE workspace_id = ? ORDER BY created_at, id`, workspaceId))
  )

export interface EndpointInput {
  readonly url: string
  readonly description: string | null
  readonly events: ReadonlyArray<string>
  readonly deviceIds: ReadonlyArray<string> | null
  readonly enabled: boolean
}

const joinOrNull = (values: ReadonlyArray<string> | null) => (values === null ? null : values.join(" "))

export const insertEndpoint = Effect.fn("webhooks.insertEndpoint")(function* (
  workspaceId: string,
  input: EndpointInput,
  secret: string,
  now: number
) {
  const db = yield* Db
  const id = newId("whe")
  yield* db.run(
    sql(
      `INSERT INTO webhook_endpoints (id, workspace_id, url, description, events, device_ids, enabled, secret, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      workspaceId,
      input.url,
      input.description,
      input.events.join(" "),
      joinOrNull(input.deviceIds),
      input.enabled ? 1 : 0,
      secret,
      now,
      now
    )
  )
  return id
})

/** Saves an edited endpoint. Re-enabling clears the auto-disable state. */
export const updateEndpoint = Effect.fn("webhooks.updateEndpoint")(function* (row: EndpointRow, input: EndpointInput, now: number) {
  const db = yield* Db
  const reenabled = input.enabled && row.enabled === 0
  yield* db.run(
    sql(
      `UPDATE webhook_endpoints SET url = ?, description = ?, events = ?, device_ids = ?, enabled = ?,
         disabled_reason = CASE WHEN ? THEN NULL ELSE disabled_reason END,
         failing_since = CASE WHEN ? THEN NULL ELSE failing_since END,
         updated_at = ?
       WHERE id = ?`,
      input.url,
      input.description,
      input.events.join(" "),
      joinOrNull(input.deviceIds),
      input.enabled ? 1 : 0,
      input.enabled ? 1 : 0,
      reenabled ? 1 : 0,
      now,
      row.id
    )
  )
})

export const deleteEndpoint = (id: string) =>
  withDb((db) => db.run(sql("DELETE FROM webhook_endpoints WHERE id = ?", id)))

export const rotateSecret = Effect.fn("webhooks.rotateSecret")(function* (
  row: EndpointRow,
  secret: string,
  graceSeconds: number,
  now: number
) {
  const db = yield* Db
  yield* db.run(
    sql(
      `UPDATE webhook_endpoints SET secret = ?, previous_secret = ?, previous_secret_expires_at = ?, updated_at = ? WHERE id = ?`,
      secret,
      graceSeconds > 0 ? row.secret : null,
      graceSeconds > 0 ? now + graceSeconds * 1000 : null,
      now,
      row.id
    )
  )
})

const EmailRow = Schema.Struct({ email: Schema.String })
export const ownerEmails = (workspaceId: string) =>
  withDb((db) =>
    db.all(
      EmailRow,
      sql(
        "SELECT u.email FROM members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? AND m.role = 'owner'",
        workspaceId
      )
    )
  ).pipe(Effect.map((rows) => rows.map((r) => r.email)))

/**
 * Disables a continuously failing endpoint and dead-letters its pending deliveries. Returns
 * the endpoint if this call disabled it (so the owners are emailed once).
 */
export const disableFailingEndpoint = Effect.fn("webhooks.disableFailingEndpoint")(function* (id: string, now: number) {
  const db = yield* Db
  const disabled = yield* db.first(
    EndpointRow,
    sql(
      `UPDATE webhook_endpoints SET enabled = 0, disabled_reason = 'failing', updated_at = ?
       WHERE id = ? AND enabled = 1 RETURNING ${ENDPOINT_COLUMNS}`,
      now,
      id
    )
  )
  if (Option.isSome(disabled)) {
    yield* db.run(
      sql(
        `UPDATE webhook_deliveries SET status = 'failed', last_error = 'endpoint_disabled', next_attempt_at = NULL,
           lease_until = NULL, completed_at = ?, updated_at = ?
         WHERE endpoint_id = ? AND status = 'pending'`,
        now,
        now,
        id
      )
    )
  }
  return disabled
})

export const failingEndpointIds = (failingBefore: number) =>
  withDb((db) =>
    db.all(
      Schema.Struct({ id: Schema.String }),
      sql("SELECT id FROM webhook_endpoints WHERE enabled = 1 AND failing_since IS NOT NULL AND failing_since <= ? LIMIT 100", failingBefore)
    )
  ).pipe(Effect.map((rows) => rows.map((r) => r.id)))

// ── Events (outbox) ──────────────────────────────────────────────────────────

const EventRow = Schema.Struct({
  id: Schema.String,
  workspace_id: Schema.String,
  type: Schema.String,
  message_id: Schema.NullOr(Schema.String),
  device_id: Schema.NullOr(Schema.String),
  data: Schema.NullOr(Schema.String),
  created_at: Schema.Number,
  dispatched_at: Schema.NullOr(Schema.Number)
})
export type EventRow = typeof EventRow.Type
const EVENT_COLUMNS = Object.keys(EventRow.fields).join(", ")

export const pendingEvents = (workspaceId: string | null, limit: number) =>
  withDb((db) =>
    db.all(
      EventRow,
      workspaceId === null
        ? sql(`SELECT ${EVENT_COLUMNS} FROM webhook_events WHERE dispatched_at IS NULL ORDER BY created_at, id LIMIT ?`, limit)
        : sql(
            `SELECT ${EVENT_COLUMNS} FROM webhook_events WHERE dispatched_at IS NULL AND workspace_id = ?
             ORDER BY created_at, id LIMIT ?`,
            workspaceId,
            limit
          )
    )
  )

const DeviceRow = Schema.Struct({ workspace_id: Schema.String, name: Schema.String })

/**
 * Records a `device.online` / `device.offline` event in the outbox (only when the workspace
 * has an enabled endpoint). The id is derived from the change itself, so a redelivered
 * presence event can't create a second webhook event. Returns the workspace, if known.
 */
export const insertPresenceEvent = Effect.fn("webhooks.insertPresenceEvent")(function* (
  deviceId: string,
  online: boolean,
  at: string,
  now: number,
  /** `connected`, `unreachable` or `unpaired`; left out when the event had none. */
  presence?: string
) {
  const db = yield* Db
  const device = yield* db.first(DeviceRow, sql("SELECT workspace_id, name FROM devices WHERE id = ?", deviceId))
  if (Option.isNone(device)) return Option.none<string>()
  const id = `evt_${(yield* Effect.promise(() => sha256Hex(`${deviceId}|${online}|${at}`))).slice(0, 32)}`
  const data = JSON.stringify({
    deviceId,
    name: device.value.name,
    status: online ? "online" : "offline",
    ...(presence === undefined ? {} : { presence }),
    at
  })
  yield* db.run(
    sql(
      `INSERT INTO webhook_events (id, workspace_id, type, device_id, data, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6
       WHERE EXISTS (SELECT 1 FROM webhook_endpoints WHERE workspace_id = ?2 AND enabled = 1)
       ON CONFLICT(id) DO NOTHING`,
      id,
      device.value.workspace_id,
      online ? "device.online" : "device.offline",
      deviceId,
      data,
      now
    )
  )
  return Option.some(device.value.workspace_id)
})

/** Inserts a test event (already dispatched) and its single delivery. */
export const insertTestDelivery = Effect.fn("webhooks.insertTestDelivery")(function* (
  endpoint: EndpointRow,
  type: string,
  data: unknown,
  now: number
) {
  const db = yield* Db
  const eventId = newId("evt")
  const deliveryId = newId("whd")
  yield* db.batch([
    sql(
      `INSERT INTO webhook_events (id, workspace_id, type, data, created_at, dispatched_at) VALUES (?, ?, ?, ?, ?, ?)`,
      eventId,
      endpoint.workspace_id,
      type,
      JSON.stringify(data),
      now,
      now
    ),
    insertDelivery({ id: deliveryId, endpointId: endpoint.id, eventId, workspaceId: endpoint.workspace_id, replayOf: null }, now)
  ])
  return deliveryId
})

// ── Deliveries ───────────────────────────────────────────────────────────────

export const insertDelivery = (
  d: { readonly id: string; readonly endpointId: string; readonly eventId: string; readonly workspaceId: string; readonly replayOf: string | null },
  now: number
): Statement =>
  sql(
    `INSERT INTO webhook_deliveries (id, endpoint_id, event_id, workspace_id, replay_of, status, attempts, next_attempt_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)
     ON CONFLICT DO NOTHING`,
    d.id,
    d.endpointId,
    d.eventId,
    d.workspaceId,
    d.replayOf,
    now,
    now,
    now
  )

export const markEventDispatched = (eventId: string, data: string | null, now: number): Statement =>
  sql("UPDATE webhook_events SET data = COALESCE(data, ?), dispatched_at = ? WHERE id = ?", data, now, eventId)

const DeliveryRow = Schema.Struct({
  id: Schema.String,
  endpoint_id: Schema.String,
  event_id: Schema.String,
  workspace_id: Schema.String,
  replay_of: Schema.NullOr(Schema.String),
  status: Schema.Literals(["pending", "succeeded", "failed"]),
  attempts: Schema.Number,
  next_attempt_at: Schema.NullOr(Schema.Number),
  lease_until: Schema.NullOr(Schema.Number),
  last_status_code: Schema.NullOr(Schema.Number),
  last_error: Schema.NullOr(Schema.String),
  created_at: Schema.Number,
  updated_at: Schema.Number,
  completed_at: Schema.NullOr(Schema.Number)
})
export type DeliveryRow = typeof DeliveryRow.Type
const DELIVERY_COLUMNS = Object.keys(DeliveryRow.fields).join(", ")
const prefixed = (alias: string, columns: string) =>
  columns
    .split(",")
    .map((c) => `${alias}.${c.trim()}`)
    .join(", ")

const DeliveryWithEventRow = Schema.Struct({ ...DeliveryRow.fields, event_type: Schema.String })

export interface WebhookDelivery {
  readonly id: string
  readonly endpointId: string
  readonly eventId: string
  readonly eventType: string
  /** The original delivery this one replays. */
  readonly replayOf: string | null
  /** `failed` = dead-lettered after the last attempt (or the endpoint was disabled). */
  readonly status: "pending" | "succeeded" | "failed"
  readonly attempts: number
  readonly nextAttemptAt: string | null
  readonly lastStatusCode: number | null
  readonly lastError: string | null
  readonly createdAt: string
  readonly completedAt: string | null
}

const toDelivery = (row: typeof DeliveryWithEventRow.Type): WebhookDelivery => ({
  id: row.id,
  endpointId: row.endpoint_id,
  eventId: row.event_id,
  eventType: row.event_type,
  replayOf: row.replay_of,
  status: row.status,
  attempts: row.attempts,
  nextAttemptAt: row.status === "pending" ? isoOrNull(row.next_attempt_at) : null,
  lastStatusCode: row.last_status_code,
  lastError: row.last_error,
  createdAt: iso(row.created_at),
  completedAt: isoOrNull(row.completed_at)
})

const deliverySelect = `SELECT ${prefixed("d", DELIVERY_COLUMNS)}, e.type AS event_type
  FROM webhook_deliveries d JOIN webhook_events e ON e.id = d.event_id`

export const findDelivery = (workspaceId: string, id: string) =>
  withDb((db) =>
    db.first(DeliveryWithEventRow, sql(`${deliverySelect} WHERE d.id = ? AND d.workspace_id = ?`, id, workspaceId))
  ).pipe(Effect.map(Option.map(toDelivery)))

export const listDeliveries = (endpointId: string, limit: number) =>
  withDb((db) =>
    db.all(DeliveryWithEventRow, sql(`${deliverySelect} WHERE d.endpoint_id = ? ORDER BY d.created_at DESC, d.id DESC LIMIT ?`, endpointId, limit))
  ).pipe(Effect.map((rows) => rows.map(toDelivery)))

/** Pending deliveries of these events that were never attempted: the ones to enqueue now. */
export const freshDeliveryIds = (eventIds: ReadonlyArray<string>) =>
  eventIds.length === 0
    ? Effect.succeed<ReadonlyArray<string>>([])
    : withDb((db) =>
        db.all(
          Schema.Struct({ id: Schema.String }),
          sql(
            `SELECT id FROM webhook_deliveries WHERE status = 'pending' AND attempts = 0 AND lease_until IS NULL
             AND event_id IN (${eventIds.map(() => "?").join(", ")})`,
            ...eventIds
          )
        )
      ).pipe(Effect.map((rows) => rows.map((r) => r.id)))

/** Pending deliveries whose attempt is overdue and not in flight: their Queue message was lost. */
export const overdueDeliveryIds = (dueBefore: number, now: number) =>
  withDb((db) =>
    db.all(
      Schema.Struct({ id: Schema.String }),
      sql(
        `SELECT id FROM webhook_deliveries WHERE status = 'pending' AND next_attempt_at <= ?
         AND (lease_until IS NULL OR lease_until < ?) ORDER BY next_attempt_at LIMIT 200`,
        dueBefore,
        now
      )
    )
  ).pipe(Effect.map((rows) => rows.map((r) => r.id)))

/** Everything an attempt needs, loaded when the delivery is claimed. */
export interface ClaimedDelivery {
  readonly delivery: DeliveryRow
  readonly endpoint: EndpointRow
  readonly event: EventRow
}

/** A Queue message may arrive slightly early; attempts this close to due time go ahead. */
export const CLAIM_SLACK_MS = 5_000

/**
 * Atomically takes a due, pending delivery for one attempt (sets a lease). None when it is
 * done, not due yet or already being attempted: the caller drops its Queue message, since
 * whoever attempts it schedules the next one (and the sweeper recovers lost ones).
 */
export const claimDelivery = Effect.fn("webhooks.claimDelivery")(function* (id: string, now: number) {
  const db = yield* Db
  const claimed = yield* db.first(
    DeliveryRow,
    sql(
      `UPDATE webhook_deliveries SET lease_until = ?, updated_at = ?
       WHERE id = ? AND status = 'pending' AND next_attempt_at <= ? AND (lease_until IS NULL OR lease_until < ?)
       RETURNING ${DELIVERY_COLUMNS}`,
      now + LEASE_MS,
      now,
      id,
      now + CLAIM_SLACK_MS,
      now
    )
  )
  if (Option.isNone(claimed)) return Option.none<ClaimedDelivery>()
  const endpoint = yield* db.first(EndpointRow, sql(`SELECT ${ENDPOINT_COLUMNS} FROM webhook_endpoints WHERE id = ?`, claimed.value.endpoint_id))
  const event = yield* db.first(EventRow, sql(`SELECT ${EVENT_COLUMNS} FROM webhook_events WHERE id = ?`, claimed.value.event_id))
  if (Option.isNone(endpoint) || Option.isNone(event)) return Option.none<ClaimedDelivery>()
  return Option.some<ClaimedDelivery>({ delivery: claimed.value, endpoint: endpoint.value, event: event.value })
})

export interface AttemptRecord {
  readonly delivery: DeliveryRow
  readonly endpointId: string
  readonly event: EventRow
  readonly attempt: number
  readonly ok: boolean
  readonly statusCode: number | null
  readonly error: string | null
  readonly latencyMs: number
  readonly snippet: string | null
  readonly at: number
}

/**
 * Logs an attempt (keeping the endpoint's last 100) and moves the delivery on: `succeeded`,
 * pending again at `nextAttemptAt`, or `failed` (dead-letter, `nextAttemptAt` null). Test
 * deliveries leave the endpoint's failure tracking alone.
 */
export const recordAttempt = Effect.fn("webhooks.recordAttempt")(function* (
  a: AttemptRecord,
  nextAttemptAt: number | null,
  countsForHealth: boolean
) {
  const db = yield* Db
  const status = a.ok ? "succeeded" : nextAttemptAt === null ? "failed" : "pending"
  const statements: Array<Statement> = [
    sql(
      `INSERT INTO webhook_attempts (endpoint_id, delivery_id, event_id, event_type, attempt, ok, status_code, error, latency_ms, response_snippet, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      a.endpointId,
      a.delivery.id,
      a.event.id,
      a.event.type,
      a.attempt,
      a.ok ? 1 : 0,
      a.statusCode,
      a.error,
      a.latencyMs,
      a.snippet,
      a.at
    ),
    sql(
      `DELETE FROM webhook_attempts WHERE endpoint_id = ?1 AND id <= (
         SELECT id FROM webhook_attempts WHERE endpoint_id = ?1 ORDER BY id DESC LIMIT 1 OFFSET ?2)`,
      a.endpointId,
      ATTEMPT_LOG_SIZE
    ),
    sql(
      `UPDATE webhook_deliveries SET status = ?, attempts = ?, next_attempt_at = ?, lease_until = NULL,
         last_status_code = ?, last_error = ?, updated_at = ?, completed_at = ?
       WHERE id = ?`,
      status,
      a.attempt,
      status === "pending" ? nextAttemptAt : null,
      a.statusCode,
      a.ok ? null : (a.error ?? `HTTP ${a.statusCode ?? "?"}`),
      a.at,
      status === "pending" ? null : a.at,
      a.delivery.id
    )
  ]
  if (countsForHealth) {
    statements.push(
      a.ok
        ? sql("UPDATE webhook_endpoints SET failing_since = NULL WHERE id = ?", a.endpointId)
        : sql("UPDATE webhook_endpoints SET failing_since = COALESCE(failing_since, ?) WHERE id = ?", a.at, a.endpointId)
    )
  }
  yield* db.batch(statements)
  const failingSince = yield* db.first(
    Schema.Struct({ failing_since: Schema.NullOr(Schema.Number) }),
    sql("SELECT failing_since FROM webhook_endpoints WHERE id = ?", a.endpointId)
  )
  return Option.match(failingSince, { onNone: () => null, onSome: (r) => r.failing_since })
})

/** A new delivery of the same event (same `evt_` id) to the same endpoint. */
export const insertReplay = Effect.fn("webhooks.insertReplay")(function* (original: WebhookDelivery, workspaceId: string, now: number) {
  const db = yield* Db
  const id = newId("whd")
  yield* db.run(insertDelivery({ id, endpointId: original.endpointId, eventId: original.eventId, workspaceId, replayOf: original.id }, now))
  return id
})

// ── Attempt log ──────────────────────────────────────────────────────────────

const AttemptRow = Schema.Struct({
  id: Schema.Number,
  delivery_id: Schema.String,
  event_id: Schema.String,
  event_type: Schema.String,
  attempt: Schema.Number,
  ok: Schema.Number,
  status_code: Schema.NullOr(Schema.Number),
  error: Schema.NullOr(Schema.String),
  latency_ms: Schema.Number,
  response_snippet: Schema.NullOr(Schema.String),
  at: Schema.Number
})

export interface WebhookAttempt {
  readonly id: number
  readonly deliveryId: string
  readonly eventId: string
  readonly eventType: string
  readonly attempt: number
  readonly ok: boolean
  readonly statusCode: number | null
  readonly error: string | null
  readonly latencyMs: number
  readonly responseSnippet: string | null
  readonly at: string
}

const toAttempt = (row: typeof AttemptRow.Type): WebhookAttempt => ({
  id: row.id,
  deliveryId: row.delivery_id,
  eventId: row.event_id,
  eventType: row.event_type,
  attempt: row.attempt,
  ok: row.ok === 1,
  statusCode: row.status_code,
  error: row.error,
  latencyMs: row.latency_ms,
  responseSnippet: row.response_snippet,
  at: iso(row.at)
})

const ATTEMPT_COLUMNS = Object.keys(AttemptRow.fields).join(", ")

export const listAttempts = (endpointId: string) =>
  withDb((db) =>
    db.all(AttemptRow, sql(`SELECT ${ATTEMPT_COLUMNS} FROM webhook_attempts WHERE endpoint_id = ? ORDER BY id DESC LIMIT ?`, endpointId, ATTEMPT_LOG_SIZE))
  ).pipe(Effect.map((rows) => rows.map(toAttempt)))

export const attemptsOfDelivery = (deliveryId: string) =>
  withDb((db) =>
    db.all(AttemptRow, sql(`SELECT ${ATTEMPT_COLUMNS} FROM webhook_attempts WHERE delivery_id = ? ORDER BY id`, deliveryId))
  ).pipe(Effect.map((rows) => rows.map(toAttempt)))

export const findEventPayloadRow = (eventId: string) =>
  withDb((db) => db.first(EventRow, sql(`SELECT ${EVENT_COLUMNS} FROM webhook_events WHERE id = ?`, eventId)))

// ── Retention ────────────────────────────────────────────────────────────────

/** Deletes outbox events (and, by cascade, their deliveries and attempts) older than `before`. */
export const pruneEvents = (before: number) =>
  withDb((db) =>
    db.run(
      sql(
        `DELETE FROM webhook_events WHERE id IN (
           SELECT e.id FROM webhook_events e WHERE e.created_at < ?
             AND NOT EXISTS (SELECT 1 FROM webhook_deliveries d WHERE d.event_id = e.id AND d.status = 'pending')
           LIMIT 500)`,
        before
      )
    )
  )
