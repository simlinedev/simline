/**
 * `/v1/webhooks*` and `/v1/webhook-deliveries/*`. The dashboard's session, or an
 * API key with both `read` and `send` (a webhook receives message bodies and can be pointed
 * anywhere, so it needs a full-access key). Everything is scoped to the caller's workspace;
 * ids from another workspace are 404.
 */
import { Clock, Effect, Option, Schema } from "effect"
import { Db, sql } from "../auth/Db.js"
import { BadRequest, Forbidden, NotFound } from "../auth/errors.js"
import { decodeJsonBody, json, noContent } from "../auth/http.js"
import { requireCaller } from "../http/caller.js"
import type { ApiRoute } from "../http/router.js"
import type { Handler } from "../http/types.js"
import { attemptDelivery } from "./engine.js"
import {
  ALL_EVENT_TYPES,
  DEFAULT_ROTATION_GRACE_SECONDS,
  MAX_ENDPOINTS_PER_WORKSPACE,
  TEST_EVENT_TYPE,
  WebhookEventType
} from "./model.js"
import {
  attemptsOfDelivery,
  deleteEndpoint,
  type EndpointInput,
  type EndpointRow,
  findDelivery,
  findEndpoint,
  findEventPayloadRow,
  insertEndpoint,
  insertReplay,
  insertTestDelivery,
  listAttempts,
  listDeliveries,
  listEndpointRows,
  rotateSecret,
  toEndpoint,
  updateEndpoint
} from "./repo.js"
import { newWebhookSecret } from "./signature.js"
import { WebhookRuntime } from "./WebhookRuntime.js"

const Url = Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(2048)))
const Events = Schema.Array(WebhookEventType).pipe(Schema.check(Schema.isMinLength(1)))
const DeviceIds = Schema.NullOr(
  Schema.Array(Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(100)))).pipe(
    Schema.check(Schema.isMinLength(1), Schema.isMaxLength(50))
  )
)
const Description = Schema.NullOr(Schema.String.pipe(Schema.check(Schema.isMaxLength(200))))

const CreateBody = Schema.Struct({
  url: Url,
  events: Schema.optionalKey(Events),
  deviceIds: Schema.optionalKey(DeviceIds),
  description: Schema.optionalKey(Description),
  enabled: Schema.optionalKey(Schema.Boolean)
})

const UpdateBody = Schema.Struct({
  url: Schema.optionalKey(Url),
  events: Schema.optionalKey(Events),
  deviceIds: Schema.optionalKey(DeviceIds),
  description: Schema.optionalKey(Description),
  enabled: Schema.optionalKey(Schema.Boolean)
})

const RotateBody = Schema.Struct({
  /** How long the old secret keeps signing (second `v1=`). 0 = revoke it now. Max 7 days. */
  graceSeconds: Schema.optionalKey(Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 7 * 86400 }))))
})

/** Session, or an API key with `read` and `send`. */
const requireWebhookCaller = Effect.fn("webhooks.requireCaller")(function* (request: Request) {
  const caller = yield* requireCaller(request, "read")
  if (!caller.scopes.includes("send")) return yield* new Forbidden({ reason: "webhooks need an API key with the read and send scopes" })
  return caller
})

const endpointOr404 = Effect.fn("webhooks.endpointOr404")(function* (workspaceId: string, id: string) {
  const row = yield* findEndpoint(workspaceId, id)
  if (Option.isNone(row)) return yield* new NotFound({ what: "webhook" })
  return row.value
})

/** Normalises and checks a URL (SSRF guard); 400 with the reason otherwise. */
const checkedUrl = Effect.fn("webhooks.checkedUrl")(function* (raw: string) {
  const check = yield* (yield* WebhookRuntime).checkUrl(raw.trim())
  if (!check.ok) return yield* new BadRequest({ reason: check.reason })
  return check.url.toString()
})

/** Device filters must name devices of this workspace. */
const checkDevices = Effect.fn("webhooks.checkDevices")(function* (workspaceId: string, deviceIds: ReadonlyArray<string> | null) {
  if (deviceIds === null) return null
  const unique = [...new Set(deviceIds)]
  const known = yield* (yield* Db).all(
    Schema.Struct({ id: Schema.String }),
    sql(`SELECT id FROM devices WHERE workspace_id = ? AND id IN (${unique.map(() => "?").join(", ")})`, workspaceId, ...unique)
  )
  const missing = unique.filter((id) => !known.some((k) => k.id === id))
  if (missing.length > 0) return yield* new BadRequest({ reason: `unknown device: ${missing.join(", ")}` })
  return unique
})

const noStore = { "Cache-Control": "no-store" }

export const createWebhook: Handler = Effect.fn("webhooks.create")(function* (request) {
  const caller = yield* requireWebhookCaller(request)
  const body = yield* decodeJsonBody(request, CreateBody)
  if ((yield* listEndpointRows(caller.workspaceId)).length >= MAX_ENDPOINTS_PER_WORKSPACE) {
    return yield* new BadRequest({ reason: `a workspace can have at most ${MAX_ENDPOINTS_PER_WORKSPACE} webhooks` })
  }
  const input: EndpointInput = {
    url: yield* checkedUrl(body.url),
    description: body.description ?? null,
    events: [...new Set(body.events ?? ALL_EVENT_TYPES)],
    deviceIds: yield* checkDevices(caller.workspaceId, body.deviceIds ?? null),
    enabled: body.enabled ?? true
  }
  const secret = newWebhookSecret()
  const id = yield* insertEndpoint(caller.workspaceId, input, secret, yield* Clock.currentTimeMillis)
  const row = yield* endpointOr404(caller.workspaceId, id)
  // The secret is in this response (and the rotate response) only.
  return json({ ...toEndpoint(row), secret }, { status: 201, headers: noStore })
})

export const listWebhooks: Handler = Effect.fn("webhooks.list")(function* (request) {
  const caller = yield* requireWebhookCaller(request)
  return json({ webhooks: (yield* listEndpointRows(caller.workspaceId)).map(toEndpoint) })
})

export const getWebhook: Handler = Effect.fn("webhooks.get")(function* (request, [id = ""]) {
  const caller = yield* requireWebhookCaller(request)
  return json(toEndpoint(yield* endpointOr404(caller.workspaceId, id)))
})

export const updateWebhook: Handler = Effect.fn("webhooks.update")(function* (request, [id = ""]) {
  const caller = yield* requireWebhookCaller(request)
  const row = yield* endpointOr404(caller.workspaceId, id)
  const body = yield* decodeJsonBody(request, UpdateBody)
  const current = toEndpoint(row)
  const input: EndpointInput = {
    url: body.url === undefined ? row.url : yield* checkedUrl(body.url),
    description: body.description === undefined ? current.description : body.description,
    events: body.events === undefined ? current.events : [...new Set(body.events)],
    deviceIds: body.deviceIds === undefined ? current.deviceIds : yield* checkDevices(caller.workspaceId, body.deviceIds),
    enabled: body.enabled ?? current.enabled
  }
  yield* updateEndpoint(row, input, yield* Clock.currentTimeMillis)
  return json(toEndpoint(yield* endpointOr404(caller.workspaceId, id)))
})

export const deleteWebhook: Handler = Effect.fn("webhooks.delete")(function* (request, [id = ""]) {
  const caller = yield* requireWebhookCaller(request)
  const row = yield* endpointOr404(caller.workspaceId, id)
  yield* deleteEndpoint(row.id)
  return noContent()
})

export const rotateWebhookSecret: Handler = Effect.fn("webhooks.rotateSecret")(function* (request, [id = ""]) {
  const caller = yield* requireWebhookCaller(request)
  const row = yield* endpointOr404(caller.workspaceId, id)
  const text = yield* Effect.promise(() => request.text().catch(() => ""))
  const body =
    text.trim() === ""
      ? {}
      : yield* Schema.decodeUnknownEffect(Schema.fromJsonString(RotateBody))(text).pipe(
          Effect.mapError((e) => new BadRequest({ reason: e.message }))
        )
  const graceSeconds = body.graceSeconds ?? DEFAULT_ROTATION_GRACE_SECONDS
  const now = yield* Clock.currentTimeMillis
  const secret = newWebhookSecret()
  yield* rotateSecret(row, secret, graceSeconds, now)
  return json(
    {
      ...toEndpoint(yield* endpointOr404(caller.workspaceId, id)),
      secret,
      previousSecretExpiresAt: graceSeconds > 0 ? new Date(now + graceSeconds * 1000).toISOString() : null
    },
    { headers: noStore }
  )
})

/** Sends a `webhook.test` event now (one attempt, no retries) and returns how it went. */
export const testWebhook: Handler = Effect.fn("webhooks.test")(function* (request, [id = ""]) {
  const caller = yield* requireWebhookCaller(request)
  const row: EndpointRow = yield* endpointOr404(caller.workspaceId, id)
  const now = yield* Clock.currentTimeMillis
  const deliveryId = yield* insertTestDelivery(
    row,
    TEST_EVENT_TYPE,
    { webhookId: row.id, message: "This is a test event from Simline." },
    now
  )
  yield* attemptDelivery(deliveryId)
  const delivery = yield* findDelivery(caller.workspaceId, deliveryId)
  if (Option.isNone(delivery)) return yield* new NotFound({ what: "delivery" })
  const attempts = yield* attemptsOfDelivery(deliveryId)
  return json({ delivery: delivery.value, attempt: attempts.at(-1) ?? null })
})

const LOG_LIMIT = 100

export const listWebhookDeliveries: Handler = Effect.fn("webhooks.deliveries")(function* (request, [id = ""]) {
  const caller = yield* requireWebhookCaller(request)
  const row = yield* endpointOr404(caller.workspaceId, id)
  return json({ deliveries: yield* listDeliveries(row.id, LOG_LIMIT) })
})

export const listWebhookAttempts: Handler = Effect.fn("webhooks.attempts")(function* (request, [id = ""]) {
  const caller = yield* requireWebhookCaller(request)
  const row = yield* endpointOr404(caller.workspaceId, id)
  return json({ attempts: yield* listAttempts(row.id) })
})

export const getWebhookDelivery: Handler = Effect.fn("webhooks.delivery")(function* (request, [id = ""]) {
  const caller = yield* requireWebhookCaller(request)
  const delivery = yield* findDelivery(caller.workspaceId, id)
  if (Option.isNone(delivery)) return yield* new NotFound({ what: "delivery" })
  const event = yield* findEventPayloadRow(delivery.value.eventId)
  const payload = Option.match(event, {
    onNone: () => null,
    onSome: (e) => ({ id: e.id, type: e.type, createdAt: new Date(e.created_at).toISOString(), data: JSON.parse(e.data ?? "null") as unknown })
  })
  return json({ ...delivery.value, payload, attempts: yield* attemptsOfDelivery(id) })
})

/** Delivers the same event (same `evt_` id, so receivers can dedupe) again, as a new delivery. */
export const replayWebhookDelivery: Handler = Effect.fn("webhooks.replay")(function* (request, [id = ""]) {
  const caller = yield* requireWebhookCaller(request)
  const original = yield* findDelivery(caller.workspaceId, id)
  if (Option.isNone(original)) return yield* new NotFound({ what: "delivery" })
  const endpoint = yield* endpointOr404(caller.workspaceId, original.value.endpointId)
  if (endpoint.enabled !== 1) return yield* new BadRequest({ reason: "the webhook is disabled; enable it before replaying" })
  const replayId = yield* insertReplay(original.value, caller.workspaceId, yield* Clock.currentTimeMillis)
  yield* (yield* WebhookRuntime).enqueue([{ deliveryId: replayId }]).pipe(
    Effect.catchTag("WebhookQueueError", (e) => Effect.logWarning("replay enqueue failed; the sweeper will retry", e.detail))
  )
  const replay = yield* findDelivery(caller.workspaceId, replayId)
  if (Option.isNone(replay)) return yield* new NotFound({ what: "delivery" })
  return json(replay.value, { status: 202 })
})

export const webhookRoutes: ReadonlyArray<ApiRoute> = [
  { method: "POST", path: "/v1/webhooks", handler: createWebhook },
  { method: "GET", path: "/v1/webhooks", handler: listWebhooks },
  { method: "GET", path: "/v1/webhooks/{id}", handler: getWebhook },
  { method: "PATCH", path: "/v1/webhooks/{id}", handler: updateWebhook },
  { method: "DELETE", path: "/v1/webhooks/{id}", handler: deleteWebhook },
  { method: "POST", path: "/v1/webhooks/{id}/rotate-secret", handler: rotateWebhookSecret },
  { method: "POST", path: "/v1/webhooks/{id}/test", handler: testWebhook },
  { method: "GET", path: "/v1/webhooks/{id}/deliveries", handler: listWebhookDeliveries },
  { method: "GET", path: "/v1/webhooks/{id}/attempts", handler: listWebhookAttempts },
  { method: "GET", path: "/v1/webhook-deliveries/{id}", handler: getWebhookDelivery },
  { method: "POST", path: "/v1/webhook-deliveries/{id}/replay", handler: replayWebhookDelivery }
]
