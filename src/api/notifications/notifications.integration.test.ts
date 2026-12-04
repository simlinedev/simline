/**
 * The notification routes in the real Worker (workerd, local D1): the welcome email after the
 * first sign-in, the checklist, preferences, and unsubscribe links (confirm page, one-click).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { EMAIL_LOG_PREFIX } from "../auth/providers/EmailSender.js"
import { type Harness, startHarness } from "../auth/testing/harness.js"

let h: Harness
let n = 0
const email = () => `maya${++n}-${Date.now()}@example.com`

interface LoggedEmail {
  readonly to: string
  readonly from?: string
  readonly subject: string
  readonly text: string
  readonly headers?: Record<string, string>
}

const emailsTo = (to: string): Array<LoggedEmail> =>
  h.server.getLogs().flatMap((log) => {
    const at = log.message.indexOf(EMAIL_LOG_PREFIX)
    if (at < 0) return []
    const mail = JSON.parse(log.message.slice(at + EMAIL_LOG_PREFIX.length)) as LoggedEmail
    return mail.to === to ? [mail] : []
  })

const unsubscribePath = (mail: LoggedEmail) => {
  const header = mail.headers?.["List-Unsubscribe"] ?? ""
  const url = new URL(header.slice(1, -1))
  return `${url.pathname}${url.search}`
}

const preferences = async (cookie: string) =>
  ((await (await h.fetch("/v1/notifications/preferences", { cookie })).json()) as { preferences: Record<string, boolean> }).preferences

beforeAll(async () => {
  h = await startHarness("test")
}, 120_000)
afterAll(() => h?.server.close())

describe("welcome email", () => {
  it("is sent once, after the first sign-in only", async () => {
    const address = email()
    await h.signIn(address)
    await h.signIn(address)
    const welcomes = emailsTo(address).filter((m) => m.subject === "Welcome to Simline")
    expect(welcomes).toHaveLength(1)
    expect(welcomes[0]?.from).toBe("Simline <notify@example.com>")
    expect(welcomes[0]?.headers?.["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click")
  })
})

describe("onboarding checklist", () => {
  it("follows the workspace's data and is dismissed per user", async () => {
    const cookie = await h.signIn(email())
    const workspaceId = await h.firstWorkspaceId(cookie)
    const get = async () => (await h.fetch(`/v1/onboarding?workspaceId=${workspaceId}`, { cookie })).json() as Promise<Record<string, unknown>>
    expect(await get()).toMatchObject({ workspaceId, complete: false, dismissedAt: null, steps: { phone: false, testText: false } })
    await h.pairDevice(cookie)
    expect(await get()).toMatchObject({ steps: { app: true, phone: true, testText: false } })
    expect((await h.postJson("/v1/onboarding/dismiss", {}, { cookie })).status).toBe(204)
    expect((await get()).dismissedAt).toEqual(expect.any(String))
    expect((await h.postJson("/v1/onboarding/reopen", {}, { cookie })).status).toBe(204)
    expect((await get()).dismissedAt).toBeNull()
  })

  it("needs a session and membership", async () => {
    expect((await h.fetch("/v1/onboarding")).status).toBe(401)
    const cookie = await h.signIn(email())
    expect((await h.fetch("/v1/onboarding?workspaceId=ws_someone_else", { cookie })).status).toBe(404)
  })
})

describe("preferences", () => {
  it("reads and patches the signed-in user's email preferences", async () => {
    const address = email()
    const cookie = await h.signIn(address)
    const res = await h.fetch("/v1/notifications/preferences", { cookie })
    expect(await res.json()).toEqual({ email: address, preferences: { onboarding: true, phoneAlerts: true, usage: true, weeklySummary: false } })
    const patched = await h.fetch("/v1/notifications/preferences", { cookie, method: "PATCH", body: JSON.stringify({ weeklySummary: true }) })
    expect(patched.status).toBe(200)
    expect(await preferences(cookie)).toMatchObject({ weeklySummary: true, onboarding: true })
    expect((await h.fetch("/v1/notifications/preferences", { cookie, method: "PATCH", body: JSON.stringify({ usage: "no" }) })).status).toBe(400)
    expect((await h.fetch("/v1/notifications/preferences")).status).toBe(401)
  })
})

describe("unsubscribe links", () => {
  it("show a confirm page on GET (changing nothing) and unsubscribe on POST", async () => {
    const address = email()
    const cookie = await h.signIn(address)
    const welcome = emailsTo(address).find((m) => m.subject === "Welcome to Simline") as LoggedEmail
    const path = unsubscribePath(welcome)
    expect(welcome.text).toContain(path)

    const confirm = await h.fetch(path)
    expect(confirm.status).toBe(200)
    expect(confirm.headers.get("Content-Type")).toContain("text/html")
    const html = await confirm.text()
    expect(html).toContain("Unsubscribe from getting-started emails?")
    expect(html).toContain(address)
    expect((await preferences(cookie)).onboarding).toBe(true)

    // RFC 8058 one-click, as a mail provider sends it.
    const oneClick = await h.fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "List-Unsubscribe=One-Click"
    })
    expect(oneClick.status).toBe(200)
    expect(await preferences(cookie)).toEqual({ onboarding: false, phoneAlerts: true, usage: true, weeklySummary: false })

    // The page's "all emails" button.
    await h.fetch(path, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "scope=all" })
    expect(await preferences(cookie)).toEqual({ onboarding: false, phoneAlerts: false, usage: false, weeklySummary: false })
  })

  it("refuse a tampered or unknown token", async () => {
    const address = email()
    await h.signIn(address)
    const path = unsubscribePath(emailsTo(address).find((m) => m.subject === "Welcome to Simline") as LoggedEmail)
    const tampered = path.replace("onboarding", "usage")
    expect((await h.fetch(tampered)).status).toBe(400)
    expect((await h.fetch(tampered, { method: "POST", body: "List-Unsubscribe=One-Click", headers: { "Content-Type": "application/x-www-form-urlencoded" } })).status).toBe(400)
    expect((await h.fetch("/v1/notifications/unsubscribe?t=nope")).status).toBe(400)
  })
})
