/**
 * The webhook delivery engine.
 *
 *   change in D1 ──(same transaction)──► webhook_events (outbox, pending)
 *        │                                     │ dispatchPending: fan out to matching endpoints
 *        │                                     ▼
 *        │                               webhook_deliveries (pending) ──► simline-webhooks Queue
 *        │                                     │ attemptDelivery: claim (lease), sign, POST
 *        ▼                                     ▼
 *   emitMessageEvent ── fast path ──►  succeeded | pending + next_attempt_at | failed (dead-letter)
 *
 * D1 is the source of truth; the Queue only schedules attempts. `sweep` (cron, every minute)
 * re-dispatches outbox rows nobody dispatched (e.g. the Worker died between the write and the
 * hook), re-enqueues overdue deliveries whose Queue message was lost, auto-disables endpoints
 * failing for 3 days and prunes old events. Every step is idempotent, so delivery is
 * at-least-once with a stable `evt_` id.
 */
import { Clock, Effect, Option } from "effect"
import { newId } from "../auth/crypto.js"
import { Db, type Statement } from "../auth/Db.js"
import { MessagesRepo } from "../messages/MessagesRepo.js"
import {
  afterFailure,
  AUTO_DISABLE_AFTER_MS,
  EVENT_RETENTION_MS,
  matchesFilters,
  shouldAutoDisable,
  TEST_EVENT_TYPE,
  type WebhookPayload
} from "./model.js"
import {
  type AttemptRecord,
  claimDelivery,
  disableFailingEndpoint,
  type EventRow,
  failingEndpointIds,
  freshDeliveryIds,
  insertDelivery,
  insertPresenceEvent,
  listEndpointRows,
  markEventDispatched,
  overdueDeliveryIds,
  ownerEmails,
  pendingEvents,
  pruneEvents,
  recordAttempt,
  signingSecrets,
  toEndpoint
} from "./repo.js"
import { signatureHeader } from "./signature.js"
import { WebhookRuntime } from "./WebhookRuntime.js"

const DISPATCH_BATCH = 50
/** A pending delivery this overdue with no attempt in flight lost its Queue message. */
const OVERDUE_MS = 2 * 60_000

/** The payload `data` of an outbox event: frozen at dispatch, the message as it is then. */
const eventData = Effect.fn("webhooks.eventData")(function* (event: EventRow) {
  if (event.data !== null) return event.data
  if (event.message_id === null) return JSON.stringify(null)
  const message = yield* (yield* MessagesRepo).find(event.workspace_id, event.message_id)
  return JSON.stringify(Option.getOrElse(message, () => ({ id: event.message_id })))
})

/**
 * Fans pending outbox events (of one workspace, or all) out to their matching endpoints:
 * creates one delivery per (event, endpoint), marks the events dispatched (one transaction),
 * then enqueues the new deliveries. Returns how many events it handled.
 */
export const dispatchPending = Effect.fn("webhooks.dispatchPending")(function* (workspaceId: string | null) {
  const db = yield* Db
  const runtime = yield* WebhookRuntime
  const events = yield* pendingEvents(workspaceId, DISPATCH_BATCH)
  if (events.length === 0) return 0
  const now = yield* Clock.currentTimeMillis
  const endpointsByWorkspace = new Map<string, ReadonlyArray<ReturnType<typeof toEndpoint>>>()
  const statements: Array<Statement> = []
  for (const event of events) {
    let endpoints = endpointsByWorkspace.get(event.workspace_id)
    if (endpoints === undefined) {
      endpoints = (yield* listEndpointRows(event.workspace_id)).map(toEndpoint).filter((e) => e.enabled)
      endpointsByWorkspace.set(event.workspace_id, endpoints)
    }
    for (const endpoint of endpoints) {
      if (!matchesFilters(endpoint, { type: event.type, deviceId: event.device_id })) continue
      statements.push(
        insertDelivery({ id: newId("whd"), endpointId: endpoint.id, eventId: event.id, workspaceId: event.workspace_id, replayOf: null }, now)
      )
    }
    statements.push(markEventDispatched(event.id, yield* eventData(event), now))
  }
  yield* db.batch(statements)
  // If this fails (or the Worker dies here), the deliveries stay pending and `sweep` enqueues them.
  const fresh = yield* freshDeliveryIds(events.map((e) => e.id))
  yield* runtime.enqueue(fresh.map((deliveryId) => ({ deliveryId }))).pipe(
    Effect.catchTag("WebhookQueueError", (e) => Effect.logWarning("webhook enqueue failed; the sweeper will retry", e.detail))
  )
  return events.length
})

/**
 * `device.presence` from a DeviceSession → `device.online` / `device.offline` webhooks. Now
 * offline means unreachable (or unpaired), not merely asleep; `presence` is passed on.
 */
export const recordDevicePresence = Effect.fn("webhooks.recordDevicePresence")(function* (event: {
  readonly deviceId: string
  readonly online: boolean
  readonly presence?: string
  readonly at: string
}) {
  const now = yield* Clock.currentTimeMillis
  const workspaceId = yield* insertPresenceEvent(event.deviceId, event.online, event.at, now, event.presence)
  if (Option.isSome(workspaceId)) yield* dispatchPending(workspaceId.value).pipe(Effect.catchTag("DbError", logDispatchFailure))
})

const logDispatchFailure = (e: { readonly cause: unknown }) =>
  Effect.logWarning("webhook dispatch failed; the sweeper will retry", String(e.cause))

/** Result of handling one delivery job. `retryInSeconds`: schedule the next attempt. */
export interface AttemptResult {
  readonly retryInSeconds: number | null
  readonly attempt: AttemptRecord | null
}

/**
 * Makes one attempt at a delivery if it is due and nobody else holds it, records it, and
 * decides what's next (retry with backoff, success, dead-letter, auto-disable).
 */
export const attemptDelivery = Effect.fn("webhooks.attemptDelivery")(function* (deliveryId: string) {
  const runtime = yield* WebhookRuntime
  const now = yield* Clock.currentTimeMillis
  const claimed = yield* claimDelivery(deliveryId, now)
  if (Option.isNone(claimed)) return { retryInSeconds: null, attempt: null } satisfies AttemptResult
  const { delivery, endpoint, event } = claimed.value
  const isTest = event.type === TEST_EVENT_TYPE
  const attempt = delivery.attempts + 1

  let outcome: { ok: boolean; statusCode: number | null; error: string | null; snippet: string | null; latencyMs: number }
  if (endpoint.enabled !== 1 && !isTest) {
    outcome = { ok: false, statusCode: null, error: "endpoint_disabled", snippet: null, latencyMs: 0 }
  } else {
    const check = yield* runtime.checkUrl(endpoint.url)
    if (!check.ok) {
      outcome = { ok: false, statusCode: null, error: "blocked_url", snippet: check.reason, latencyMs: 0 }
    } else {
      const payload: WebhookPayload = {
        id: event.id,
        type: event.type,
        createdAt: new Date(event.created_at).toISOString(),
        data: JSON.parse(event.data ?? "null") as unknown
      }
      const body = JSON.stringify(payload)
      const signature = yield* Effect.promise(() => signatureHeader(signingSecrets(endpoint, now), Math.floor(now / 1000), body))
      outcome = yield* runtime.post(check.url.toString(), {
        "Content-Type": "application/json",
        "User-Agent": "Simline-Webhooks/1.0 (+https://simline.dev)",
        "Simline-Event-Id": event.id,
        "Simline-Event-Type": event.type,
        "Simline-Delivery-Id": delivery.id,
        "Simline-Attempt": String(attempt),
        "Simline-Signature": signature
      }, body)
    }
  }

  const at = yield* Clock.currentTimeMillis
  const next = outcome.ok || endpoint.enabled !== 1 ? null : afterFailure(attempt, event.type)
  const nextAttemptAt = next?._tag === "Retry" ? at + next.delaySeconds * 1000 : null
  const record: AttemptRecord = { delivery, endpointId: endpoint.id, event, attempt, ...outcome, at }
  const failingSince = yield* recordAttempt(record, nextAttemptAt, !isTest && endpoint.enabled === 1)
  if (!outcome.ok && !isTest && endpoint.enabled === 1 && shouldAutoDisable(failingSince, at)) {
    yield* autoDisable(endpoint.id, at)
    return { retryInSeconds: null, attempt: record } satisfies AttemptResult
  }
  return { retryInSeconds: next?._tag === "Retry" ? next.delaySeconds : null, attempt: record } satisfies AttemptResult
})

/** Disables a failing endpoint (once) and emails the workspace owners. */
const autoDisable = Effect.fn("webhooks.autoDisable")(function* (endpointId: string, now: number) {
  const runtime = yield* WebhookRuntime
  const disabled = yield* disableFailingEndpoint(endpointId, now)
  if (Option.isNone(disabled)) return
  const endpoint = disabled.value
  yield* Effect.logWarning("webhook endpoint auto-disabled after 3 days of failures", endpoint.id)
  for (const to of yield* ownerEmails(endpoint.workspace_id)) {
    yield* runtime.notify(
      to,
      "Simline webhook endpoint disabled",
      [
        `Deliveries to your webhook endpoint ${endpoint.url} (${endpoint.id}) have failed for more than 3 days, so we disabled it.`,
        "Pending deliveries were marked failed; you can replay them from the delivery log once the endpoint works again.",
        `Fix the endpoint, then re-enable it in the dashboard: ${runtime.appUrl}`
      ].join("\n\n")
    )
  }
})

/**
 * Cron safety net (every minute): dispatch stragglers, re-enqueue overdue deliveries,
 * auto-disable endpoints failing for 3 days, prune events older than 30 days.
 */
export const sweep = Effect.fn("webhooks.sweep")(function* () {
  const runtime = yield* WebhookRuntime
  for (let i = 0; i < 10; i++) {
    if ((yield* dispatchPending(null)) < DISPATCH_BATCH) break
  }
  const now = yield* Clock.currentTimeMillis
  const overdue = yield* overdueDeliveryIds(now - OVERDUE_MS, now)
  yield* runtime.enqueue(overdue.map((deliveryId) => ({ deliveryId }))).pipe(
    Effect.catchTag("WebhookQueueError", (e) => Effect.logWarning("webhook re-enqueue failed", e.detail))
  )
  for (const id of yield* failingEndpointIds(now - AUTO_DISABLE_AFTER_MS)) yield* autoDisable(id, now)
  yield* pruneEvents(now - EVENT_RETENTION_MS)
  return { overdue: overdue.length }
})
