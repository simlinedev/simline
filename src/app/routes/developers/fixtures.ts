/**
 * Test fixtures and an in-memory fake of the keys / webhooks / messages API for the
 * Developers page. Sample data only: Maya Okafor's workspace, 555 numbers.
 */
import type { ApiKey } from "../../api/keys"
import type { Message } from "../../api/messages"
import type { Device } from "../../api/schemas"
import type { Webhook, WebhookAttempt, WebhookDelivery } from "../../api/webhooks"
import { backOffice, frontDesk } from "../messages/fixtures"

export { backOffice, frontDesk }

const iso = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString()

export const apiKey = (over: Partial<ApiKey> & Pick<ApiKey, "id" | "name">): ApiKey => ({
  workspaceId: "ws_1",
  prefix: "sl_live_ab12",
  scopes: ["send", "read"],
  createdBy: "usr_1",
  createdAt: iso(60 * 24 * 12),
  lastUsedAt: iso(2),
  ...over
})

export const webhook = (over: Partial<Webhook> & Pick<Webhook, "id" | "url">): Webhook => ({
  workspaceId: "ws_1",
  description: null,
  events: ["message.received", "message.sent", "message.delivered", "message.failed", "device.online", "device.offline"],
  deviceIds: null,
  enabled: true,
  disabledReason: null,
  failingSince: null,
  secretPrefix: "whsec_9f3a",
  createdAt: iso(60 * 24 * 5),
  updatedAt: iso(60 * 24 * 5),
  ...over
})

export const delivery = (over: Partial<WebhookDelivery> & Pick<WebhookDelivery, "id" | "endpointId">): WebhookDelivery => ({
  eventId: `evt_${over.id.slice(4)}`,
  eventType: "message.delivered",
  replayOf: null,
  status: "succeeded",
  attempts: 1,
  nextAttemptAt: null,
  lastStatusCode: 200,
  lastError: null,
  createdAt: iso(4),
  completedAt: iso(4),
  ...over
})

export const attempt = (over: Partial<WebhookAttempt> & Pick<WebhookAttempt, "id" | "deliveryId">): WebhookAttempt => ({
  eventId: "evt_1",
  eventType: "message.delivered",
  attempt: 1,
  ok: true,
  statusCode: 200,
  error: null,
  latencyMs: 84,
  responseSnippet: "ok",
  at: iso(4),
  ...over
})

export const KEYS: ReadonlyArray<ApiKey> = [
  apiKey({ id: "key_prod", name: "Production backend", prefix: "sl_live_8f2a" }),
  apiKey({ id: "key_zap", name: "Zapier", prefix: "sl_live_c901", scopes: ["send"], lastUsedAt: iso(60 * 26) }),
  apiKey({ id: "key_local", name: "Local dev", prefix: "sl_live_77de", scopes: ["read"], lastUsedAt: null })
]

export const HOOKS: ReadonlyArray<Webhook> = [
  webhook({
    id: "whe_acme",
    url: "https://api.acme.dev/simline/events",
    description: "Order notifications",
    events: ["message.received", "message.delivered", "message.failed"]
  }),
  webhook({ id: "whe_hooks", url: "https://hooks.acme.dev/sms", failingSince: iso(95), secretPrefix: "whsec_41bc" }),
  webhook({
    id: "whe_old",
    url: "https://legacy.acme.dev/sms-webhook",
    enabled: false,
    disabledReason: "failing",
    failingSince: iso(60 * 24 * 3),
    deviceIds: ["dev_back"]
  })
]

export const DELIVERIES: ReadonlyArray<WebhookDelivery> = [
  delivery({ id: "whd_0003", endpointId: "whe_hooks", eventType: "message.received", status: "pending", attempts: 3, lastStatusCode: 500, nextAttemptAt: iso(-4), completedAt: null, createdAt: iso(13) }),
  delivery({ id: "whd_0002", endpointId: "whe_hooks", eventType: "message.delivered", status: "failed", attempts: 8, lastStatusCode: null, lastError: "timed out after 10 s", createdAt: iso(60 * 22) }),
  delivery({ id: "whd_0001", endpointId: "whe_hooks", eventType: "device.online", createdAt: iso(60 * 23) })
]

export const ATTEMPTS: ReadonlyArray<WebhookAttempt> = [
  attempt({ id: 9, deliveryId: "whd_0003", eventType: "message.received", attempt: 3, ok: false, statusCode: 500, latencyMs: 212, responseSnippet: '{"error":"database unavailable"}', at: iso(4) }),
  attempt({ id: 8, deliveryId: "whd_0003", eventType: "message.received", attempt: 2, ok: false, statusCode: 500, latencyMs: 198, responseSnippet: '{"error":"database unavailable"}', at: iso(11) }),
  attempt({ id: 7, deliveryId: "whd_0002", eventType: "message.delivered", attempt: 8, ok: false, statusCode: null, error: "timed out after 10 s", latencyMs: 10_000, responseSnippet: null, at: iso(60) }),
  attempt({ id: 1, deliveryId: "whd_0001", eventType: "device.online", ok: true, latencyMs: 84, at: iso(60 * 23) })
]

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })

export interface Call {
  readonly method: string
  readonly path: string
  readonly search: string
  readonly body: unknown
}

/** A fake API with state: creates, revokes, patches and replays change what later reads return. */
export const createFakeApi = (opts: {
  readonly keys?: ReadonlyArray<ApiKey>
  readonly hooks?: ReadonlyArray<Webhook>
  readonly deliveries?: ReadonlyArray<WebhookDelivery>
  readonly attempts?: ReadonlyArray<WebhookAttempt>
  readonly devices?: ReadonlyArray<Device>
  /** Statuses `GET /v1/messages/{id}` walks through, one per read. */
  readonly messageStatuses?: ReadonlyArray<Message["status"]>
} = {}) => {
  let keys = [...(opts.keys ?? KEYS)]
  let hooks = [...(opts.hooks ?? HOOKS)]
  let deliveries = [...(opts.deliveries ?? DELIVERIES)]
  const attempts = [...(opts.attempts ?? ATTEMPTS)]
  const devices = opts.devices ?? [frontDesk, backOffice]
  const statuses = [...(opts.messageStatuses ?? ["dispatched", "accepted", "sent", "delivered"])]
  let sent: Message | null = null
  const calls: Array<Call> = []

  const handle = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input), "http://localhost")
    const method = init?.method ?? "GET"
    const body = init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined
    const path = url.pathname
    calls.push({ method, path, search: url.search, body })
    const b = (body ?? {}) as Record<string, unknown>
    const seg = path.split("/")

    if (path.endsWith("/devices")) return json({ devices })

    if (path === "/v1/keys" && method === "GET") return json({ keys })
    if (path === "/v1/keys" && method === "POST") {
      const created: ApiKey = apiKey({
        id: "key_new",
        name: String(b.name),
        prefix: "sl_live_Zx9Q",
        scopes: (b.scopes as ApiKey["scopes"]) ?? ["send", "read"],
        createdAt: new Date().toISOString(),
        lastUsedAt: null
      })
      keys = [created, ...keys]
      return json({ ...created, key: "sl_live_test_key" }, 201)
    }
    if (path.startsWith("/v1/keys/") && method === "DELETE") {
      keys = keys.filter((k) => k.id !== seg[3])
      return new Response(null, { status: 204 })
    }

    if (path === "/v1/webhooks" && method === "GET") return json({ webhooks: hooks })
    if (path === "/v1/webhooks" && method === "POST") {
      const created = webhook({
        id: "whe_new",
        url: String(b.url),
        events: b.events as Array<string>,
        deviceIds: (b.deviceIds as Array<string> | null) ?? null,
        description: (b.description as string | null) ?? null,
        secretPrefix: "whsec_N3wS",
        createdAt: new Date().toISOString()
      })
      hooks = [...hooks, created]
      return json({ ...created, secret: "whsec_test_new" }, 201)
    }
    if (path.startsWith("/v1/webhooks/")) {
      const id = seg[3] ?? ""
      const hook = hooks.find((h) => h.id === id)
      if (!hook) return json({ error: "not_found", message: "webhook not found" }, 404)
      const action = seg[4]
      if (!action && method === "PATCH") {
        const next = { ...hook, ...b, ...(b.enabled === true ? { disabledReason: null, failingSince: null } : {}) } as Webhook
        hooks = hooks.map((h) => (h.id === id ? next : h))
        return json(next)
      }
      if (!action && method === "DELETE") {
        hooks = hooks.filter((h) => h.id !== id)
        return new Response(null, { status: 204 })
      }
      if (action === "rotate-secret") {
        const grace = typeof b.graceSeconds === "number" ? b.graceSeconds : 86_400
        const next = { ...hook, secretPrefix: "whsec_R0ta" }
        hooks = hooks.map((h) => (h.id === id ? next : h))
        return json({
          ...next,
          secret: "whsec_test_rotated",
          previousSecretExpiresAt: grace > 0 ? new Date(Date.now() + grace * 1000).toISOString() : null
        })
      }
      if (action === "test") {
        const d = delivery({ id: "whd_test", endpointId: id, eventType: "webhook.test", createdAt: new Date().toISOString() })
        deliveries = [d, ...deliveries]
        return json({ delivery: d, attempt: attempt({ id: 100, deliveryId: d.id, eventType: "webhook.test", latencyMs: 91 }) })
      }
      if (action === "deliveries") return json({ deliveries: deliveries.filter((d) => d.endpointId === id) })
      if (action === "attempts") {
        const ids = new Set(deliveries.filter((d) => d.endpointId === id).map((d) => d.id))
        return json({ attempts: attempts.filter((a) => ids.has(a.deliveryId)) })
      }
    }
    if (path.startsWith("/v1/webhook-deliveries/") && seg[4] === "replay" && method === "POST") {
      const original = deliveries.find((d) => d.id === seg[3])
      if (!original) return json({ error: "not_found", message: "delivery not found" }, 404)
      const replay = delivery({ ...original, id: "whd_replay", replayOf: original.id, status: "pending", attempts: 0, lastStatusCode: null, lastError: null, createdAt: new Date().toISOString(), completedAt: null })
      deliveries = [replay, ...deliveries]
      return json(replay, 202)
    }

    if (path === "/v1/messages" && method === "POST") {
      const now = new Date().toISOString()
      sent = {
        id: "msg_test",
        direction: "outbound",
        status: "queued",
        contact: String(b.to),
        body: String(b.body),
        deviceId: "dev_front",
        simSlot: 0,
        parts: 1,
        attempt: 1,
        errorCode: null,
        idempotencyKey: String(b.idempotencyKey),
        createdAt: now,
        updatedAt: now,
        sentAt: null,
        deliveredAt: null,
        readAt: null
      }
      return json(sent, 202)
    }
    if (path.startsWith("/v1/messages/") && sent) {
      const status = statuses.shift() ?? sent.status
      sent = { ...sent, status, errorCode: status === "failed" ? "RESULT_ERROR_NO_SERVICE" : null }
      return json({ ...sent, events: [{ state: "queued", attempt: 1, at: sent.createdAt }] })
    }
    if (path.startsWith("/v1/conversations")) return json({ conversations: [], nextCursor: null })
    return json({ error: "not_found", message: `unmocked ${method} ${path}` }, 404)
  }

  return { handle, calls }
}
