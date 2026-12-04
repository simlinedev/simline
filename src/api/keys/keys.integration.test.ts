import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { type ApiHarness, startApiHarness } from "../http/testing.js"

let h: ApiHarness

beforeAll(async () => {
  h = await startApiHarness()
}, 120_000)
afterAll(() => h?.server.close())

interface KeyBody {
  readonly id: string
  readonly workspaceId: string
  readonly name: string
  readonly prefix: string
  readonly scopes: Array<string>
  readonly createdAt: string
  readonly lastUsedAt: string | null
  readonly key?: string
}

describe("POST /v1/keys", () => {
  it("creates a key, shows it once and stores only its hash", async () => {
    const cookie = await h.newUser()
    const workspaceId = await h.firstWorkspaceId(cookie)
    const res = await h.postJson("/v1/keys", { name: "Zapier" }, { cookie })
    expect(res.status).toBe(201)
    expect(res.headers.get("Cache-Control")).toBe("no-store")
    const body = (await res.json()) as KeyBody
    expect(body.key).toMatch(/^sl_live_[A-Za-z0-9_-]{40,}$/)
    expect(body.id).toMatch(/^key_/)
    expect(body.prefix).toBe(body.key?.slice(0, 12))
    expect(body.scopes).toEqual(["send", "read"])
    expect(body.workspaceId).toBe(workspaceId)
    expect(body.lastUsedAt).toBeNull()

    const row = await h.env.DB.prepare("SELECT token_hash, scopes FROM api_keys WHERE id = ?").bind(body.id).first<{ token_hash: string; scopes: string }>()
    expect(row?.token_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(row?.token_hash).not.toContain(body.key)
    expect(row?.scopes).toBe("send read")

    const list = (await (await h.fetch("/v1/keys", { cookie })).json()) as { keys: Array<KeyBody> }
    expect(list.keys.map((k) => k.id)).toEqual([body.id])
    expect(list.keys[0]?.key).toBeUndefined()
  })

  it("honours scopes", async () => {
    const cookie = await h.newUser()
    const res = await h.postJson("/v1/keys", { name: "reader", scopes: ["read"] }, { cookie })
    expect(((await res.json()) as KeyBody).scopes).toEqual(["read"])
  })

  it("validates the body", async () => {
    const cookie = await h.newUser()
    expect((await h.postJson("/v1/keys", { name: "" }, { cookie })).status).toBe(400)
    expect((await h.postJson("/v1/keys", { name: "x", scopes: ["admin"] }, { cookie })).status).toBe(400)
    expect((await h.postJson("/v1/keys", { name: "x", scopes: [] }, { cookie })).status).toBe(400)
    expect((await h.postJson("/v1/keys", {}, { cookie })).status).toBe(400)
  })

  it("requires a session: no cookie, or an API key instead, is 401", async () => {
    expect((await h.postJson("/v1/keys", { name: "x" })).status).toBe(401)
    const key = await h.createKey(await h.newUser())
    expect((await h.postJson("/v1/keys", { name: "x" }, { headers: { Authorization: `Bearer ${key}` } })).status).toBe(401)
    expect((await h.fetch("/v1/keys")).status).toBe(401)
  })

  it("refuses another user's workspace", async () => {
    const maya = await h.newUser()
    const other = await h.newUser()
    const otherWs = await h.firstWorkspaceId(other)
    expect((await h.postJson("/v1/keys", { name: "x", workspaceId: otherWs }, { cookie: maya })).status).toBe(404)
    expect((await h.fetch(`/v1/keys?workspaceId=${otherWs}`, { cookie: maya })).status).toBe(404)
  })
})

describe("API key auth", () => {
  it("authenticates /v1/messages and records last use", async () => {
    const cookie = await h.newUser()
    const key = await h.createKey(cookie)
    expect((await h.api(key, "/v1/messages")).status).toBe(200)
    const list = (await (await h.fetch("/v1/keys", { cookie })).json()) as { keys: Array<KeyBody> }
    expect(list.keys[0]?.lastUsedAt).not.toBeNull()
  })

  it("rejects unknown, malformed and non-bearer credentials", async () => {
    expect((await h.api("sl_live_nope", "/v1/messages")).status).toBe(401)
    expect((await h.api("sdt_dev_dev_local", "/v1/messages")).status).toBe(401)
    expect((await h.fetch("/v1/messages", { headers: { Authorization: "Basic abc" } })).status).toBe(401)
    expect((await h.fetch("/v1/messages")).status).toBe(401)
  })
})

describe("DELETE /v1/keys/{id}", () => {
  it("revokes a key; it stops working and leaves the list", async () => {
    const cookie = await h.newUser()
    const res = await h.postJson("/v1/keys", { name: "temp" }, { cookie })
    const { id, key } = (await res.json()) as KeyBody
    expect((await h.api(key ?? "", "/v1/messages")).status).toBe(200)
    expect((await h.fetch(`/v1/keys/${id}`, { method: "DELETE", cookie })).status).toBe(204)
    expect((await h.api(key ?? "", "/v1/messages")).status).toBe(401)
    const list = (await (await h.fetch("/v1/keys", { cookie })).json()) as { keys: Array<KeyBody> }
    expect(list.keys).toEqual([])
    expect((await h.fetch(`/v1/keys/${id}`, { method: "DELETE", cookie })).status).toBe(404)
  })

  it("can't revoke another workspace's key", async () => {
    const maya = await h.newUser()
    const other = await h.newUser()
    const res = await h.postJson("/v1/keys", { name: "theirs" }, { cookie: other })
    const { id, key } = (await res.json()) as KeyBody
    expect((await h.fetch(`/v1/keys/${id}`, { method: "DELETE", cookie: maya })).status).toBe(404)
    expect((await h.api(key ?? "", "/v1/messages")).status).toBe(200)
  })

  it("answers 405 for a wrong method", async () => {
    const cookie = await h.newUser()
    expect((await h.fetch("/v1/keys", { method: "DELETE", cookie })).status).toBe(405)
  })
})
