/**
 * iPhone support: a fake Simline for Mac device (platform `macos`, no delivery
 * reports, SMS + iMessage) next to an Android phone, against the real Worker (workerd, local
 * D1, DOs and the DEVICE_EVENTS queue + consumer). Pairing without `androidVersion`, the Mac's
 * one SIM for the iPhone's number, channel validation, `auto` selection by channel, `sent` as
 * the final status, and inbound iMessages threading with everything else.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { ANDROID_CLAIM_DEVICE, MAC_CLAIM_DEVICE } from "../auth/testing/harness.js"
import { type ApiHarness, type ApiMessage, FakePhone, startApiHarness } from "../http/testing.js"

let h: ApiHarness

beforeAll(async () => {
  h = await startApiHarness()
}, 120_000)
afterAll(() => h?.server.close())

let numberCounter = 0
const freshNumber = () => `+1555${String(1_000_000 + ++numberCounter * 7919).slice(-7)}`
const iso = (ms: number) => new Date(ms).toISOString()

interface ApiSim {
  readonly id: string
  readonly slot: number
  readonly carrier: string
  readonly phoneNumber: string | null
  readonly isDefaultSender: boolean
  readonly present: boolean
}
interface ApiDevice {
  readonly id: string
  readonly name: string
  readonly platform: string
  readonly androidVersion: string | null
  readonly osVersion: string | null
  readonly capabilities: { readonly deliveryReports: boolean; readonly channels: ReadonlyArray<string> }
  readonly sims: ReadonlyArray<ApiSim>
}

const listDevices = async (cookie: string) => {
  const workspaceId = await h.firstWorkspaceId(cookie)
  const res = await h.fetch(`/v1/workspaces/${workspaceId}/devices`, { cookie })
  expect(res.status).toBe(200)
  return ((await res.json()) as { devices: Array<ApiDevice> }).devices
}

const deviceOf = async (cookie: string, deviceId: string) => {
  const device = (await listDevices(cookie)).find((d) => d.id === deviceId)
  if (!device) throw new Error(`device ${deviceId} not listed`)
  return device
}

/** A workspace with a Mac (connected, said hello) and optionally an Android phone (connected too). */
const setup = async (opts: { android?: boolean; macChannels?: ReadonlyArray<"sms" | "imessage"> } = {}) => {
  const cookie = await h.newUser()
  const key = await h.createKey(cookie)
  const mac = await h.pairDevice(cookie, MAC_CLAIM_DEVICE)
  const macLink = await FakePhone.connect(h.baseUrl, mac.deviceToken)
  macLink.helloMac(opts.macChannels)
  await macLink.waitFor((f) => f["type"] === "config" && Array.isArray(f["sims"]))
  let android: { device: Awaited<ReturnType<ApiHarness["pairDevice"]>>; phone: FakePhone } | null = null
  if (opts.android) {
    const device = await h.pairDevice(cookie)
    const phone = await FakePhone.connect(h.baseUrl, device.deviceToken)
    phone.hello()
    await phone.waitFor((f) => f["type"] === "config" && Array.isArray(f["sims"]))
    android = { device, phone }
  }
  const close = () => {
    macLink.close()
    android?.phone.close()
  }
  return { cookie, key, mac, macLink, android, close }
}

const waitForMessage = (key: string, id: string, ok: (m: ApiMessage) => boolean) =>
  h.until(async () => {
    const m = await h.getMessage(key, id)
    return ok(m) ? m : undefined
  })

describe("pairing a Mac", () => {
  it("claims with platform macos and no androidVersion; the device lists as a Mac with one SIM for the iPhone", async () => {
    const cookie = await h.newUser()
    const mac = await h.pairDevice(cookie, MAC_CLAIM_DEVICE)
    expect(mac.deviceName).toBe("MacBook Air")
    const device = await deviceOf(cookie, mac.deviceId)
    expect(device).toMatchObject({
      platform: "macos",
      androidVersion: null,
      osVersion: "15.1",
      capabilities: { deliveryReports: false, channels: ["sms", "imessage"] }
    })
    expect(device.sims).toHaveLength(1)
    expect(device.sims[0]).toMatchObject({ slot: 0, carrier: "iPhone via Mac", isDefaultSender: true, present: true })
  })

  it("still requires androidVersion from an Android phone, and rejects an unknown platform", async () => {
    const cookie = await h.newUser()
    const { code } = await h.createCode(cookie)
    const { androidVersion: _, ...noVersion } = ANDROID_CLAIM_DEVICE
    expect((await h.claim(code, undefined, noVersion)).status).toBe(400)
    expect((await h.claim(code, undefined, { ...MAC_CLAIM_DEVICE, platform: "windows" })).status).toBe(400)
    // The code is still usable after the rejected claims.
    expect((await h.claim(code)).status).toBe(200)
  })

  it("an Android phone keeps its defaults: platform android, delivery reports, SMS only", async () => {
    const cookie = await h.newUser()
    const phone = await h.pairDevice(cookie)
    expect(await deviceOf(cookie, phone.deviceId)).toMatchObject({
      platform: "android",
      androidVersion: "15",
      osVersion: null,
      capabilities: { deliveryReports: true, channels: ["sms"] }
    })
  })

  it("stores the capabilities from the Mac's hello; its SIM survives a hello without SIMs", async () => {
    const { cookie, mac, close } = await setup({ macChannels: ["sms"] })
    const device = await h.until(async () => {
      const d = await deviceOf(cookie, mac.deviceId)
      return d.capabilities.channels.length === 1 ? d : undefined
    })
    expect(device.capabilities).toEqual({ deliveryReports: false, channels: ["sms"] })
    expect(device.sims.map((s) => [s.slot, s.carrier, s.present])).toEqual([[0, "iPhone via Mac", true]])
    close()
  })
})

describe("channels", () => {
  it("auto picks a device that can send iMessage; the send frame carries the channel", async () => {
    const { key, mac, macLink, android, close } = await setup({ android: true })
    const to = freshNumber()
    const m = await h.sendMessage(key, { to, body: "Your order shipped", channel: "imessage" })
    expect(m).toMatchObject({ deviceId: mac.deviceId, simSlot: 0, channel: "imessage", finalStatus: false })
    const send = await macLink.waitFor((f) => f["type"] === "send" && f["id"] === m.id)
    expect(send).toMatchObject({ to, channel: "imessage", simSlot: 0 })
    expect(android?.phone.frames.some((f) => f["type"] === "send")).toBe(false)
    close()
  })

  it("rejects iMessage from an Android phone with 400, and 409 when no device in the workspace can", async () => {
    const { key, android, close } = await setup({ android: true, macChannels: ["sms"] })
    const res = await h.api(key, "/v1/messages", {
      body: { to: freshNumber(), body: "hi", from: android!.device.deviceId, channel: "imessage" }
    })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { message: string }).message).toMatch(/can't send iMessage/)

    // The Mac said it can only do SMS right now, so `auto` has nobody for iMessage.
    const none = await h.until(async () => {
      const r = await h.api(key, "/v1/messages", { body: { to: freshNumber(), body: "hi", channel: "imessage" } })
      return r.status === 409 ? r : undefined
    })
    expect(((await none.json()) as { error: string }).error).toBe("no_device")
    expect((await h.api(key, "/v1/messages", { body: { to: freshNumber(), body: "hi", channel: "rcs" } })).status).toBe(400)
    close()
  })

  it("sms_or_imessage is plain SMS on an Android phone (no channel in its send frame)", async () => {
    const cookie = await h.newUser()
    const key = await h.createKey(cookie)
    const device = await h.pairDevice(cookie)
    const phone = await FakePhone.connect(h.baseUrl, device.deviceToken)
    phone.hello()
    const m = await h.sendMessage(key, { to: freshNumber(), body: "hi", channel: "sms_or_imessage" })
    expect(m.channel).toBe("sms")
    const send = await phone.waitFor((f) => f["type"] === "send" && f["id"] === m.id)
    expect(send).not.toHaveProperty("channel")
    expect(Object.keys(send).sort()).toEqual(["attempt", "body", "expiresAt", "id", "simSlot", "to", "type"])
    phone.close()
  })

  it("sends from the iPhone's number typed for the Mac's SIM", async () => {
    const { cookie, key, mac, macLink, close } = await setup()
    const sim = (await deviceOf(cookie, mac.deviceId)).sims[0]!
    const patched = await h.fetch(`/v1/devices/${mac.deviceId}/sims/${sim.id}`, {
      method: "PATCH",
      body: JSON.stringify({ label: "Maya's iPhone", phoneNumber: "+1 (555) 010-0142" }),
      cookie
    })
    expect(patched.status).toBe(200)
    // The Mac gets the number back in config.sims.
    await macLink.waitFor(
      (f) => f["type"] === "config" && JSON.stringify(f["sims"] ?? []).includes('"phoneNumber":"+15550100142"')
    )
    const m = await h.sendMessage(key, { to: freshNumber(), body: "from my iPhone", from: "+15550100142", channel: "sms_or_imessage" })
    expect(m).toMatchObject({ deviceId: mac.deviceId, simSlot: 0, channel: "sms_or_imessage" })
    await macLink.waitFor((f) => f["type"] === "send" && f["id"] === m.id && f["channel"] === "sms_or_imessage")
    close()
  })
})

describe("status without delivery reports", () => {
  it("sent is final for a Mac (finalStatus), not for an Android phone until delivered", async () => {
    const { key, mac, macLink, android, close } = await setup({ android: true })
    const fromMac = await h.sendMessage(key, { to: freshNumber(), body: "mac", from: mac.deviceId })
    const fromAndroid = await h.sendMessage(key, { to: freshNumber(), body: "android", from: android!.device.deviceId })
    expect(fromMac).toMatchObject({ channel: "sms", finalStatus: false })

    await macLink.waitFor((f) => f["type"] === "send" && f["id"] === fromMac.id)
    macLink.send({ type: "ack", id: fromMac.id })
    macLink.send({ type: "status", id: fromMac.id, attempt: 1, state: "sent", parts: 1, at: iso(Date.now()) })
    const macSent = await waitForMessage(key, fromMac.id, (m) => m.status === "sent")
    expect(macSent.finalStatus).toBe(true)

    const phone = android!.phone
    await phone.waitFor((f) => f["type"] === "send" && f["id"] === fromAndroid.id)
    phone.send({ type: "ack", id: fromAndroid.id })
    phone.send({ type: "status", id: fromAndroid.id, attempt: 1, state: "sent", parts: 1, at: iso(Date.now()) })
    expect((await waitForMessage(key, fromAndroid.id, (m) => m.status === "sent")).finalStatus).toBe(false)
    phone.send({ type: "status", id: fromAndroid.id, attempt: 1, state: "delivered", parts: 1, at: iso(Date.now() + 1000) })
    expect((await waitForMessage(key, fromAndroid.id, (m) => m.status === "delivered")).finalStatus).toBe(true)

    // Filterable like any other status.
    const list = (await (await h.api(key, `/v1/messages?deviceId=${mac.deviceId}&status=sent`)).json()) as { messages: Array<ApiMessage> }
    expect(list.messages.map((m) => [m.id, m.finalStatus])).toEqual([[fromMac.id, true]])
    close()
  })
})

describe("inbound", () => {
  it("an inbound iMessage threads with the outbound texts to the same contact", async () => {
    const { key, macLink, close } = await setup()
    const contact = freshNumber()
    const out = await h.sendMessage(key, { to: contact, body: "Table for two at 7?", channel: "imessage" })
    macLink.send({
      type: "inbound",
      localId: `in_${Date.now()}`,
      from: contact,
      body: "Perfect, see you then",
      channel: "imessage",
      receivedAt: iso(Date.now() + 1000)
    })
    const thread = await h.until(async () => {
      const t = (await (await h.api(key, `/v1/conversations/${encodeURIComponent(contact)}`)).json()) as { messages: Array<ApiMessage> }
      return t.messages.length === 2 ? t : undefined
    })
    expect(thread.messages.map((m) => [m.direction, m.channel, m.status, m.finalStatus])).toEqual([
      ["inbound", "imessage", "received", true],
      ["outbound", "imessage", out.status, false]
    ])
    await macLink.waitFor((f) => f["type"] === "inboundAck")
    close()
  })

  it("an inbound text without a channel is SMS", async () => {
    const { key, macLink, close } = await setup()
    const contact = freshNumber()
    macLink.send({ type: "inbound", localId: `in_${Date.now()}s`, from: contact, body: "Hi", receivedAt: iso(Date.now()) })
    const m = await h.until(async () => {
      const t = (await (await h.api(key, `/v1/conversations/${encodeURIComponent(contact)}`)).json()) as { messages?: Array<ApiMessage> }
      return t.messages?.[0]
    })
    expect(m.channel).toBe("sms")
    close()
  })
})
