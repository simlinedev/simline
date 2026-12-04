/**
 * /v1/webhooks* against the real Worker (workerd, local D1 with the outbox trigger, both
 * Queues and their consumers), a fake phone over a real WebSocket, and a local HTTP receiver
 * that verifies every signature. ENVIRONMENT=test allows http://127.0.0.1 receivers.
 */
import { createServer, type IncomingHttpHeaders, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { type ApiHarness, FakePhone, startApiHarness } from "../http/testing.js"
import { verifySignature } from "./signature.js"

interface Received {
  readonly path: string
  readonly headers: IncomingHttpHeaders
  readonly body: string
  readonly payload: { id: string; type: string; createdAt: string; data: Record<string, unknown> }
}

let h: ApiHarness
let receiver: Server
let receiverUrl: string
const received: Array<Received> = []
/** Status the receiver answers per path (default 200). */
const statusFor = new Map<string, number>()

beforeAll(async () => {
  receiver = createServer((req, res) => {
    let body = ""
    req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")))
    req.on("end", () => {
      const path = req.url ?? "/"
      received.push({ path, headers: req.headers, body, payload: JSON.parse(body) as Received["payload"] })
      const status = statusFor.get(path) ?? 200
      res.writeHead(status, { "Content-Type": "text/plain" }).end(status === 200 ? "thanks" : "nope")
    })
  })
  await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve))
  receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`
  h = await startApiHarness()
}, 120_000)
afterAll(async () => {
  await h?.server.close()
  receiver?.close()
})

let pathCounter = 0
const freshPath = () => `/hook-${++pathCounter}`
const at = (path: string) => received.filter((r) => r.path === path)
const iso = (ms: number) => new Date(ms).toISOString()

const json = async <T>(res: Response | Awaited<ReturnType<ApiHarness["fetch"]>>) => (await res.json()) as T

interface Webhook {
  id: string
  url: string
  events: Array<string>
  deviceIds: Array<string> | null
  enabled: boolean
  secret?: string
  secretPrefix: string
}

const createWebhook = async (key: string, body: Record<string, unknown>) => {
  const res = await h.api(key, "/v1/webhooks", { body })
  if (res.status !== 201) throw new Error(`create webhook failed: ${res.status} ${await res.text()}`)
  return json<Webhook & { secret: string }>(res)
}

const verified = async (r: Received, secret: string) =>
  verifySignature(secret, String(r.headers["simline-signature"]), r.body, Math.floor(Date.now() / 1000))

describe("/v1/webhooks CRUD", () => {
  it("creates (secret shown once), lists, reads, updates, rotates and deletes", async () => {
    const cookie = await h.newUser()
    const key = await h.createKey(cookie)
    const created = await createWebhook(key, { url: `${receiverUrl}/crud`, events: ["message.received"], description: "CRM" })
    expect(created.id).toMatch(/^whe_/)
    expect(created.secret).toMatch(/^whsec_/)
    expect(created).toMatchObject({ events: ["message.received"], deviceIds: null, enabled: true, secretPrefix: created.secret.slice(0, 10) })

    const list = await json<{ webhooks: Array<Webhook> }>(await h.api(key, "/v1/webhooks"))
    expect(list.webhooks.map((w) => w.id)).toEqual([created.id])
    expect(JSON.stringify(list)).not.toContain(created.secret)
    expect(JSON.stringify(await json(await h.api(key, `/v1/webhooks/${created.id}`)))).not.toContain(created.secret)

    const patched = await h.api(key, `/v1/webhooks/${created.id}`, { method: "PATCH", body: { events: ["message.sent", "device.offline"], enabled: false } })
    expect(patched.status).toBe(200)
    expect(await json(patched)).toMatchObject({ events: ["message.sent", "device.offline"], enabled: false, description: "CRM" })

    const rotated = await json<Webhook & { secret: string; previousSecretExpiresAt: string }>(
      await h.api(key, `/v1/webhooks/${created.id}/rotate-secret`, { method: "POST" })
    )
    expect(rotated.secret).toMatch(/^whsec_/)
    expect(rotated.secret).not.toBe(created.secret)
    expect(Date.parse(rotated.previousSecretExpiresAt) - Date.now()).toBeGreaterThan(23 * 3600_000)

    // The session (dashboard) sees the same endpoint.
    expect((await json<{ webhooks: Array<Webhook> }>(await h.fetch("/v1/webhooks", { cookie }))).webhooks).toHaveLength(1)

    expect((await h.api(key, `/v1/webhooks/${created.id}`, { method: "DELETE" })).status).toBe(204)
    expect((await h.api(key, `/v1/webhooks/${created.id}`)).status).toBe(404)
  })

  it("needs a key with read + send, and hides other workspaces' endpoints", async () => {
    const cookie = await h.newUser()
    const readOnly = await h.createKey(cookie, ["read"])
    const sendOnly = await h.createKey(cookie, ["send"])
    expect((await h.api(readOnly, "/v1/webhooks")).status).toBe(403)
    expect((await h.api(sendOnly, "/v1/webhooks")).status).toBe(403)
    expect((await h.fetch("/v1/webhooks")).status).toBe(401)

    const mine = await createWebhook(await h.createKey(cookie), { url: `${receiverUrl}/mine` })
    const otherKey = await h.createKey(await h.newUser())
    expect((await h.api(otherKey, `/v1/webhooks/${mine.id}`)).status).toBe(404)
    expect((await h.api(otherKey, `/v1/webhooks/${mine.id}/test`, { method: "POST" })).status).toBe(404)
  })

  it("rejects non-https, IP-literal, private and Simline URLs (SSRF), unknown events and foreign devices", async () => {
    const cookie = await h.newUser()
    const key = await h.createKey(cookie)
    const bad = async (body: Record<string, unknown>, reason: string) => {
      const res = await h.api(key, "/v1/webhooks", { body })
      expect(res.status, JSON.stringify(body)).toBe(400)
      expect((await json<{ message: string }>(res)).message).toContain(reason)
    }
    await bad({ url: "http://hooks.example.com/x" }, "https")
    await bad({ url: "https://10.0.0.1/x" }, "IP address")
    await bad({ url: "https://[::1]/x" }, "IP address")
    await bad({ url: "https://169.254.169.254/latest/meta-data" }, "IP address")
    await bad({ url: "https://localhost/x" }, "public host")
    await bad({ url: "https://metadata.internal/x" }, "public host")
    await bad({ url: "https://api.simline.dev/v1/messages" }, "Simline API")
    await bad({ url: "http://10.0.0.1:8080/x" }, "https")
    await bad({ url: `${receiverUrl}/x`, events: ["message.queued"] }, "")
    await bad({ url: `${receiverUrl}/x`, deviceIds: ["dev_someone_else"] }, "unknown device")
    const created = await createWebhook(key, { url: `${receiverUrl}/ok` })
    const patch = await h.api(key, `/v1/webhooks/${created.id}`, { method: "PATCH", body: { url: "https://192.168.1.1/" } })
    expect(patch.status).toBe(400)
  })
})

describe("delivery end to end", () => {
  it("phone online → send → sent/delivered → inbound → unpaired (offline), each signed, filtered by event and device", async () => {
    const cookie = await h.newUser()
    const key = await h.createKey(cookie)
    const device = await h.pairDevice(cookie)
    const other = await h.pairDevice(cookie)
    const allPath = freshPath()
    const inboundPath = freshPath()
    const otherDevicePath = freshPath()
    const all = await createWebhook(key, { url: `${receiverUrl}${allPath}` })
    const inboundOnly = await createWebhook(key, { url: `${receiverUrl}${inboundPath}`, events: ["message.received"] })
    await createWebhook(key, { url: `${receiverUrl}${otherDevicePath}`, deviceIds: [other.deviceId] })

    const phone = await FakePhone.connect(h.baseUrl, device.deviceToken)
    phone.hello()
    await h.until(async () => (at(allPath).some((r) => r.payload.type === "device.online") ? true : undefined))

    const message = await h.sendMessage(key, { to: "+251911234567", body: "webhook me" })
    await phone.waitFor((f) => f["type"] === "send" && f["id"] === message.id)
    phone.send({ type: "ack", id: message.id })
    phone.send({ type: "status", id: message.id, attempt: 1, state: "sent", parts: 1, at: iso(Date.now()) })
    phone.send({ type: "status", id: message.id, attempt: 1, state: "delivered", parts: 1, at: iso(Date.now() + 1000) })
    const localId = `in_${Date.now()}`
    phone.send({ type: "inbound", localId, from: "+251911234567", body: "got it", simSlot: 0, receivedAt: iso(Date.now()) })
    await phone.waitFor((f) => f["type"] === "inboundAck" && f["localId"] === localId)
    await h.until(async () => (at(allPath).length >= 4 ? true : undefined))
    // A closed socket is only "asleep" and sends nothing; unpairing reports offline.
    expect((await h.fetch(`/v1/devices/${device.deviceId}`, { method: "DELETE", cookie })).status).toBe(204)
    await h.until(async () => (at(allPath).some((r) => r.payload.type === "device.offline") ? true : undefined))
    phone.close()

    const types = at(allPath).map((r) => r.payload.type)
    expect([...types].sort()).toEqual(["device.offline", "device.online", "message.delivered", "message.received", "message.sent"])
    for (const r of at(allPath)) {
      expect(await verified(r, all.secret), r.payload.type).toBe(true)
      expect(r.headers["simline-event-id"]).toBe(r.payload.id)
      expect(r.payload.id).toMatch(/^evt_/)
      expect(r.headers["content-type"]).toBe("application/json")
    }
    const delivered = at(allPath).find((r) => r.payload.type === "message.delivered")!
    expect(delivered.payload.data).toMatchObject({ id: message.id, status: "delivered", deviceId: device.deviceId })
    const online = at(allPath).find((r) => r.payload.type === "device.online")!
    expect(online.payload.data).toMatchObject({ deviceId: device.deviceId, status: "online", presence: "connected" })
    const offline = at(allPath).find((r) => r.payload.type === "device.offline")!
    expect(offline.payload.data).toMatchObject({ deviceId: device.deviceId, status: "offline", presence: "unpaired" })

    expect(at(inboundPath).map((r) => r.payload.type)).toEqual(["message.received"])
    expect(at(inboundPath)[0]!.payload.data).toMatchObject({ direction: "inbound", body: "got it" })
    expect(await verified(at(inboundPath)[0]!, inboundOnly.secret)).toBe(true)
    expect(at(otherDevicePath)).toEqual([]) // device filter: nothing from `device`

    // The delivery log.
    const log = await json<{ deliveries: Array<{ status: string; attempts: number; eventType: string }> }>(
      await h.api(key, `/v1/webhooks/${all.id}/deliveries`)
    )
    expect(log.deliveries).toHaveLength(5)
    expect(log.deliveries.every((d) => d.status === "succeeded" && d.attempts === 1)).toBe(true)
    const attempts = await json<{ attempts: Array<{ ok: boolean; statusCode: number; responseSnippet: string; latencyMs: number }> }>(
      await h.api(key, `/v1/webhooks/${all.id}/attempts`)
    )
    expect(attempts.attempts).toHaveLength(5)
    expect(attempts.attempts[0]).toMatchObject({ ok: true, statusCode: 200, responseSnippet: "thanks" })
  }, 30_000)

  it("logs a failed attempt with its retry, and replay re-sends the same event id", async () => {
    const cookie = await h.newUser()
    const key = await h.createKey(cookie)
    const device = await h.pairDevice(cookie)
    const path = freshPath()
    statusFor.set(path, 500)
    const hook = await createWebhook(key, { url: `${receiverUrl}${path}`, events: ["message.received"] })
    await h.events.send({
      type: "message.inbound",
      deviceId: device.deviceId,
      localId: `in_${Date.now()}r`,
      from: "+251911000111",
      body: "retry me",
      simSlot: 0,
      receivedAt: iso(Date.now())
    })
    await h.until(async () => (at(path).length >= 1 ? true : undefined))
    const [first] = (
      await h.until(async () => {
        const log = await json<{ deliveries: Array<{ id: string; status: string; attempts: number; nextAttemptAt: string | null }> }>(
          await h.api(key, `/v1/webhooks/${hook.id}/deliveries`)
        )
        return log.deliveries[0]?.attempts === 1 ? log.deliveries : undefined
      })
    )
    // First retry 30 s later (the schedule is unit-tested in engine.test.ts).
    expect(first).toMatchObject({ status: "pending", attempts: 1 })
    expect(Date.parse(first!.nextAttemptAt!) - Date.now()).toBeGreaterThan(20_000)
    const detail = await json<{ payload: { id: string }; attempts: Array<{ ok: boolean; statusCode: number; responseSnippet: string }> }>(
      await h.api(key, `/v1/webhook-deliveries/${first!.id}`)
    )
    expect(detail.attempts).toEqual([expect.objectContaining({ ok: false, statusCode: 500, responseSnippet: "nope" })])

    statusFor.set(path, 200)
    const replay = await h.api(key, `/v1/webhook-deliveries/${first!.id}/replay`, { method: "POST" })
    expect(replay.status).toBe(202)
    const replayed = await json<{ id: string; replayOf: string; eventId: string }>(replay)
    expect(replayed).toMatchObject({ replayOf: first!.id, eventId: detail.payload.id })
    await h.until(async () => (at(path).length >= 2 ? true : undefined))
    expect(at(path).map((r) => r.payload.id)).toEqual([detail.payload.id, detail.payload.id])
    expect(at(path)[1]!.headers["simline-delivery-id"]).toBe(replayed.id)
    expect(await verified(at(path)[1]!, hook.secret)).toBe(true)

    // Other workspaces can't see or replay it.
    const otherKey = await h.createKey(await h.newUser())
    expect((await h.api(otherKey, `/v1/webhook-deliveries/${first!.id}/replay`, { method: "POST" })).status).toBe(404)
  }, 30_000)

  it("POST /v1/webhooks/{id}/test delivers a signed webhook.test event immediately", async () => {
    const cookie = await h.newUser()
    const key = await h.createKey(cookie)
    const path = freshPath()
    const hook = await createWebhook(key, { url: `${receiverUrl}${path}`, events: ["message.failed"] })
    const res = await h.api(key, `/v1/webhooks/${hook.id}/test`, { method: "POST" })
    expect(res.status).toBe(200)
    const body = await json<{ delivery: { status: string; eventType: string }; attempt: { ok: boolean; statusCode: number } }>(res)
    expect(body).toMatchObject({ delivery: { status: "succeeded", eventType: "webhook.test" }, attempt: { ok: true, statusCode: 200 } })
    expect(at(path)).toHaveLength(1)
    expect(at(path)[0]!.payload).toMatchObject({ type: "webhook.test", data: { webhookId: hook.id } })
    expect(await verified(at(path)[0]!, hook.secret)).toBe(true)
  })
})
