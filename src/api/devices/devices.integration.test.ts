/**
 * Multi-SIM end to end in workerd: a fake phone says `hello` over a real WebSocket,
 * the DeviceSession upserts `device_sims` in D1 and sends `config.sims`; the dashboard routes
 * list and edit the SIMs (and push the change to the phone); `resolveSender` picks the SIM.
 */
import { Effect, Exit } from "effect"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { type Harness, startHarness } from "../auth/testing/harness.js"
import { resolveSender, type SenderInput } from "./sender.js"

let h: Harness
let n = 0
const email = () => `sims${++n}-${Date.now()}@example.com`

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
  hello(sims: ReadonlyArray<Record<string, unknown>>) {
    this.ws.send(
      JSON.stringify({ type: "hello", protocolVersion: 1, appVersionCode: 2, sims, battery: { level: 71, charging: true }, network: "lte" })
    )
  }
  /** The next `config` frame with `sims` after `from` frames were seen. */
  async nextSimConfig(from: number) {
    const start = Date.now()
    for (;;) {
      const found = this.frames.slice(from).find((f) => f.type === "config" && Array.isArray(f.sims))
      if (found) return found.sims as Array<Record<string, unknown>>
      if (Date.now() - start > 10_000) throw new Error(`no config.sims; got ${JSON.stringify(this.frames)}`)
      await new Promise((r) => setTimeout(r, 50))
    }
  }
  close() {
    this.ws.close(1000, "bye")
  }
}

interface ApiSim {
  id: string
  slot: number
  carrier: string
  label: string | null
  phoneNumber: string | null
  isDefaultSender: boolean
  sendingEnabled: boolean
  present: boolean
}

const TWO_SIMS = [
  { slot: 0, carrier: "Verizon", isDefault: false, subscriptionId: 11 },
  { slot: 1, carrier: "T-Mobile", isDefault: true, subscriptionId: 12 }
]

const patch = (cookie: string, deviceId: string, simId: string, body: unknown) =>
  h.fetch(`/v1/devices/${deviceId}/sims/${simId}`, { method: "PATCH", body: JSON.stringify(body), cookie })

const resolve = async (workspaceId: string, from: SenderInput) => {
  const exit = await Effect.runPromiseExit(resolveSender(h.env.DB, workspaceId, from))
  return Exit.isSuccess(exit) ? { ok: exit.value } : { error: Exit.isFailure(exit) ? JSON.stringify(exit.cause) : "" }
}

describe("multi-SIM", () => {
  let cookie = ""
  let workspaceId = ""
  let deviceId = ""
  let phone: Phone
  let sims: Array<ApiSim> = []

  beforeAll(async () => {
    cookie = await h.signIn(email())
    workspaceId = await h.firstWorkspaceId(cookie)
    const paired = await h.pairDevice(cookie)
    deviceId = paired.deviceId
    phone = await Phone.connect(paired.deviceToken)
  }, 60_000)
  afterAll(() => phone?.close())

  it("upserts the SIMs from hello and answers with config.sims (phone default = default sender)", async () => {
    const seen = phone.frames.length
    phone.hello(TWO_SIMS)
    const config = await phone.nextSimConfig(seen)
    expect(config).toEqual([
      { slot: 0, sendingEnabled: true, isDefaultSender: false },
      { slot: 1, sendingEnabled: true, isDefaultSender: true }
    ])
    const res = await h.fetch(`/v1/devices/${deviceId}/sims`, { cookie })
    expect(res.status).toBe(200)
    sims = ((await res.json()) as { sims: Array<ApiSim> }).sims
    expect(sims.map((s) => [s.slot, s.carrier, s.present])).toEqual([
      [0, "Verizon", true],
      [1, "T-Mobile", true]
    ])
    expect(sims.every((s) => s.id.startsWith("sim_"))).toBe(true)
  })

  it("lists devices with presence, battery and SIMs", async () => {
    const res = await h.fetch(`/v1/workspaces/${workspaceId}/devices`, { cookie })
    const body = (await res.json()) as {
      devices: Array<{ id: string; connected: boolean; presence: string; lastSeenAt: number | null; battery: unknown; sims: Array<ApiSim> }>
    }
    const device = body.devices.find((d) => d.id === deviceId)
    expect(device?.connected).toBe(true)
    expect(device?.presence).toBe("connected")
    expect(device?.battery).toEqual({ level: 71, charging: true })
    expect(device?.lastSeenAt).toBeGreaterThan(Date.now() - 60_000)
    expect(device?.sims).toHaveLength(2)
  })

  it("lists the same devices for an API key with read (GET /v1/devices)", async () => {
    const createKey = async (scopes: ReadonlyArray<string>) => {
      const res = await h.postJson("/v1/keys", { name: `devices-${scopes.join("-")}`, scopes }, { cookie })
      return ((await res.json()) as { key: string }).key
    }
    const read = await createKey(["read"])
    const res = await h.fetch("/v1/devices", { headers: { Authorization: `Bearer ${read}` } })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { devices: Array<{ id: string; presence: string; sims: Array<ApiSim> }> }
    expect(body.devices.map((d) => d.id)).toEqual([deviceId])
    expect(body.devices[0]?.sims.map((s) => s.slot)).toEqual([0, 1])

    const sendOnly = await createKey(["send"])
    expect((await h.fetch("/v1/devices", { headers: { Authorization: `Bearer ${sendOnly}` } })).status).toBe(403)
    expect((await h.fetch("/v1/devices", { headers: { Authorization: "Bearer sl_live_nope" } })).status).toBe(401)
    expect((await h.fetch("/v1/devices")).status).toBe(401)
  })

  it("edits label, number and default sender; one default per phone; pushes config to the phone", async () => {
    const [first, second] = sims
    const seen = phone.frames.length
    const res = await patch(cookie, deviceId, first!.id, { label: "Support line", phoneNumber: "+1 (212) 555-0142", isDefaultSender: true })
    expect(res.status).toBe(200)
    const updated = (await res.json()) as ApiSim
    expect(updated).toMatchObject({ label: "Support line", phoneNumber: "+12125550142", isDefaultSender: true })

    const list = ((await (await h.fetch(`/v1/devices/${deviceId}/sims`, { cookie })).json()) as { sims: Array<ApiSim> }).sims
    expect(list.filter((s) => s.isDefaultSender).map((s) => s.id)).toEqual([first!.id])

    expect(await phone.nextSimConfig(seen)).toEqual([
      { slot: 0, label: "Support line", phoneNumber: "+12125550142", sendingEnabled: true, isDefaultSender: true },
      { slot: 1, sendingEnabled: true, isDefaultSender: false }
    ])

    const off = await patch(cookie, deviceId, second!.id, { sendingEnabled: false, label: "Personal" })
    expect(((await off.json()) as ApiSim).sendingEnabled).toBe(false)
  })

  it("rejects bad input, other people's devices and unknown SIMs", async () => {
    const simId = sims[0]!.id
    expect((await patch(cookie, deviceId, simId, { phoneNumber: "0911 234" })).status).toBe(400)
    expect((await patch(cookie, deviceId, simId, { label: "x".repeat(65) })).status).toBe(400)
    expect((await patch(cookie, deviceId, "sim_nope", { label: "x" })).status).toBe(404)
    const stranger = await h.signIn(email())
    expect((await patch(stranger, deviceId, simId, { label: "mine" })).status).toBe(404)
    expect((await h.fetch(`/v1/devices/${deviceId}/sims`, { cookie: stranger })).status).toBe(404)
    expect((await h.fetch(`/v1/workspaces/${workspaceId}/devices`, { cookie: stranger })).status).toBe(404)
  })

  it("keeps numbers unique in a workspace", async () => {
    const other = await h.pairDevice(cookie)
    const otherPhone = await Phone.connect(other.deviceToken)
    const seen = otherPhone.frames.length
    otherPhone.hello([{ slot: 0, carrier: "AT&T", isDefault: true, subscriptionId: 1 }])
    await otherPhone.nextSimConfig(seen)
    const otherSims = ((await (await h.fetch(`/v1/devices/${other.deviceId}/sims`, { cookie })).json()) as { sims: Array<ApiSim> }).sims
    const res = await patch(cookie, other.deviceId, otherSims[0]!.id, { phoneNumber: "+12125550142" })
    expect(res.status).toBe(409)
    expect(((await res.json()) as { error: string }).error).toBe("phone_number_taken")
    otherPhone.close()
  })

  it("resolves senders: SIM id, number, device, device + slot; typed errors otherwise", async () => {
    const [support, personal] = sims
    expect(await resolve(workspaceId, support!.id)).toEqual({ ok: { deviceId, simSlot: 0, simId: support!.id } })
    expect(await resolve(workspaceId, "+1 212 555 0142")).toEqual({ ok: { deviceId, simSlot: 0, simId: support!.id } })
    expect(await resolve(workspaceId, deviceId)).toEqual({ ok: { deviceId, simSlot: 0, simId: support!.id } })
    expect(await resolve(workspaceId, { deviceId, simSlot: 0 })).toEqual({ ok: { deviceId, simSlot: 0, simId: support!.id } })

    expect((await resolve(workspaceId, personal!.id)).error).toContain("SimSendingDisabled")
    expect((await resolve(workspaceId, { deviceId, simSlot: 1 })).error).toContain("SimSendingDisabled")
    expect((await resolve(workspaceId, { deviceId, simSlot: 5 })).error).toContain("UnknownSim")
    expect((await resolve(workspaceId, "sim_unknown")).error).toContain("UnknownSim")
    expect((await resolve(workspaceId, "+15550000000")).error).toContain("UnknownSim")
    expect((await resolve("ws_other", deviceId)).error).toContain("DeviceNotInWorkspace")
    expect((await resolve("ws_other", support!.id)).error).toContain("UnknownSim")
  })

  it("POST /v1/messages sends from a SIM id or number, passes the slot to the phone, refuses SIMs turned off", async () => {
    const [support, personal] = sims
    const keyRes = await h.postJson("/v1/keys", { name: "sims test" }, { cookie })
    expect(keyRes.status).toBe(201)
    const key = ((await keyRes.json()) as { key: string }).key
    const send = (from: unknown) =>
      h.fetch("/v1/messages", {
        method: "POST",
        headers: { Authorization: `Bearer ${key}` },
        body: JSON.stringify({ to: "+12125550100", body: "Your table is ready", from })
      })

    for (const from of [support!.id, "+1 (212) 555-0142", deviceId, { deviceId, simSlot: 0 }]) {
      const res = await send(from)
      expect(res.status).toBe(202)
      const message = (await res.json()) as { id: string; deviceId: string; simSlot: number | null }
      expect(message).toMatchObject({ deviceId, simSlot: 0 })
      const frame = await (async () => {
        const start = Date.now()
        for (;;) {
          const f = phone.frames.find((x) => x.type === "send" && x.id === message.id)
          if (f) return f
          if (Date.now() - start > 10_000) throw new Error("no send frame")
          await new Promise((r) => setTimeout(r, 50))
        }
      })()
      expect(frame.simSlot).toBe(0)
    }

    for (const from of [personal!.id, { deviceId, simSlot: 1 }]) {
      const res = await send(from)
      expect(res.status).toBe(400)
      expect(((await res.json()) as { message: string }).message).toMatch(/sending is turned off/)
    }
    expect((await send("+15550000000")).status).toBe(400)
  })

  it("marks a swapped-out SIM absent and restores it, label intact, when it comes back", async () => {
    const [support] = sims
    let seen = phone.frames.length
    phone.hello([{ slot: 0, carrier: "Mint Mobile", isDefault: true, subscriptionId: 20 }, TWO_SIMS[1]!])
    expect((await phone.nextSimConfig(seen)).map((c) => [c.slot, c.label])).toEqual([
      [0, undefined],
      [1, "Personal"]
    ])
    const during = ((await (await h.fetch(`/v1/devices/${deviceId}/sims`, { cookie })).json()) as { sims: Array<ApiSim> }).sims
    expect(during.find((s) => s.id === support!.id)).toMatchObject({ present: false, label: "Support line" })
    expect(during).toHaveLength(3)
    // The default sender is out of the phone: a device-only `from` falls back to a usable SIM.
    expect((await resolve(workspaceId, support!.id)).error).toContain("SimNotPresent")
    expect((await resolve(workspaceId, deviceId)).ok?.simSlot).toBe(0)

    seen = phone.frames.length
    phone.hello(TWO_SIMS)
    expect((await phone.nextSimConfig(seen))[0]).toMatchObject({ slot: 0, label: "Support line", isDefaultSender: true })
  })
})

describe("auto sender and SIMs turned off", () => {
  it("skips a phone whose SIMs all have sending off, and answers no_device when none is left", async () => {
    const cookie = await h.signIn(email())
    const workspaceId = await h.firstWorkspaceId(cookie)
    const keyRes = await h.postJson("/v1/keys", { name: "auto", workspaceId }, { cookie })
    const key = ((await keyRes.json()) as { key: string }).key
    const send = () =>
      h.fetch("/v1/messages", {
        method: "POST",
        headers: { Authorization: `Bearer ${key}` },
        body: JSON.stringify({ to: "+12125550100", body: "hi" })
      })

    const paired = await h.pairDevice(cookie)
    const phone = await Phone.connect(paired.deviceToken)
    const seen = phone.frames.length
    phone.hello([{ slot: 0, carrier: "Verizon", isDefault: true, subscriptionId: 1 }])
    await phone.nextSimConfig(seen)
    const sims = ((await (await h.fetch(`/v1/devices/${paired.deviceId}/sims`, { cookie })).json()) as { sims: Array<ApiSim> }).sims
    expect((await send()).status).toBe(202)

    expect((await patch(cookie, paired.deviceId, sims[0]!.id, { sendingEnabled: false })).status).toBe(200)
    const res = await send()
    expect(res.status).toBe(409)
    expect(((await res.json()) as { error: string }).error).toBe("no_device")
    phone.close()
  })
})
