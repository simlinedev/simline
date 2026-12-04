/**
 * Inbound filters and diagnostics end to end in workerd: the dashboard and the
 * phone edit the filters through `/v1/devices/{id}/inbound-filters`, D1 stores them, and the
 * DeviceSession sends them to the phone in `config.inboundFilters` (on change and after every
 * `hello`). The phone uploads diagnostics with its device token.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { type Harness, startHarness } from "../auth/testing/harness.js"

let h: Harness
let n = 0
const email = () => `filters${++n}-${Date.now()}@example.com`

beforeAll(async () => {
  h = await startHarness("test")
}, 120_000)
afterAll(() => h?.server.close())

type Frame = Record<string, unknown> & { type: string }

class Phone {
  readonly frames: Array<Frame> = []
  private constructor(readonly ws: WebSocket) {
    ws.addEventListener("message", (e) => this.frames.push(JSON.parse(String(e.data)) as Frame))
  }
  static async connect(token: string) {
    const WebSocketWithHeaders = WebSocket as unknown as new (url: string, init: { headers: Record<string, string> }) => WebSocket
    const ws = new WebSocketWithHeaders(`${h.url.origin.replace("http", "ws")}/v1/device/connect`, {
      headers: { Authorization: `Bearer ${token}` }
    })
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve())
      ws.addEventListener("error", () => reject(new Error("connect failed")))
    })
    return new Phone(ws)
  }
  hello() {
    this.ws.send(
      JSON.stringify({
        type: "hello",
        protocolVersion: 1,
        appVersionCode: 3,
        sims: [{ slot: 0, carrier: "Verizon", isDefault: true, subscriptionId: 1 }],
        battery: { level: 71, charging: true },
        network: "lte"
      })
    )
  }
  /** The next `config` frame with `inboundFilters` after `from` frames were seen. */
  async nextFilters(from: number) {
    const start = Date.now()
    for (;;) {
      const found = this.frames.slice(from).find((f) => f.type === "config" && f.inboundFilters !== undefined)
      if (found) return found.inboundFilters as Record<string, unknown>
      if (Date.now() - start > 10_000) throw new Error(`no config.inboundFilters; got ${JSON.stringify(this.frames)}`)
      await new Promise((r) => setTimeout(r, 50))
    }
  }
  /** Waits until a hello has been answered (the config after hello carries `sims`). */
  async helloAnswered(from: number) {
    const start = Date.now()
    while (!this.frames.slice(from).some((f) => f.type === "config" && Array.isArray(f.sims))) {
      if (Date.now() - start > 10_000) throw new Error("hello not answered")
      await new Promise((r) => setTimeout(r, 50))
    }
  }
  close() {
    this.ws.close(1000, "bye")
  }
}

const FILTERS = {
  simSlots: [0, 0],
  blockOneTimeCodes: true,
  rules: [
    { id: "r1", action: "block", match: "sender", value: "  MyBank " },
    { id: "r2", action: "block", match: "sender", value: "mybank" },
    { id: "r3", action: "allow", match: "senderPrefix", value: "+2519" }
  ]
}

describe("inbound filters", () => {
  let cookie = ""
  let deviceId = ""
  let deviceToken = ""
  let phone: Phone

  beforeAll(async () => {
    cookie = await h.signIn(email())
    const paired = await h.pairDevice(cookie)
    deviceId = paired.deviceId
    deviceToken = paired.deviceToken
    phone = await Phone.connect(deviceToken)
    const seen = phone.frames.length
    phone.hello()
    await phone.helloAnswered(seen)
  }, 60_000)
  afterAll(() => phone?.close())

  const put = (body: unknown, auth: { cookie?: string; token?: string }) =>
    h.fetch(`/v1/devices/${deviceId}/inbound-filters`, {
      method: "PUT",
      body: JSON.stringify(body),
      ...(auth.cookie ? { cookie: auth.cookie } : {}),
      ...(auth.token ? { headers: { Authorization: `Bearer ${auth.token}` } } : {})
    })

  it("starts with no filters and sends none to the phone", async () => {
    const res = await h.fetch(`/v1/devices/${deviceId}/inbound-filters`, { cookie })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ blockOneTimeCodes: false, rules: [], updatedAt: 0 })
    expect(phone.frames.some((f) => f.type === "config" && f.inboundFilters !== undefined)).toBe(false)
  })

  it("stores the dashboard's filters (trimmed, deduplicated) and pushes them to the phone", async () => {
    const seen = phone.frames.length
    const res = await put(FILTERS, { cookie })
    expect(res.status).toBe(200)
    const stored = (await res.json()) as { updatedAt: number }
    expect(stored).toMatchObject({
      simSlots: [0],
      blockOneTimeCodes: true,
      rules: [
        { id: "r1", action: "block", match: "sender", value: "MyBank" },
        { id: "r3", action: "allow", match: "senderPrefix", value: "+2519" }
      ]
    })
    expect(stored.updatedAt).toBeGreaterThan(Date.now() - 60_000)
    expect(await phone.nextFilters(seen)).toEqual(stored)
    const read = await h.fetch(`/v1/devices/${deviceId}/inbound-filters`, { cookie })
    expect(await read.json()).toEqual(stored)
  })

  it("lets the phone edit them with its device token, and sends them again after every hello", async () => {
    const res = await put({ blockOneTimeCodes: false, rules: [] }, { token: deviceToken })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ blockOneTimeCodes: false, rules: [] })
    const seen = phone.frames.length
    phone.hello()
    expect(await phone.nextFilters(seen)).toMatchObject({ blockOneTimeCodes: false, rules: [] })
    expect((await h.fetch(`/v1/devices/${deviceId}/inbound-filters`, { headers: { Authorization: `Bearer ${deviceToken}` } })).status).toBe(
      200
    )
  })

  it("rejects bad filters, strangers and other phones' tokens", async () => {
    expect((await put({ blockOneTimeCodes: true, rules: [{ id: "x", action: "block", match: "regex", value: "a" }] }, { cookie })).status).toBe(400)
    expect((await put({ blockOneTimeCodes: true, rules: [{ id: "x", action: "block", match: "keyword", value: "" }] }, { cookie })).status).toBe(400)
    expect((await put({ blockOneTimeCodes: true, rules: [], simSlots: [8] }, { cookie })).status).toBe(400)
    const stranger = await h.signIn(email())
    expect((await put({ blockOneTimeCodes: true, rules: [] }, { cookie: stranger })).status).toBe(404)
    expect((await h.fetch(`/v1/devices/${deviceId}/inbound-filters`, { cookie: stranger })).status).toBe(404)
    const other = await h.pairDevice(stranger)
    expect((await put({ blockOneTimeCodes: true, rules: [] }, { token: other.deviceToken })).status).toBe(404)
    expect((await put({ blockOneTimeCodes: true, rules: [] }, { token: "sdt_nope" })).status).toBe(401)
  })
})

describe("diagnostics upload", () => {
  it("stores the phone's diagnostics with its device token only, and caps uploads per day", async () => {
    const cookie = await h.signIn(email())
    const paired = await h.pairDevice(cookie)
    const upload = (headers: Record<string, string>, text = "Simline diagnostics\nlink connected") =>
      h.fetch(`/v1/devices/${paired.deviceId}/diagnostics`, { method: "POST", headers, body: JSON.stringify({ text }) })
    const auth = { Authorization: `Bearer ${paired.deviceToken}` }

    const res = await upload(auth)
    expect(res.status).toBe(201)
    expect(((await res.json()) as { id: string }).id).toMatch(/^diag_/)
    const row = await h.env.DB.prepare("SELECT device_id, size_bytes FROM device_diagnostics WHERE device_id = ?")
      .bind(paired.deviceId)
      .first<{ device_id: string; size_bytes: number }>()
    expect(row?.size_bytes).toBeGreaterThan(10)

    expect((await upload({ Authorization: "Bearer sdt_nope" })).status).toBe(401)
    expect((await upload({}, "")).status).toBe(401)
    expect((await upload(auth, "")).status).toBe(400)
    for (let i = 1; i < 10; i++) expect((await upload(auth)).status).toBe(201)
    expect((await upload(auth)).status).toBe(429)
  })
})
