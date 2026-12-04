/**
 * `/v1/agents` and `/v1/approvals` against the real Worker, and the approval flow end to end:
 * agent asks over MCP → pending in the inbox → a person approves → the fake phone gets the
 * text, stored with the agent's id.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { type ApiHarness, type ApiMessage, FakePhone, startApiHarness } from "../http/testing.js"
import { callTool, createAgent, mcpPost, policy } from "./testing.js"

let h: ApiHarness

beforeAll(async () => {
  h = await startApiHarness()
}, 120_000)
afterAll(() => h?.server.close())

let numberCounter = 0
const freshNumber = () => `+2519${String(30_000_000 + ++numberCounter * 7919).slice(-8)}`

interface AgentBody {
  id: string
  name: string
  keyPrefix: string
  enabled: boolean
  policy: { approval: string; rules: Record<string, unknown> }
  sentLast24h: number
  pendingApprovals: number
  key?: string
}

interface ApprovalBody {
  id: string
  agentId: string
  agentName: string
  contact: string
  body: string
  originalBody: string | null
  status: string
  messageId: string | null
  error: string | null
  decidedBy: string | null
  reasons: Array<string>
}

const getJson = async <T>(path: string, cookie: string): Promise<T> => {
  const res = await h.fetch(path, { cookie })
  if (res.status !== 200) throw new Error(`${path}: ${res.status} ${await res.text()}`)
  return (await res.json()) as T
}

const patch = (path: string, cookie: string, body: unknown) => h.fetch(path, { method: "PATCH", cookie, body: JSON.stringify(body) })

describe("/v1/agents", () => {
  it("creates an agent with a show-once sl_agent_ key and a safe default policy", async () => {
    const cookie = await h.newUser()
    const res = await h.postJson("/v1/agents", { name: "Support concierge" }, { cookie })
    expect(res.status).toBe(201)
    expect(res.headers.get("Cache-Control")).toBe("no-store")
    const agent = (await res.json()) as AgentBody
    expect(agent.key).toMatch(/^sl_agent_[A-Za-z0-9_-]{40,}$/)
    expect(agent.key?.startsWith(agent.keyPrefix)).toBe(true)
    expect(agent.policy.approval).toBe("always")
    expect(agent.enabled).toBe(true)

    const list = await getJson<{ agents: Array<AgentBody> }>("/v1/agents", cookie)
    expect(list.agents).toHaveLength(1)
    expect(list.agents[0]).not.toHaveProperty("key")
    expect(JSON.stringify(list)).not.toContain(agent.key)
  })

  it("validates names and policies", async () => {
    const cookie = await h.newUser()
    expect((await h.postJson("/v1/agents", { name: "" }, { cookie })).status).toBe(400)
    const bad = policy("rules", { quietHours: { start: "22:00", end: "07:00", timezone: "Nowhere/Land" } })
    expect((await h.postJson("/v1/agents", { name: "x", policy: bad }, { cookie })).status).toBe(400)
    const agent = await createAgent(h, cookie)
    expect((await patch(`/v1/agents/${agent.id}`, cookie, { policy: { approval: "sometimes" } })).status).toBe(400)
  })

  it("updates policy, pauses, rotates the key and deletes", async () => {
    const cookie = await h.newUser()
    const agent = await createAgent(h, cookie)
    const next = policy("rules", {
      contacts: "list",
      allowedContacts: ["+14155550123"],
      maxPerHour: 5,
      quietHours: { start: "21:00", end: "08:00", timezone: "Africa/Addis_Ababa" }
    })
    const updated = (await (await patch(`/v1/agents/${agent.id}`, cookie, { name: "Front desk", policy: next, enabled: false })).json()) as AgentBody
    expect(updated).toMatchObject({ name: "Front desk", enabled: false, policy: next })

    const rotated = (await (await h.postJson(`/v1/agents/${agent.id}/key`, {}, { cookie })).json()) as AgentBody
    expect(rotated.key).not.toBe(agent.key)
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" }
    expect((await mcpPost(h, agent.key, ping)).status).toBe(401)
    expect((await mcpPost(h, rotated.key ?? "", ping)).status).toBe(200)

    expect((await h.fetch(`/v1/agents/${agent.id}`, { method: "DELETE", cookie })).status).toBe(204)
    expect((await mcpPost(h, rotated.key ?? "", ping)).status).toBe(401)
    expect((await h.fetch(`/v1/agents/${agent.id}`, { cookie })).status).toBe(404)
  })

  it("other workspaces' agents are 404 and session is required", async () => {
    const owner = await h.newUser()
    const stranger = await h.newUser()
    const agent = await createAgent(h, owner)
    expect((await h.fetch(`/v1/agents/${agent.id}`, { cookie: stranger })).status).toBe(404)
    expect((await patch(`/v1/agents/${agent.id}`, stranger, { enabled: false })).status).toBe(404)
    expect((await h.fetch(`/v1/agents/${agent.id}`, { method: "DELETE", cookie: stranger })).status).toBe(404)
    expect((await h.fetch("/v1/agents")).status).toBe(401)
    // An agent key is not a dashboard session.
    expect((await h.fetch("/v1/agents", { headers: { Authorization: `Bearer ${agent.key}` } })).status).toBe(401)
  })

  it("answers CORS preflights for the dashboard, PATCH included", async () => {
    const res = await h.fetch("/v1/agents/agt_x", {
      method: "OPTIONS",
      headers: { Origin: "https://app.simline.test", "Access-Control-Request-Method": "PATCH" }
    })
    expect(res.status).toBe(204)
    expect(res.headers.get("Access-Control-Allow-Methods")).toContain("PATCH")
  })
})

describe("approval flow", () => {
  const ask = async (key: string, to: string, body: string) => {
    const r = await callTool(h, key, "send_sms", { to, body })
    return (r.structuredContent as { approvalId: string }).approvalId
  }

  it("agent asks → inbox → approve → the phone sends it, attributed to the agent", async () => {
    const cookie = await h.newUser()
    const device = await h.pairDevice(cookie)
    const agent = await createAgent(h, cookie, policy("always"))
    const phone = await FakePhone.connect(h.baseUrl, device.deviceToken)
    phone.hello()
    const to = freshNumber()
    const approvalId = await ask(agent.key, to, "Hi, this is Acme. Your replacement part arrives Friday.")

    const inbox = await getJson<{ approvals: Array<ApprovalBody>; pendingCount: number }>("/v1/approvals?status=pending", cookie)
    expect(inbox.pendingCount).toBe(1)
    expect(inbox.approvals[0]).toMatchObject({ id: approvalId, agentName: "Support concierge", contact: to, status: "pending" })
    const agents = await getJson<{ agents: Array<AgentBody> }>("/v1/agents", cookie)
    expect(agents.agents[0]?.pendingApprovals).toBe(1)

    // Nothing reaches the phone while it waits.
    await new Promise((r) => setTimeout(r, 300))
    expect(phone.frames.some((f) => f["type"] === "send")).toBe(false)

    const res = await h.postJson(`/v1/approvals/${approvalId}/approve`, {}, { cookie })
    expect(res.status).toBe(200)
    const { approval, message } = (await res.json()) as { approval: ApprovalBody; message: ApiMessage & { agentId: string | null } }
    expect(approval).toMatchObject({ status: "approved", messageId: message.id, originalBody: null })
    expect(approval.decidedBy).not.toBeNull()
    expect(message).toMatchObject({ contact: to, agentId: agent.id, apiKeyId: null, userId: null })
    await phone.waitFor((f) => f["type"] === "send" && f["id"] === message.id)

    // Approving twice is refused; the text goes out once.
    const again = await h.postJson(`/v1/approvals/${approvalId}/approve`, {}, { cookie })
    expect(again.status).toBe(409)
    expect(((await again.json()) as { error: string }).error).toBe("approval_closed")
    expect((await getJson<{ pendingCount: number }>("/v1/approvals", cookie)).pendingCount).toBe(0)

    const status = await callTool(h, agent.key, "get_message_status", { id: approvalId })
    expect((status.structuredContent as { status: string; messageId: string }).status).toBe("sent")
    phone.close()
  })

  it("edit before approving: the edited text is sent and the original kept", async () => {
    const cookie = await h.newUser()
    await h.pairDevice(cookie)
    const agent = await createAgent(h, cookie, policy("always"))
    const approvalId = await ask(agent.key, freshNumber(), "draft text")
    const res = await h.postJson(`/v1/approvals/${approvalId}/approve`, { body: "final text" }, { cookie })
    const { approval, message } = (await res.json()) as { approval: ApprovalBody; message: ApiMessage }
    expect(approval).toMatchObject({ body: "final text", originalBody: "draft text" })
    expect(message.body).toBe("final text")
    expect((await h.postJson(`/v1/approvals/${approvalId}/approve`, { body: "" }, { cookie })).status).toBe(400)
  })

  it("deny: nothing is sent", async () => {
    const cookie = await h.newUser()
    await h.pairDevice(cookie)
    const agent = await createAgent(h, cookie, policy("always"))
    const approvalId = await ask(agent.key, freshNumber(), "nope")
    const res = await h.postJson(`/v1/approvals/${approvalId}/deny`, {}, { cookie })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { approval: ApprovalBody }).approval.status).toBe("denied")
    expect((await h.postJson(`/v1/approvals/${approvalId}/approve`, {}, { cookie })).status).toBe(409)
    const messages = (await (await h.fetch("/v1/messages", { cookie })).json()) as { messages: Array<unknown> }
    expect(messages.messages).toHaveLength(0)
  })

  it("expires after an hour", async () => {
    const cookie = await h.newUser()
    const agent = await createAgent(h, cookie, policy("always"))
    const approvalId = await ask(agent.key, freshNumber(), "late")
    // Move the clock: pretend it was created over an hour ago.
    await h.env.DB.prepare("UPDATE agent_approvals SET expires_at = ? WHERE id = ?").bind(Date.now() - 1000, approvalId).run()
    const approval = await getJson<ApprovalBody>(`/v1/approvals/${approvalId}`, cookie)
    expect(approval.status).toBe("expired")
    const res = await h.postJson(`/v1/approvals/${approvalId}/approve`, {}, { cookie })
    expect(res.status).toBe(409)
    expect(((await res.json()) as { status: string }).status).toBe("expired")
  })

  it("a send that fails after approval marks the approval failed with the reason", async () => {
    const cookie = await h.newUser() // no phone paired
    const agent = await createAgent(h, cookie, policy("always"))
    const approvalId = await ask(agent.key, freshNumber(), "hello")
    const res = await h.postJson(`/v1/approvals/${approvalId}/approve`, {}, { cookie })
    expect(res.status).toBe(200)
    const { approval } = (await res.json()) as { approval: ApprovalBody }
    expect(approval.status).toBe("failed")
    expect(approval.error).toMatch(/No phone is paired/)
  })

  it("approvals are scoped to the workspace", async () => {
    const cookie = await h.newUser()
    const agent = await createAgent(h, cookie, policy("always"))
    const approvalId = await ask(agent.key, freshNumber(), "hi")
    const stranger = await h.newUser()
    expect((await h.fetch(`/v1/approvals/${approvalId}`, { cookie: stranger })).status).toBe(404)
    expect((await h.postJson(`/v1/approvals/${approvalId}/approve`, {}, { cookie: stranger })).status).toBe(404)
  })
})
