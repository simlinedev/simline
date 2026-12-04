/** `/setup`: the owner account from SETUP_TOKEN, then owner sign-in with the same link. */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { type Harness, startHarness } from "./testing/harness.js"

const TOKEN = "setup-token-0123456789abcdef"
let h: Harness

beforeAll(async () => {
  h = await startHarness("test", { SETUP_TOKEN: TOKEN, OWNER_EMAIL: "Owner@Example.com" })
}, 120_000)
afterAll(() => h?.server.close())

const form = (token: string) =>
  h.fetch("/setup", { method: "POST", body: new URLSearchParams({ token }).toString(), headers: { "Content-Type": "application/x-www-form-urlencoded" } })

const me = async (setCookie: string | null) => {
  const cookie = (setCookie ?? "").split(";")[0] ?? ""
  return (await (await h.fetch("/v1/auth/me", { cookie })).json()) as { user: { email: string } }
}

describe("/setup", () => {
  it("refuses a wrong token and creates the owner with the right one", async () => {
    expect((await h.fetch(`/setup?token=wrong-token-0123456789abcdef`)).status).toBe(403)
    const page = await h.fetch(`/setup?token=${TOKEN}`)
    expect(page.status).toBe(200)
    expect(await page.text()).toContain("owner@example.com")

    const created = await form(TOKEN)
    expect(created.status).toBe(303)
    expect((await me(created.headers.get("Set-Cookie"))).user.email).toBe("owner@example.com")
  })

  it("then signs the owner in again with the same token, and nobody without it", async () => {
    expect((await h.fetch("/setup")).status).toBe(404)
    expect((await form("wrong-token-0123456789abcdef")).status).toBe(403)
    const page = await h.fetch(`/setup?token=${TOKEN}`)
    expect(await page.text()).toContain("Sign in as the owner")

    const again = await form(TOKEN)
    expect(again.status).toBe(303)
    expect((await me(again.headers.get("Set-Cookie"))).user.email).toBe("owner@example.com")
  })
})
