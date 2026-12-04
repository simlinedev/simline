import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { PAIRING_ALPHABET } from "./crypto.js"
import { DEV_DEVICE_TOKEN, DEV_PAIRING_CODE } from "./dev.js"
import { APP_URL, freshIp, type Harness, startHarness } from "./testing/harness.js"

let h: Harness
let n = 0
const email = () => `user${++n}-${Date.now()}@example.com`

beforeAll(async () => {
  h = await startHarness("test")
}, 120_000)
afterAll(() => h?.server.close())

describe("pairing codes", () => {
  it("creates a 6-char code with a 5-minute expiry and a QR payload", async () => {
    const cookie = await h.signIn(email())
    const before = Date.now()
    const { code, expiresAt, qrPayload } = await h.createCode(cookie)
    expect(code).toMatch(new RegExp(`^[${PAIRING_ALPHABET}]{6}$`))
    expect(qrPayload).toBe(`https://simline.dev/pair/${code}`)
    const ttl = Date.parse(expiresAt) - before
    expect(ttl).toBeGreaterThan(4.9 * 60_000)
    expect(ttl).toBeLessThanOrEqual(5 * 60_000 + 5_000)
  })

  it("requires a signed-in user", async () => {
    expect((await h.postJson("/v1/pairing/codes", {})).status).toBe(401)
  })

  it("claims a code and returns a device token that opens the device socket", async () => {
    const cookie = await h.signIn(email())
    const workspaceId = await h.firstWorkspaceId(cookie)
    const { code } = await h.createCode(cookie, workspaceId)
    const res = await h.claim(code)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { deviceId: string; deviceToken: string; workspaceName: string; deviceName: string }
    expect(body.deviceId).toMatch(/^dev_/)
    expect(body.deviceToken).toMatch(/^sdt_/)
    expect(body.deviceName).toBe("Pixel 8")
    expect(body.workspaceName).toMatch(/workspace/)

    // Only the hash is stored.
    const rows = await h.env.DB.prepare("SELECT token_hash FROM device_tokens WHERE device_id = ?").bind(body.deviceId).all<{ token_hash: string }>()
    expect(rows.results).toHaveLength(1)
    expect(rows.results[0]?.token_hash).not.toContain(body.deviceToken)
    expect(rows.results[0]?.token_hash).toMatch(/^[0-9a-f]{64}$/)

    // Auth passes; the DO answers 426 because this is not a WebSocket upgrade.
    expect((await h.connect(body.deviceToken)).status).toBe(426)

    const devices = await h.fetch(`/v1/workspaces/${workspaceId}/devices`, { cookie })
    const list = (await devices.json()) as { devices: Array<{ id: string }> }
    expect(list.devices.map((d) => d.id)).toEqual([body.deviceId])
  })

  it("rejects an expired code with 410", async () => {
    const cookie = await h.signIn(email())
    const { code } = await h.createCode(cookie)
    await h.env.DB.prepare("UPDATE pairing_codes SET expires_at = ? WHERE code = ?").bind(Date.now() - 1, code).run()
    const res = await h.claim(code)
    expect(res.status).toBe(410)
  })

  it("rejects reuse of a claimed code with 410", async () => {
    const cookie = await h.signIn(email())
    const { code } = await h.createCode(cookie)
    expect((await h.claim(code)).status).toBe(200)
    expect((await h.claim(code)).status).toBe(410)
  })

  it("lets only one of two concurrent claims win", async () => {
    const cookie = await h.signIn(email())
    const { code } = await h.createCode(cookie)
    const statuses = (await Promise.all([h.claim(code), h.claim(code), h.claim(code)])).map((r) => r.status).sort()
    expect(statuses).toEqual([200, 410, 410])
  })

  it("rejects an unknown code with 404 and malformed bodies with 400", async () => {
    expect((await h.claim("ZZZZZ2")).status).toBe(404)
    expect((await h.postJson("/v1/pairing/claim", { code: "nope" })).status).toBe(400)
  })

  it("rate-limits claims per IP", async () => {
    const ip = freshIp()
    const statuses: Array<number> = []
    for (let i = 0; i < 11; i++) statuses.push((await h.claim("ZZZZZ2", ip)).status)
    expect(statuses.slice(0, 10).every((s) => s === 404)).toBe(true)
    expect(statuses[10]).toBe(429)
    // Another IP is unaffected.
    expect((await h.claim("ZZZZZ2")).status).toBe(404)
  })
})

describe("workspace isolation", () => {
  it("rejects codes, device lists and unpairing across workspaces", async () => {
    const alice = await h.signIn(email())
    const bob = await h.signIn(email())
    const aliceWs = await h.firstWorkspaceId(alice)
    const device = await h.pairDevice(alice)

    expect((await h.postJson("/v1/pairing/codes", { workspaceId: aliceWs }, { cookie: bob })).status).toBe(404)
    expect((await h.fetch(`/v1/workspaces/${aliceWs}/devices`, { cookie: bob })).status).toBe(404)
    expect((await h.fetch(`/v1/devices/${device.deviceId}`, { method: "DELETE", cookie: bob })).status).toBe(404)
    // Bob's attempt changed nothing.
    expect((await h.connect(device.deviceToken)).status).toBe(426)
  })

  it("lets a device rotate only its own FCM token", async () => {
    const cookie = await h.signIn(email())
    const a = await h.pairDevice(cookie)
    const b = await h.pairDevice(cookie)
    const rotate = (deviceId: string, token: string) =>
      h.postJson(`/v1/devices/${deviceId}/fcm-token`, { fcmToken: "fcm-rotated" }, { headers: { Authorization: `Bearer ${token}` } })

    expect((await rotate(a.deviceId, a.deviceToken)).status).toBe(204)
    const row = await h.env.DB.prepare("SELECT fcm_token FROM devices WHERE id = ?").bind(a.deviceId).first<{ fcm_token: string }>()
    expect(row?.fcm_token).toBe("fcm-rotated")
    expect((await rotate(b.deviceId, a.deviceToken)).status).toBe(404)
    expect((await rotate(a.deviceId, "sdt_bogus")).status).toBe(401)
  })

  it("lets owners add members, who can then pair devices", async () => {
    const ownerEmail = email()
    const memberEmail = email()
    const owner = await h.signIn(ownerEmail)
    const member = await h.signIn(memberEmail)
    const ws = await h.firstWorkspaceId(owner)

    // A member can't add people; non-members can't see the workspace.
    expect((await h.postJson(`/v1/workspaces/${ws}/members`, { email: memberEmail, role: "member" }, { cookie: member })).status).toBe(404)
    expect((await h.postJson(`/v1/workspaces/${ws}/members`, { email: memberEmail, role: "member" }, { cookie: owner })).status).toBe(204)
    expect((await h.postJson(`/v1/workspaces/${ws}/members`, { email: ownerEmail, role: "member" }, { cookie: member })).status).toBe(403)
    expect((await h.postJson("/v1/pairing/codes", { workspaceId: ws }, { cookie: member })).status).toBe(201)

    const members = (await (await h.fetch(`/v1/workspaces/${ws}/members`, { cookie: member })).json()) as {
      members: Array<{ email: string; role: string }>
    }
    expect(members.members.map((m) => [m.email, m.role]).sort()).toEqual([[memberEmail, "member"], [ownerEmail, "owner"]].sort())
  })
})

describe("device tokens", () => {
  it("returns 401 for a missing, unknown or revoked token", async () => {
    const cookie = await h.signIn(email())
    const device = await h.pairDevice(cookie)

    expect((await h.fetch("/v1/device/connect")).status).toBe(401)
    expect((await h.connect("sdt_not-a-real-token")).status).toBe(401)

    expect((await h.fetch(`/v1/devices/${device.deviceId}`, { method: "DELETE", cookie })).status).toBe(204)
    expect((await h.connect(device.deviceToken)).status).toBe(401)
    const revoked = await h.env.DB.prepare("SELECT revoked_at FROM device_tokens WHERE device_id = ?").bind(device.deviceId).first<{ revoked_at: number | null }>()
    expect(revoked?.revoked_at).not.toBeNull()
    // Unpairing twice is a 404, not a crash.
    expect((await h.fetch(`/v1/devices/${device.deviceId}`, { method: "DELETE", cookie })).status).toBe(404)
  })

  it("rejects the dev pairing code and dev token outside development", async () => {
    expect((await h.claim(DEV_PAIRING_CODE)).status).toBe(404)
    expect((await h.connect(DEV_DEVICE_TOKEN)).status).toBe(401)
  })
})

describe("sign in", () => {
  it("magic links are single use and need a valid Turnstile token", async () => {
    const address = email()
    expect((await h.postJson("/v1/auth/email", { email: address, turnstileToken: "wrong" })).status).toBe(400)
    await h.signIn(address)
    const token = h.lastMagicToken(address)
    expect((await h.postJson("/v1/auth/email/verify", { token })).status).toBe(400)
  })

  it("GET on a magic link only renders a confirm form (mail scanners can't burn it)", async () => {
    const address = email()
    await h.postJson("/v1/auth/email", { email: address, turnstileToken: "XXXX.DUMMY.TOKEN.XXXX" })
    const token = h.lastMagicToken(address) ?? ""
    const page = await h.fetch(`/v1/auth/email/verify?token=${token}`)
    expect(page.status).toBe(200)
    expect(await page.text()).toContain('method="post"')
    const form = new URLSearchParams({ token })
    const res = await h.fetch("/v1/auth/email/verify", {
      method: "POST",
      body: form.toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" }
    })
    expect(res.status).toBe(303)
    expect(res.headers.get("Location")).toBe(APP_URL)
    const cookie = res.headers.get("Set-Cookie") ?? ""
    expect(cookie).toMatch(/simline_session=.+; Path=\/; Max-Age=\d+; HttpOnly; Secure; SameSite=Lax/)
  })

  it("rejects forged or signed-out sessions", async () => {
    const cookie = await h.signIn(email())
    expect((await h.fetch("/v1/auth/me", { cookie })).status).toBe(200)
    const [name, value = ""] = cookie.split("=")
    const forged = `${name}=${value.slice(0, -2)}xx`
    expect((await h.fetch("/v1/auth/me", { cookie: forged })).status).toBe(401)
    expect((await h.fetch("/v1/auth/sign-out", { method: "POST", cookie })).status).toBe(204)
    expect((await h.fetch("/v1/auth/me", { cookie })).status).toBe(401)
  })

  it("rejects cookie-authenticated writes from other origins", async () => {
    const cookie = await h.signIn(email())
    const res = await h.postJson("/v1/pairing/codes", {}, { cookie, headers: { Origin: "https://evil.example" } })
    expect(res.status).toBe(403)
  })

  it("gives the dashboard origin credentialed CORS, including JSON and DELETE preflights", async () => {
    const app = new URL(APP_URL).origin
    for (const [path, method] of [
      ["/v1/pairing/codes", "POST"],
      ["/v1/devices/dev_x", "DELETE"],
      ["/v1/account", "DELETE"],
      ["/v1/workspaces/ws_x/members/usr_x", "DELETE"]
    ] as const) {
      const pre = await h.fetch(path, {
        method: "OPTIONS",
        headers: { Origin: app, "Access-Control-Request-Method": method, "Access-Control-Request-Headers": "content-type" }
      })
      expect(pre.status).toBe(204)
      expect(pre.headers.get("Access-Control-Allow-Origin")).toBe(app)
      expect(pre.headers.get("Access-Control-Allow-Credentials")).toBe("true")
      expect(pre.headers.get("Access-Control-Allow-Methods")).toContain(method)
      expect(pre.headers.get("Access-Control-Allow-Headers")?.toLowerCase()).toContain("content-type")
    }
    const cookie = await h.signIn(email())
    const me = await h.fetch("/v1/auth/me", { cookie, headers: { Origin: app } })
    expect(me.status).toBe(200)
    expect(me.headers.get("Access-Control-Allow-Origin")).toBe(app)
    const created = await h.postJson("/v1/pairing/codes", {}, { cookie, headers: { Origin: app } })
    expect(created.status).toBe(201)
    const other = await h.fetch("/v1/auth/me", { cookie, headers: { Origin: "https://evil.example" } })
    expect(other.headers.get("Access-Control-Allow-Origin")).toBeNull()
  })

  it("signs in through the OAuth flow and links the account", async () => {
    const start = await h.fetch("/v1/auth/oauth/github/start")
    expect(start.status).toBe(302)
    const stateCookie = (start.headers.get("Set-Cookie") ?? "").split(";")[0] ?? ""
    const location = new URL(start.headers.get("Location") ?? "")
    const address = email()
    location.searchParams.set("code", `test:gh-${n}:${address}`)

    // Without the state cookie (CSRF / replay) the callback is refused.
    expect((await h.fetch(location.pathname + location.search)).status).toBe(400)

    const callback = await h.fetch(location.pathname + location.search, { cookie: stateCookie })
    expect(callback.status).toBe(303)
    const session = (callback.headers.get("Set-Cookie") ?? "").split(";")[0] ?? ""
    const me = (await (await h.fetch("/v1/auth/me", { cookie: session })).json()) as { user: { email: string } }
    expect(me.user.email).toBe(address)
    expect((await h.fetch("/v1/auth/oauth/myspace/start")).status).toBe(404)
  })
})

describe("account deletion", () => {
  it("deletes the user, their workspace data and revokes their devices", async () => {
    const address = email()
    const cookie = await h.signIn(address)
    const ws = await h.firstWorkspaceId(cookie)
    const device = await h.pairDevice(cookie)

    expect((await h.fetch("/v1/account", { method: "DELETE", cookie })).status).toBe(204)
    expect((await h.fetch("/v1/auth/me", { cookie })).status).toBe(401)
    expect((await h.connect(device.deviceToken)).status).toBe(401)
    const count = async (sql: string, ...params: Array<string>) =>
      (await h.env.DB.prepare(sql).bind(...params).first<{ n: number }>())?.n
    expect(await count("SELECT COUNT(*) AS n FROM users WHERE email = ?", address)).toBe(0)
    expect(await count("SELECT COUNT(*) AS n FROM workspaces WHERE id = ?", ws)).toBe(0)
    expect(await count("SELECT COUNT(*) AS n FROM devices WHERE workspace_id = ?", ws)).toBe(0)
    expect(await count("SELECT COUNT(*) AS n FROM device_tokens WHERE device_id = ?", device.deviceId)).toBe(0)
  })
})
