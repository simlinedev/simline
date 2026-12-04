/**
 * The delivery engine against the real migrations on node:sqlite (the outbox trigger included),
 * with a settable clock and a scripted HTTP/Queue runtime: outbox atomicity, fan-out filters,
 * signing, the retry schedule, dead-lettering, auto-disable, replay and at-least-once recovery.
 */
import { Clock, Effect, Option, Schema } from "effect"
import { beforeEach, describe, expect, it } from "vitest"
import type { Db } from "../auth/Db.js"
import { MessagesRepo } from "../messages/MessagesRepo.js"
import { attemptDelivery, dispatchPending, recordDevicePresence, sweep } from "./engine.js"
import { AUTO_DISABLE_AFTER_MS, MAX_ATTEMPTS, RETRY_DELAYS_SECONDS, type WebhookPayload } from "./model.js"
import { findDelivery, insertEndpoint, insertReplay, insertTestDelivery, listAttempts, findEndpoint } from "./repo.js"
import { verifySignature } from "./signature.js"
import { engineTestLayer, FakeRuntime, openMemoryDb, settableClock } from "./testing.js"
import type { WebhookRuntime } from "./WebhookRuntime.js"

const T0 = Date.parse("2026-11-28T10:00:00Z")
const SECRET = "whsec_engine_test_secret_0123456789"

let db: Db["Service"]
let raw: Awaited<ReturnType<typeof openMemoryDb>>["raw"]
let rt: FakeRuntime
let now: number

const run = <A, E>(effect: Effect.Effect<A, E, Db | MessagesRepo | WebhookRuntime>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(engineTestLayer(db, rt)),
      Effect.provideService(Clock.Clock, settableClock(() => now))
    )
  )

const query = <T extends Record<string, unknown>>(sqlText: string, ...params: Array<string | number | null>) =>
  raw.prepare(sqlText).all(...params).map((r) => ({ ...r }) as unknown as T)

const seedWorkspace = (ws: string, devices: ReadonlyArray<string>) => {
  raw.prepare("INSERT INTO users (id, email, created_at) VALUES (?, ?, ?)").run(`usr_${ws}`, `owner-${ws}@example.com`, T0)
  raw.prepare("INSERT INTO workspaces (id, name, created_at) VALUES (?, ?, ?)").run(ws, ws, T0)
  raw.prepare("INSERT INTO members (workspace_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)").run(ws, `usr_${ws}`, T0)
  for (const d of devices) {
    raw
      .prepare(
        `INSERT INTO devices (id, workspace_id, name, model, manufacturer, android_version, app_version, app_version_code, created_at)
         VALUES (?, ?, ?, 'Pixel', 'Google', '15', '1.0', 1, ?)`
      )
      .run(d, ws, `Phone ${d}`, T0)
  }
}

const endpoint = (ws: string, input: { events?: ReadonlyArray<string>; deviceIds?: ReadonlyArray<string> | null; url?: string } = {}) =>
  run(
    insertEndpoint(
      ws,
      {
        url: input.url ?? "https://hooks.example.com/simline",
        description: null,
        events: input.events ?? ["message.received", "message.sent", "message.delivered", "message.failed", "device.online", "device.offline"],
        deviceIds: input.deviceIds ?? null,
        enabled: true
      },
      SECRET,
      now
    )
  )

const withRepo = <A, E>(f: (repo: MessagesRepo["Service"]) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    return yield* f(yield* MessagesRepo)
  })

let msgCounter = 0
const outbound = async (ws: string, deviceId: string, opts: { channel?: "sms" | "imessage" | "sms_or_imessage"; deliveryReports?: boolean } = {}) => {
  const id = `msg_${++msgCounter}`
  await run(
    withRepo((repo) =>
      repo.insertOutbound(
        { id, workspaceId: ws, deviceId, simSlot: 0, to: "+251911234567", body: "hi", apiKeyId: null, userId: null, agentId: null, idempotencyKey: null, channel: opts.channel ?? "sms", deliveryReports: opts.deliveryReports ?? true },
        0
      )
    )
  )
  return id
}
const status = (id: string, state: "sent" | "delivered" | "failed") =>
  run(withRepo((repo) => repo.recordState({ id, attempt: 1, state, at: now })))
const inbound = (ws: string, deviceId: string, localId: string, channel: "sms" | "imessage" = "sms") =>
  run(
    withRepo((repo) =>
      repo.insertInbound({ id: `msg_in_${localId}`, workspaceId: ws, deviceId, localId, simSlot: 0, from: "+251911000000", body: "hey", receivedAt: now, channel })
    )
  )

const deliveriesOf = (endpointId: string) =>
  query<{ id: string; event_id: string; status: string; attempts: number }>(
    "SELECT id, event_id, status, attempts FROM webhook_deliveries WHERE endpoint_id = ? ORDER BY created_at, id",
    endpointId
  )
const eventTypesOf = (endpointId: string) =>
  query<{ type: string }>(
    "SELECT e.type FROM webhook_deliveries d JOIN webhook_events e ON e.id = d.event_id WHERE d.endpoint_id = ? ORDER BY e.created_at, e.type",
    endpointId
  ).map((r) => r.type)
const failing500 = () => ({ ok: false, statusCode: 500, error: null, snippet: "boom", latencyMs: 3 })

beforeEach(async () => {
  ;({ db, raw } = await openMemoryDb())
  rt = new FakeRuntime()
  now = T0
  seedWorkspace("ws_a", ["dev_a", "dev_b"])
  seedWorkspace("ws_quiet", ["dev_q"])
})

describe("transactional outbox", () => {
  it("writes the webhook event in the same transaction as the status change, only for workspaces with endpoints", async () => {
    await endpoint("ws_a")
    const a = await outbound("ws_a", "dev_a")
    const q = await outbound("ws_quiet", "dev_q")
    expect(query("SELECT * FROM webhook_events")).toHaveLength(0) // queued has no webhook
    await status(a, "sent")
    await status(q, "sent")
    const events = query<{ id: string; type: string; workspace_id: string; dispatched_at: number | null }>("SELECT * FROM webhook_events")
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: "message.sent", workspace_id: "ws_a", dispatched_at: null })
    expect(events[0]!.id).toMatch(/^evt_[0-9a-f]{32}$/)
    // A redelivered (duplicate) status adds nothing.
    await status(a, "sent")
    expect(query("SELECT * FROM webhook_events")).toHaveLength(1)
  })

  it("at-least-once: if the Worker dies after the write (no hook), the sweeper still delivers it", async () => {
    const e = await endpoint("ws_a")
    const id = await outbound("ws_a", "dev_a")
    await status(id, "delivered") // stored; the hook never ran
    expect(rt.enqueued).toEqual([])
    await run(sweep())
    const [delivery] = deliveriesOf(e)
    expect(delivery).toMatchObject({ status: "pending" })
    expect(rt.enqueued).toEqual([{ deliveryId: delivery!.id }])
    // Dispatching again (a second sweeper / a late hook) creates no duplicate delivery.
    await run(dispatchPending(null))
    await run(sweep())
    expect(deliveriesOf(e)).toHaveLength(1)
  })

  it("re-enqueues deliveries whose Queue message was lost", async () => {
    const e = await endpoint("ws_a")
    rt.queueDown = true
    await status(await outbound("ws_a", "dev_a"), "sent")
    await run(dispatchPending("ws_a"))
    expect(rt.enqueued).toEqual([])
    rt.queueDown = false
    await run(sweep())
    expect(rt.enqueued).toEqual([]) // not overdue yet: its message may still be in flight
    now += 3 * 60_000
    await run(sweep())
    expect(rt.enqueued.map((j) => j.deliveryId)).toEqual([deliveriesOf(e)[0]!.id])
  })
})

describe("fan-out filters", () => {
  it("delivers each event only to endpoints whose event and device filters match", async () => {
    const all = await endpoint("ws_a")
    const inboundOnly = await endpoint("ws_a", { events: ["message.received"] })
    const deviceB = await endpoint("ws_a", { deviceIds: ["dev_b"] })
    await status(await outbound("ws_a", "dev_a"), "sent")
    await inbound("ws_a", "dev_b", "in_1")
    await run(recordDevicePresence({ deviceId: "dev_b", online: true, at: new Date(now).toISOString() }))
    await run(dispatchPending("ws_a"))
    expect(eventTypesOf(all)).toEqual(["device.online", "message.received", "message.sent"])
    expect(eventTypesOf(inboundOnly)).toEqual(["message.received"])
    expect(eventTypesOf(deviceB)).toEqual(["device.online", "message.received"])
  })

  it("device presence events have stable ids, so a redelivered presence event is not duplicated", async () => {
    const e = await endpoint("ws_a", { events: ["device.offline"] })
    const presence = { deviceId: "dev_a", online: false, presence: "unreachable", at: "2026-11-28T10:00:00.000Z" }
    await run(recordDevicePresence(presence))
    await run(recordDevicePresence(presence))
    expect(query("SELECT id FROM webhook_events")).toHaveLength(1)
    const [delivery] = deliveriesOf(e)
    await run(attemptDelivery(delivery!.id))
    const payload = JSON.parse(rt.posted[0]!.body) as WebhookPayload
    expect(payload).toMatchObject({ type: "device.offline", data: { deviceId: "dev_a", name: "Phone dev_a", status: "offline", presence: "unreachable" } })
  })
})

describe("delivery", () => {
  it("POSTs { id, type, createdAt, data } signed with Simline-Signature and the event id headers", async () => {
    const e = await endpoint("ws_a")
    const msgId = await outbound("ws_a", "dev_a")
    await status(msgId, "delivered")
    await run(dispatchPending("ws_a"))
    const [delivery] = deliveriesOf(e)
    const result = await run(attemptDelivery(delivery!.id))
    expect(result.retryInSeconds).toBeNull()
    const [post] = rt.posted
    const payload = JSON.parse(post!.body) as WebhookPayload & { data: { id: string; status: string } }
    expect(Object.keys(payload)).toEqual(["id", "type", "createdAt", "data"])
    expect(payload).toMatchObject({ id: delivery!.event_id, type: "message.delivered", data: { id: msgId, status: "delivered" } })
    expect(post!.headers).toMatchObject({
      "Content-Type": "application/json",
      "Simline-Event-Id": delivery!.event_id,
      "Simline-Event-Type": "message.delivered",
      "Simline-Delivery-Id": delivery!.id,
      "Simline-Attempt": "1"
    })
    expect(await verifySignature(SECRET, post!.headers["Simline-Signature"]!, post!.body, Math.floor(now / 1000))).toBe(true)
    expect(deliveriesOf(e)[0]).toMatchObject({ status: "succeeded", attempts: 1 })
    // A duplicate job for a finished delivery does nothing.
    await run(attemptDelivery(delivery!.id))
    expect(rt.posted).toHaveLength(1)
  })

  it("message data carries channel and finalStatus (an iPhone through Simline for Mac: sent is final)", async () => {
    const e = await endpoint("ws_a")
    const macMsg = await outbound("ws_a", "dev_a", { channel: "imessage", deliveryReports: false })
    await status(macMsg, "sent")
    const androidMsg = await outbound("ws_a", "dev_a")
    await status(androidMsg, "sent")
    await inbound("ws_a", "dev_a", "in1", "imessage")
    await run(dispatchPending("ws_a"))
    for (const d of deliveriesOf(e)) await run(attemptDelivery(d.id))
    const data = rt.posted.map(
      (p) => (JSON.parse(p.body) as { type: string; data: { id: string; channel: string; finalStatus: boolean } }).data
    )
    expect(data.find((d) => d.id === macMsg)).toMatchObject({ channel: "imessage", finalStatus: true })
    expect(data.find((d) => d.id === androidMsg)).toMatchObject({ channel: "sms", finalStatus: false })
    expect(data.find((d) => d.id === "msg_in_in1")).toMatchObject({ channel: "imessage", finalStatus: true })
  })

  it("retries non-2xx/timeouts on the backoff schedule, then dead-letters after 8 attempts; the event id never changes", async () => {
    const e = await endpoint("ws_a")
    await status(await outbound("ws_a", "dev_a"), "sent")
    await run(dispatchPending("ws_a"))
    const [delivery] = deliveriesOf(e)
    let n = 0
    rt.respond = () => (++n % 2 === 0 ? { ok: false, statusCode: null, error: "timeout", snippet: null, latencyMs: 10_000 } : failing500())
    const delays: Array<number | null> = []
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      // Not due yet: a duplicate/early job is dropped without an attempt.
      if (attempt > 1) {
        expect((await run(attemptDelivery(delivery!.id))).attempt).toBeNull()
        now += delays.at(-1)! * 1000
      }
      const result = await run(attemptDelivery(delivery!.id))
      expect(result.attempt?.attempt).toBe(attempt)
      delays.push(result.retryInSeconds)
    }
    expect(delays).toEqual([...RETRY_DELAYS_SECONDS, null])
    expect(rt.posted).toHaveLength(MAX_ATTEMPTS)
    expect(new Set(rt.posted.map((p) => p.headers["Simline-Event-Id"]))).toEqual(new Set([delivery!.event_id]))
    expect(new Set(rt.posted.map((p) => p.body)).size).toBe(1) // byte-identical body on every retry
    expect(rt.posted.map((p) => p.headers["Simline-Attempt"])).toEqual(["1", "2", "3", "4", "5", "6", "7", "8"])
    const final = await run(findDelivery("ws_a", delivery!.id))
    expect(Option.getOrThrow(final)).toMatchObject({ status: "failed", attempts: 8, nextAttemptAt: null, lastError: "timeout" })
    const log = await run(listAttempts(e))
    expect(log.map((a) => a.attempt)).toEqual([8, 7, 6, 5, 4, 3, 2, 1])
    expect(log[1]).toMatchObject({ ok: false, statusCode: 500, responseSnippet: "boom" })
  })

  it("a delivery being attempted (leased) is not attempted twice concurrently", async () => {
    const e = await endpoint("ws_a")
    await status(await outbound("ws_a", "dev_a"), "sent")
    await run(dispatchPending("ws_a"))
    const [delivery] = deliveriesOf(e)
    raw.prepare("UPDATE webhook_deliveries SET lease_until = ? WHERE id = ?").run(now + 30_000, delivery!.id)
    expect((await run(attemptDelivery(delivery!.id))).attempt).toBeNull()
    now += 61_000 // lease expired: the attempt crashed; take it over
    expect((await run(attemptDelivery(delivery!.id))).attempt?.ok).toBe(true)
  })

  it("replay delivers the same event id again as a new delivery", async () => {
    const e = await endpoint("ws_a")
    await status(await outbound("ws_a", "dev_a"), "failed")
    await run(dispatchPending("ws_a"))
    const [original] = deliveriesOf(e)
    await run(attemptDelivery(original!.id))
    const delivered = Option.getOrThrow(await run(findDelivery("ws_a", original!.id)))
    const replayId = await run(insertReplay(delivered, "ws_a", now))
    await run(attemptDelivery(replayId))
    expect(rt.posted).toHaveLength(2)
    expect(rt.posted[1]!.headers["Simline-Event-Id"]).toBe(original!.event_id)
    expect(rt.posted[1]!.headers["Simline-Delivery-Id"]).toBe(replayId)
    expect(rt.posted[1]!.body).toBe(rt.posted[0]!.body)
    expect(Option.getOrThrow(await run(findDelivery("ws_a", replayId)))).toMatchObject({ replayOf: original!.id, status: "succeeded" })
  })

  it("keeps the last 100 attempts per endpoint", async () => {
    const e = await endpoint("ws_a")
    const row = Option.getOrThrow(await run(findEndpoint("ws_a", e)))
    for (let i = 0; i < 103; i++) await run(Effect.flatMap(insertTestDelivery(row, "webhook.test", { i }, now), attemptDelivery))
    const log = await run(listAttempts(e))
    expect(log).toHaveLength(100)
    expect(query<{ n: number }>("SELECT COUNT(*) AS n FROM webhook_attempts")[0]!.n).toBe(100)
  })
})

describe("auto-disable", () => {
  it("disables an endpoint after 3 days of continuous failure, emails the owners and fails its pending deliveries", async () => {
    const e = await endpoint("ws_a")
    rt.respond = failing500
    const attemptNext = async () => {
      await status(await outbound("ws_a", "dev_a"), "sent")
      await run(dispatchPending("ws_a"))
      const pending = deliveriesOf(e).filter((d) => d.status === "pending" && d.attempts === 0)
      for (const d of pending) await run(attemptDelivery(d.id))
    }
    await attemptNext()
    expect(Option.getOrThrow(await run(findEndpoint("ws_a", e))).failing_since).toBe(T0)

    // A success in between resets the clock.
    now = T0 + 2 * 24 * 3600_000
    rt.respond = () => ({ ok: true, statusCode: 204, error: null, snippet: null, latencyMs: 1 })
    await attemptNext()
    expect(Option.getOrThrow(await run(findEndpoint("ws_a", e))).failing_since).toBeNull()

    rt.respond = failing500
    const start = now
    await attemptNext()
    now = start + AUTO_DISABLE_AFTER_MS - 1000
    await attemptNext()
    expect(Option.getOrThrow(await run(findEndpoint("ws_a", e))).enabled).toBe(1)
    expect(rt.emails).toEqual([])

    now = start + AUTO_DISABLE_AFTER_MS
    await attemptNext()
    const disabled = Option.getOrThrow(await run(findEndpoint("ws_a", e)))
    expect(disabled).toMatchObject({ enabled: 0, disabled_reason: "failing" })
    expect(rt.emails).toHaveLength(1)
    expect(rt.emails[0]).toMatchObject({ to: "owner-ws_a@example.com", subject: "Simline webhook endpoint disabled" })
    expect(rt.emails[0]!.text).toContain(e)
    expect(deliveriesOf(e).filter((d) => d.status === "pending")).toEqual([])

    // No more events are recorded or delivered for a disabled endpoint.
    const posted = rt.posted.length
    await attemptNext()
    expect(rt.posted).toHaveLength(posted)
  })

  it("the sweeper disables endpoints that have been failing for 3 days even without new attempts", async () => {
    const e = await endpoint("ws_a")
    raw.prepare("UPDATE webhook_endpoints SET failing_since = ? WHERE id = ?").run(T0, e)
    now = T0 + AUTO_DISABLE_AFTER_MS
    await run(sweep())
    expect(Option.getOrThrow(await run(findEndpoint("ws_a", e))).enabled).toBe(0)
    expect(rt.emails).toHaveLength(1)
    await run(sweep())
    expect(rt.emails).toHaveLength(1) // emailed once
  })
})

describe("test events", () => {
  it("are delivered once, ignore filters and don't count toward endpoint health", async () => {
    const e = await endpoint("ws_a", { events: ["message.received"], deviceIds: ["dev_b"] })
    rt.respond = failing500
    const row = Option.getOrThrow(await run(findEndpoint("ws_a", e)))
    const id = await run(insertTestDelivery(row, "webhook.test", { hello: true }, now))
    const result = await run(attemptDelivery(id))
    expect(result.retryInSeconds).toBeNull()
    expect(Option.getOrThrow(await run(findDelivery("ws_a", id)))).toMatchObject({ status: "failed", attempts: 1, lastStatusCode: 500 })
    expect(Option.getOrThrow(await run(findEndpoint("ws_a", e))).failing_since).toBeNull()
    expect(Schema.is(Schema.String)(rt.posted[0]!.headers["Simline-Signature"])).toBe(true)
  })
})
