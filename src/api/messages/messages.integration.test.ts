/**
 * Contract tests for /v1/messages and /v1/conversations against the real Worker (workerd,
 * local D1, DOs, and the DEVICE_EVENTS queue + its consumer). A fake phone connects over a
 * real WebSocket for the end-to-end paths; other tests push device events straight onto the
 * queue to exercise ordering and duplicates the DO itself would never produce.
 */
import { MAX_BODY_LENGTH } from "../../protocol/index.js"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { type ApiHarness, type ApiMessage, FakePhone, startApiHarness } from "../http/testing.js"

const DAILY_LIMIT = 8

let h: ApiHarness

beforeAll(async () => {
  h = await startApiHarness({ MAX_SENDS_PER_DAY: String(DAILY_LIMIT) })
}, 120_000)
afterAll(() => h?.server.close())

/** A user with one paired (but not connected) phone and a full-scope key. */
const setup = async () => {
  const cookie = await h.newUser()
  const device = await h.pairDevice(cookie)
  const key = await h.createKey(cookie)
  return { cookie, device, key }
}

let numberCounter = 0
const freshNumber = () => `+2519${String(10_000_000 + ++numberCounter * 7919).slice(-8)}`
const iso = (ms: number) => new Date(ms).toISOString()

const statusEvent = (deviceId: string, id: string, state: string, extra: Record<string, unknown> = {}) => ({
  type: "message.status" as const,
  deviceId,
  id,
  attempt: 1,
  state: state as "sent",
  at: iso(Date.now()),
  ...extra
})

const waitForStatus = (key: string, id: string, status: string) =>
  h.until(async () => {
    const m = await h.getMessage(key, id)
    return m.status === status ? m : undefined
  })

const rowCount = async (workspaceKey: string) => {
  const res = await h.api(workspaceKey, "/v1/messages?limit=100")
  return ((await res.json()) as { messages: Array<unknown> }).messages.length
}

describe("POST /v1/messages", () => {
  it("stores the message as queued, hands it to the device's session and returns 202", async () => {
    const { device, key } = await setup()
    const to = freshNumber()
    const res = await h.api(key, "/v1/messages", { body: { to, body: "Your code is 4821" } })
    expect(res.status).toBe(202)
    const message = (await res.json()) as ApiMessage
    expect(message.id).toMatch(/^msg_[A-Za-z0-9]+$/)
    expect(message).toMatchObject({ direction: "outbound", status: "queued", contact: to, body: "Your code is 4821", deviceId: device.deviceId, attempt: 1 })
    expect(message.apiKeyId).toMatch(/^key_/)

    const full = await h.getMessage(key, message.id)
    expect(full.events.map((e) => e.state)).toEqual(["queued"])
  })

  it("delivers end to end with a connected phone: send frame → ack → sent → delivered", async () => {
    const { device, key } = await setup()
    const phone = await FakePhone.connect(h.baseUrl, device.deviceToken)
    phone.hello([
      { slot: 0, carrier: "Carrier A", isDefault: false },
      { slot: 1, carrier: "Carrier B", isDefault: true }
    ])
    const to = freshNumber()
    const message = await h.sendMessage(key, { to, body: "hello from the API" })
    const send = await phone.waitFor((f) => f["type"] === "send" && f["id"] === message.id)
    // auto: the device's default SIM.
    expect(send).toMatchObject({ to, body: "hello from the API", attempt: 1, simSlot: 1 })

    phone.send({ type: "ack", id: message.id })
    phone.send({ type: "status", id: message.id, attempt: 1, state: "sent", parts: 1, at: iso(Date.now()) })
    phone.send({ type: "status", id: message.id, attempt: 1, state: "delivered", parts: 1, at: iso(Date.now() + 1000) })

    const delivered = await waitForStatus(key, message.id, "delivered")
    expect(delivered.simSlot).toBe(1)
    expect(delivered.parts).toBe(1)
    expect(delivered.sentAt).not.toBeNull()
    expect(delivered.deliveredAt).not.toBeNull()
    const states = delivered.events.map((e) => e.state)
    expect(states[0]).toBe("queued")
    expect(states.slice(-3)).toEqual(["accepted", "sent", "delivered"])
    phone.close()
  })

  it("validates to/body/from before storing anything", async () => {
    const { key } = await setup()
    const bad = async (body: unknown) => {
      const res = await h.api(key, "/v1/messages", { body })
      expect(res.status).toBe(400)
      expect(((await res.json()) as { error: string }).error).toBe("bad_request")
    }
    await bad({ to: "0911234567", body: "hi" })
    await bad({ to: "+251911234567", body: "" })
    await bad({ to: "+251911234567", body: "x".repeat(MAX_BODY_LENGTH + 1) })
    await bad({ to: "+251911234567" })
    await bad({ to: "+251911234567", body: "hi", from: "nonsense" })
    await bad({ to: "+251911234567", body: "hi", from: "dev_unknown" })
    await bad({ to: "+251911234567", body: "hi", from: { deviceId: "dev_unknown", simSlot: 0 } })
    await bad({ to: "+251911234567", body: "hi", from: { deviceId: "dev_x", simSlot: 9 } })
    // SIM ids / numbers resolve through the multi-SIM directory; unknown until then.
    await bad({ to: "+251911234567", body: "hi", from: "sim_123" })
    const res = await h.api(key, "/v1/messages", { method: "POST", headers: { "Content-Type": "application/json" } })
    expect(res.status).toBe(400)
    expect(await rowCount(key)).toBe(0)
  })

  it("accepts a body of exactly MAX_BODY_LENGTH", async () => {
    const { key } = await setup()
    const m = await h.sendMessage(key, { to: freshNumber(), body: "x".repeat(MAX_BODY_LENGTH) })
    expect(m.body).toHaveLength(MAX_BODY_LENGTH)
  })

  it("sends from an explicit device, and from { deviceId, simSlot }", async () => {
    const { cookie, device, key } = await setup()
    const second = await h.pairDevice(cookie)
    const a = await h.sendMessage(key, { to: freshNumber(), body: "a", from: second.deviceId })
    expect(a.deviceId).toBe(second.deviceId)
    const b = await h.sendMessage(key, { to: freshNumber(), body: "b", from: { deviceId: device.deviceId, simSlot: 0 } })
    expect(b).toMatchObject({ deviceId: device.deviceId, simSlot: 0 })
  })

  it("rejects a SIM slot the phone doesn't have", async () => {
    const { device, key } = await setup()
    const phone = await FakePhone.connect(h.baseUrl, device.deviceToken)
    phone.hello([{ slot: 0, carrier: "Carrier A", isDefault: true }])
    await phone.waitFor((f) => f["type"] === "config")
    await h.until(async () => {
      const res = await h.api(key, "/v1/messages", { body: { to: freshNumber(), body: "x", from: { deviceId: device.deviceId, simSlot: 1 } } })
      return res.status === 400 ? true : undefined
    })
    phone.close()
  })

  it("auto prefers a connected phone over an offline one", async () => {
    const { cookie, key } = await setup()
    const online = await h.pairDevice(cookie)
    const phone = await FakePhone.connect(h.baseUrl, online.deviceToken)
    phone.hello()
    const m = await h.until(async () => {
      const sent = await h.sendMessage(key, { to: freshNumber(), body: "pick me" })
      return sent.deviceId === online.deviceId ? sent : undefined
    })
    await phone.waitFor((f) => f["type"] === "send" && f["id"] === m.id)
    phone.close()
  })

  it("answers 409 no_device when the workspace has no phone", async () => {
    const cookie = await h.newUser()
    const key = await h.createKey(cookie)
    const res = await h.api(key, "/v1/messages", { body: { to: freshNumber(), body: "hi" } })
    expect(res.status).toBe(409)
    expect(((await res.json()) as { error: string }).error).toBe("no_device")
  })

  it("is idempotent per workspace for 24 h (body field or Idempotency-Key header)", async () => {
    const { key } = await setup()
    const to = freshNumber()
    const first = await h.api(key, "/v1/messages", { body: { to, body: "once", idempotencyKey: "order-42" } })
    expect(first.status).toBe(202)
    const original = (await first.json()) as ApiMessage
    const again = await h.api(key, "/v1/messages", { body: { to, body: "once", idempotencyKey: "order-42" } })
    expect(again.status).toBe(200)
    expect(again.headers.get("Idempotent-Replayed")).toBe("true")
    expect(((await again.json()) as ApiMessage).id).toBe(original.id)
    const viaHeader = await h.api(key, "/v1/messages", { body: { to, body: "once" }, headers: { "Idempotency-Key": "order-42" } })
    expect(((await viaHeader.json()) as ApiMessage).id).toBe(original.id)

    // Concurrent requests with a new key create one message.
    const racers = await Promise.all(
      [1, 2, 3].map(() => h.sendMessage(key, { to, body: "race", idempotencyKey: "order-43" }))
    )
    expect(new Set(racers.map((m) => m.id)).size).toBe(1)

    // Another workspace can use the same key.
    const other = await setup()
    const theirs = await h.sendMessage(other.key, { to, body: "theirs", idempotencyKey: "order-42" })
    expect(theirs.id).not.toBe(original.id)

    // After 24 h the key is free again.
    await h.env.DB.prepare("UPDATE messages SET created_at = created_at - 86400001 WHERE id = ?").bind(original.id).run()
    const later = await h.sendMessage(key, { to, body: "once", idempotencyKey: "order-42" })
    expect(later.id).not.toBe(original.id)
    expect((await h.getMessage(key, original.id)).idempotencyKey).toBeNull()
  })

  it(`enforces the daily send limit with 429 (MAX_SENDS_PER_DAY=${DAILY_LIMIT})`, async () => {
    const { key } = await setup()
    for (let i = 0; i < DAILY_LIMIT; i++) await h.sendMessage(key, { to: freshNumber(), body: `n${i}` })
    const res = await h.api(key, "/v1/messages", { body: { to: freshNumber(), body: "one too many" } })
    expect(res.status).toBe(429)
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0)
    const body = (await res.json()) as { error: string; message: string }
    expect(body.error).toBe("usage_limit")
    expect(body.message).toContain(String(DAILY_LIMIT))
    expect(await rowCount(key)).toBe(DAILY_LIMIT)
  })

  it("requires the send scope", async () => {
    const cookie = await h.newUser()
    await h.pairDevice(cookie)
    const readOnly = await h.createKey(cookie, ["read"])
    const res = await h.api(readOnly, "/v1/messages", { body: { to: freshNumber(), body: "hi" } })
    expect(res.status).toBe(403)
  })

  it("accepts the dashboard's session cookie and records the user", async () => {
    const { cookie } = await setup()
    const res = await h.postJson("/v1/messages", { to: freshNumber(), body: "from the dashboard" }, { cookie })
    expect(res.status).toBe(202)
    const m = (await res.json()) as ApiMessage
    expect(m.userId).toMatch(/^usr_/)
    expect(m.apiKeyId).toBeNull()
  })
})

describe("status events (DEVICE_EVENTS consumer)", () => {
  it("never moves a message backwards and ignores duplicates", async () => {
    const { device, key } = await setup()
    const m = await h.sendMessage(key, { to: freshNumber(), body: "ordering" })
    await h.events.send(statusEvent(device.deviceId, m.id, "delivered", { parts: 2 }))
    await waitForStatus(key, m.id, "delivered")
    await h.events.sendBatch([
      { body: statusEvent(device.deviceId, m.id, "sent", { parts: 2 }) },
      { body: statusEvent(device.deviceId, m.id, "accepted") },
      { body: statusEvent(device.deviceId, m.id, "delivered", { parts: 2 }) },
      { body: statusEvent(device.deviceId, m.id, "failed", { errorCode: "RADIO_OFF" }) }
    ])
    // The late events land in the timeline (once each) but the status stays delivered.
    const after = await h.until(async () => {
      const got = await h.getMessage(key, m.id)
      return got.events.some((e) => e.state === "failed") ? got : undefined
    })
    expect(after.status).toBe("delivered")
    expect(after.errorCode).toBeNull()
    expect(after.parts).toBe(2)
    expect(after.events.filter((e) => e.state === "delivered")).toHaveLength(1)
    expect(after.sentAt).not.toBeNull()
  })

  it("lets the phone override a server-side expiry, and a newer attempt win", async () => {
    const { device, key } = await setup()
    const m = await h.sendMessage(key, { to: freshNumber(), body: "expiry" })
    await h.events.send(statusEvent(device.deviceId, m.id, "failed", { errorCode: "EXPIRED" }))
    expect((await waitForStatus(key, m.id, "failed")).errorCode).toBe("EXPIRED")
    await h.events.send(statusEvent(device.deviceId, m.id, "sent", { parts: 1 }))
    expect((await waitForStatus(key, m.id, "sent")).errorCode).toBeNull()

    await h.events.send(statusEvent(device.deviceId, m.id, "failed", { errorCode: "GENERIC_FAILURE", parts: 1 }))
    await h.events.send(statusEvent(device.deviceId, m.id, "accepted", { attempt: 2 }))
    const retried = await waitForStatus(key, m.id, "accepted")
    expect(retried.attempt).toBe(2)
    // A stale event from attempt 1 can't touch attempt 2.
    await h.events.send(statusEvent(device.deviceId, m.id, "delivered", { attempt: 1 }))
    await h.events.send(statusEvent(device.deviceId, m.id, "sent", { attempt: 2, parts: 1 }))
    const final = await waitForStatus(key, m.id, "sent")
    expect(final.attempt).toBe(2)
    expect(final.deliveredAt).toBeNull()
  })

  it("drops events for unknown messages and malformed events without blocking the queue", async () => {
    const { device, key } = await setup()
    const m = await h.sendMessage(key, { to: freshNumber(), body: "after junk" })
    await h.events.sendBatch([
      { body: statusEvent(device.deviceId, "msg_unknown", "sent") },
      { body: { type: "nonsense" } as unknown as never },
      { body: statusEvent(device.deviceId, m.id, "sent", { parts: 1 }) }
    ])
    await waitForStatus(key, m.id, "sent")
  })
})

describe("inbound texts and conversations", () => {
  const inbound = (deviceId: string, localId: string, from: string, body: string, receivedAt = Date.now()) => ({
    type: "message.inbound" as const,
    deviceId,
    localId,
    from,
    body,
    simSlot: 0,
    receivedAt: iso(receivedAt)
  })

  const conversations = async (key: string, query = "") =>
    (await (await h.api(key, `/v1/conversations${query}`)).json()) as {
      conversations: Array<{ contact: string; unreadCount: number; lastMessage: ApiMessage; lastDeviceId: string | null; lastSimSlot: number | null }>
      nextCursor: string | null
    }

  it("threads inbound texts with outbound ones, deduplicates, and tracks unread", async () => {
    const { device, key } = await setup()
    const contact = freshNumber()
    const out = await h.sendMessage(key, { to: contact, body: "Are you coming?" })
    const reply = inbound(device.deviceId, `in_${Date.now()}a`, contact, "Yes, at 6", Date.now() + 1000)
    await h.events.sendBatch([{ body: reply }, { body: reply }])
    await h.events.send(inbound(device.deviceId, `in_${Date.now()}b`, contact, "See you", Date.now() + 2000))

    const list = await h.until(async () => {
      const c = await conversations(key)
      return c.conversations[0]?.unreadCount === 2 ? c : undefined
    })
    expect(list.conversations).toHaveLength(1)
    const conv = list.conversations[0]
    expect(conv?.contact).toBe(contact)
    expect(conv?.lastMessage.body).toBe("See you")
    expect(conv?.lastMessage.direction).toBe("inbound")
    expect(conv?.lastDeviceId).toBe(device.deviceId)
    expect(conv?.lastSimSlot).toBe(0)

    const thread = (await (await h.api(key, `/v1/conversations/${encodeURIComponent(contact)}`)).json()) as {
      messages: Array<ApiMessage>
      conversation: { unreadCount: number }
    }
    expect(thread.messages.map((m) => m.body)).toEqual(["See you", "Yes, at 6", "Are you coming?"])
    expect(thread.messages[2]?.id).toBe(out.id)
    expect(thread.messages[0]?.status).toBe("received")

    // Raw "+" in the path works too.
    expect((await h.api(key, `/v1/conversations/${contact}`)).status).toBe(200)

    const read = await h.api(key, `/v1/conversations/${encodeURIComponent(contact)}/read`, { method: "POST" })
    expect(read.status).toBe(204)
    expect((await conversations(key)).conversations[0]?.unreadCount).toBe(0)
    const after = (await (await h.api(key, `/v1/messages?contact=${encodeURIComponent(contact)}&direction=inbound`)).json()) as {
      messages: Array<ApiMessage>
    }
    expect(after.messages).toHaveLength(2)
    expect(after.messages.every((m) => m.readAt !== null)).toBe(true)
  })

  it("stores texts from alphanumeric senders and from a real phone", async () => {
    const { device, key } = await setup()
    const phone = await FakePhone.connect(h.baseUrl, device.deviceToken)
    phone.hello()
    const localId = `in_${Date.now()}c`
    phone.send({ type: "inbound", localId, from: "MyBank", body: "Code 1234", simSlot: 0, receivedAt: iso(Date.now()) })
    await phone.waitFor((f) => f["type"] === "inboundAck" && f["localId"] === localId)
    const c = await h.until(async () => {
      const list = await conversations(key)
      return list.conversations.find((x) => x.contact === "MyBank")
    })
    expect(c.unreadCount).toBe(1)
    expect((await h.api(key, "/v1/conversations/MyBank")).status).toBe(200)
    phone.close()
  })

  it("drops inbound texts from unknown devices", async () => {
    const { device, key } = await setup()
    await h.events.send(inbound("dev_nobody", `in_${Date.now()}d`, "+251900000001", "who?"))
    const contact = freshNumber()
    await h.events.send(inbound(device.deviceId, `in_${Date.now()}e`, contact, "marker"))
    const list = await h.until(async () => {
      const c = await conversations(key)
      return c.conversations.length > 0 ? c : undefined
    })
    expect(list.conversations.map((x) => x.contact)).toEqual([contact])
  })

  it("404s for an unknown conversation", async () => {
    const { key } = await setup()
    expect((await h.api(key, "/v1/conversations/%2B251900000009")).status).toBe(404)
    expect((await h.api(key, "/v1/conversations/%2B251900000009/read", { method: "POST" })).status).toBe(404)
  })

  it("paginates conversations newest first", async () => {
    const { device, key } = await setup()
    const base = Date.now()
    const contacts = [freshNumber(), freshNumber(), freshNumber()]
    await h.events.sendBatch(contacts.map((c, i) => ({ body: inbound(device.deviceId, `in_${base}p${i}`, c, `m${i}`, base + i * 1000) })))
    await h.until(async () => ((await conversations(key)).conversations.length === 3 ? true : undefined))
    const page1 = await conversations(key, "?limit=2")
    expect(page1.conversations.map((c) => c.contact)).toEqual([contacts[2], contacts[1]])
    expect(page1.nextCursor).not.toBeNull()
    const page2 = await conversations(key, `?limit=2&cursor=${page1.nextCursor}`)
    expect(page2.conversations.map((c) => c.contact)).toEqual([contacts[0]])
    expect(page2.nextCursor).toBeNull()
  })
})

describe("GET /v1/messages", () => {
  it("paginates newest first with a cursor and filters", async () => {
    const { device, key } = await setup()
    const contact = freshNumber()
    const sent: Array<ApiMessage> = []
    for (let i = 0; i < 5; i++) sent.push(await h.sendMessage(key, { to: i % 2 === 0 ? contact : freshNumber(), body: `m${i}` }))
    const ids: Array<string> = []
    let cursor: string | null = null
    do {
      const res = await h.api(key, `/v1/messages?limit=2${cursor ? `&cursor=${cursor}` : ""}`)
      expect(res.status).toBe(200)
      const page = (await res.json()) as { messages: Array<ApiMessage>; nextCursor: string | null }
      expect(page.messages.length).toBeLessThanOrEqual(2)
      ids.push(...page.messages.map((m) => m.id))
      cursor = page.nextCursor
    } while (cursor !== null)
    expect(ids).toEqual(sent.map((m) => m.id).reverse())

    const byContact = (await (await h.api(key, `/v1/messages?contact=${encodeURIComponent(contact)}`)).json()) as { messages: Array<ApiMessage> }
    expect(byContact.messages.map((m) => m.body)).toEqual(["m4", "m2", "m0"])

    await h.events.send(statusEvent(device.deviceId, sent[1]?.id ?? "", "delivered", { parts: 1 }))
    await waitForStatus(key, sent[1]?.id ?? "", "delivered")
    const delivered = (await (await h.api(key, "/v1/messages?status=delivered")).json()) as { messages: Array<ApiMessage> }
    expect(delivered.messages.map((m) => m.id)).toEqual([sent[1]?.id])
    const byDevice = (await (await h.api(key, `/v1/messages?deviceId=${device.deviceId}`)).json()) as { messages: Array<ApiMessage> }
    expect(byDevice.messages).toHaveLength(5)
  })

  it("rejects bad filters, limits and cursors", async () => {
    const { key } = await setup()
    expect((await h.api(key, "/v1/messages?status=maybe")).status).toBe(400)
    expect((await h.api(key, "/v1/messages?direction=sideways")).status).toBe(400)
    expect((await h.api(key, "/v1/messages?limit=0")).status).toBe(400)
    expect((await h.api(key, "/v1/messages?limit=101")).status).toBe(400)
    expect((await h.api(key, "/v1/messages?cursor=!!!")).status).toBe(400)
    expect((await h.api(key, "/v1/messages?cursor=bm90LWpzb24")).status).toBe(400)
    expect((await h.api(key, "/v1/conversations?cursor=!!!")).status).toBe(400)
  })

  it("requires the read scope", async () => {
    const cookie = await h.newUser()
    const sendOnly = await h.createKey(cookie, ["send"])
    expect((await h.api(sendOnly, "/v1/messages")).status).toBe(403)
    expect((await h.api(sendOnly, "/v1/conversations")).status).toBe(403)
  })
})

describe("workspace isolation", () => {
  it("hides other workspaces' messages and conversations", async () => {
    const maya = await setup()
    const other = await setup()
    const contact = freshNumber()
    const m = await h.sendMessage(maya.key, { to: contact, body: "private" })
    expect((await h.api(other.key, `/v1/messages/${m.id}`)).status).toBe(404)
    expect(await rowCount(other.key)).toBe(0)
    expect((await h.api(other.key, `/v1/conversations/${encodeURIComponent(contact)}`)).status).toBe(404)
    expect((await h.api(other.key, `/v1/conversations/${encodeURIComponent(contact)}/read`, { method: "POST" })).status).toBe(404)
    // Another workspace's device can't be used as a sender.
    const res = await h.api(other.key, "/v1/messages", { body: { to: contact, body: "x", from: maya.device.deviceId } })
    expect(res.status).toBe(400)
    // Session callers can't pick a workspace they don't belong to.
    const otherWs = await h.firstWorkspaceId(other.cookie)
    expect((await h.fetch(`/v1/messages?workspaceId=${otherWs}`, { cookie: maya.cookie })).status).toBe(404)
  })

  it("404s for unknown message ids", async () => {
    const { key } = await setup()
    expect((await h.api(key, "/v1/messages/msg_doesnotexist")).status).toBe(404)
  })
})

describe("GET /v1/openapi.json", () => {
  it("serves the spec without auth", async () => {
    const res = await h.fetch("/v1/openapi.json")
    expect(res.status).toBe(200)
    const spec = (await res.json()) as { openapi: string; paths: Record<string, unknown> }
    expect(spec.openapi).toBe("3.1.0")
    expect(Object.keys(spec.paths)).toContain("/v1/messages")
  })
})
