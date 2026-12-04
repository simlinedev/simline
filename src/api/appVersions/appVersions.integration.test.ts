/**
 * App updates end to end, against the real Worker with a policy that retires Android
 * below 0.2.2 (202): `/health`, a refused `hello` (frame + 4003), the device list's update
 * status, `from` naming a refused phone (409), and `auto` skipping it.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { type ApiHarness, FakePhone, startApiHarness } from "../http/testing.js"

let h: ApiHarness

const POLICY = { android: { latestVersionCode: 203, minSupportedVersionCode: 202, message: "0.2.1 and older are retired." } }

beforeAll(async () => {
  h = await startApiHarness({ APP_VERSION_POLICY: JSON.stringify(POLICY) })
}, 120_000)
afterAll(() => h?.server.close())

let numberCounter = 0
const freshNumber = () => `+1555${String(2_000_000 + ++numberCounter * 7919).slice(-7)}`

interface ApiDevice {
  readonly id: string
  readonly appVersion: string
  readonly appVersionCode: number
  readonly presence: string
  readonly updateStatus: string
  readonly latestVersionCode: number
  readonly updateUrl: string
}

const listDevices = async (cookie: string) => {
  const workspaceId = await h.firstWorkspaceId(cookie)
  const res = await h.fetch(`/v1/workspaces/${workspaceId}/devices`, { cookie })
  expect(res.status).toBe(200)
  return ((await res.json()) as { devices: Array<ApiDevice> }).devices
}

/** Pairs a phone that says hello with `appVersionCode`; returns it once the server answered. */
const phoneAt = async (cookie: string, appVersionCode: number) => {
  const device = await h.pairDevice(cookie)
  const phone = await FakePhone.connect(h.baseUrl, device.deviceToken)
  const closed = new Promise<CloseEvent>((r) => phone.ws.addEventListener("close", r))
  phone.hello([{ slot: 0, carrier: "Carrier A", isDefault: true }], { appVersionCode })
  await phone.waitFor((f) => f["type"] === "updateRequired" || (f["type"] === "config" && Array.isArray(f["sims"])))
  return { device, phone, closed }
}

describe("app versions", () => {
  it("GET /health keeps ok and adds the policy; GET /v1/app/version is the same policy", async () => {
    const health = await h.fetch("/health")
    expect(health.status).toBe(200)
    expect(health.headers.get("Cache-Control")).toContain("max-age")
    const body = (await health.json()) as { ok: boolean; app: Record<string, Record<string, unknown>> }
    expect(body.ok).toBe(true)
    expect(body.app["android"]).toMatchObject({
      latestVersionCode: 203,
      recommendedVersionCode: 203,
      minSupportedVersionCode: 202,
      updateUrl: "https://github.com/simlinedev/android/releases/latest",
      fallbackUrl: "https://github.com/simlinedev/android/releases/latest",
      message: "0.2.1 and older are retired."
    })
    expect(body.app["macos"]).toMatchObject({ minSupportedVersionCode: 0, updateCommand: "npx @simline/mac@0.1.0 install" })
    expect(await (await h.fetch("/v1/app/version")).json()).toEqual(body.app)
  })

  it("refuses an outdated phone; the dashboard says Update required; from → 409; auto skips it", async () => {
    const cookie = await h.newUser()
    const key = await h.createKey(cookie)

    const old = await phoneAt(cookie, 201)
    expect(await old.phone.waitFor((f) => f["type"] === "updateRequired")).toMatchObject({
      minVersionCode: 202,
      latestVersionCode: 203,
      fallbackUrl: "https://github.com/simlinedev/android/releases/latest"
    })
    expect((await old.closed).code).toBe(4003)

    const listed = await h.until(async () => {
      const d = (await listDevices(cookie)).find((x) => x.id === old.device.deviceId)
      return d?.presence === "update_required" ? d : undefined
    })
    expect(listed).toMatchObject({ appVersionCode: 201, appVersion: "0.2.1", updateStatus: "update_required", latestVersionCode: 203 })

    // Only the outdated phone: auto has nobody.
    const none = await h.api(key, "/v1/messages", { body: { to: freshNumber(), body: "hi" } })
    expect(none.status).toBe(409)
    expect(((await none.json()) as { error: string }).error).toBe("no_device")

    // Naming it: a clear 409.
    const named = await h.api(key, "/v1/messages", { body: { to: freshNumber(), body: "hi", from: old.device.deviceId } })
    expect(named.status).toBe(409)
    expect(await named.json()).toMatchObject({ error: "device_update_required", deviceId: old.device.deviceId, minVersionCode: 202 })

    // A current phone joins: auto sends from it, never the outdated one.
    const current = await phoneAt(cookie, 203)
    const sent = await h.sendMessage(key, { to: freshNumber(), body: "auto" })
    expect(sent).toMatchObject({ deviceId: current.device.deviceId })
    await current.phone.waitFor((f) => f["type"] === "send" && f["id"] === sent.id)
    const statuses = Object.fromEntries((await listDevices(cookie)).map((d) => [d.id, d.updateStatus]))
    expect(statuses).toEqual({ [old.device.deviceId]: "update_required", [current.device.deviceId]: "current" })
    current.phone.close()
  })

  it("a phone at the minimum but below latest connects and gets the soft prompt", async () => {
    const cookie = await h.newUser()
    const { device, phone } = await phoneAt(cookie, 202)
    const config = await phone.waitFor((f) => f["type"] === "config" && f["latestVersionCode"] !== undefined)
    expect(config).toMatchObject({ latestVersionCode: 203, updateUrl: "https://github.com/simlinedev/android/releases/latest" })
    expect(phone.frames.some((f) => f["type"] === "updateRequired")).toBe(false)
    const listed = await h.until(async () => (await listDevices(cookie)).find((d) => d.id === device.deviceId && d.appVersionCode === 202))
    expect(listed).toMatchObject({ updateStatus: "update_available", appVersion: "0.2.2" })
    phone.close()
  })
})
