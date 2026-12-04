/**
 * MCP protocol tests against the real Worker (workerd, local D1 + DOs): Streamable HTTP
 * transport, initialize / tools/list / tools/call, policy outcomes, and an approval decided
 * while `send_sms` waits. A fake phone on a real WebSocket receives the agent's texts.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { callTool, createAgent, mcpPost, policy, rpc } from "../agents/testing.js"
import { MAC_CLAIM_DEVICE } from "../auth/testing/harness.js"
import { type ApiHarness, FakePhone, startApiHarness } from "../http/testing.js"

let h: ApiHarness

beforeAll(async () => {
  h = await startApiHarness()
}, 120_000)
afterAll(() => h?.server.close())

let numberCounter = 0
const freshNumber = () => `+2519${String(20_000_000 + ++numberCounter * 7919).slice(-8)}`

const setup = async (p = policy("never")) => {
  const cookie = await h.newUser()
  const device = await h.pairDevice(cookie)
  const agent = await createAgent(h, cookie, p)
  return { cookie, device, agent }
}

describe("transport", () => {
  it("initialize negotiates the protocol version and advertises tools", async () => {
    const { agent } = await setup()
    const res = await rpc(h, agent.key, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" }
    })
    expect(res.result).toMatchObject({
      protocolVersion: "2025-11-25",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "simline" }
    })
    expect(String(res.result?.["instructions"])).toMatch(/Support concierge/)

    const older = await rpc(h, agent.key, "initialize", { protocolVersion: "2025-03-26", capabilities: {} })
    expect(older.result?.["protocolVersion"]).toBe("2025-03-26")
    const unknown = await rpc(h, agent.key, "initialize", { protocolVersion: "2099-01-01", capabilities: {} })
    expect(unknown.result?.["protocolVersion"]).toBe("2025-11-25")
  })

  it("accepts notifications with 202 and answers ping", async () => {
    const { agent } = await setup()
    const res = await mcpPost(h, agent.key, { jsonrpc: "2.0", method: "notifications/initialized" })
    expect(res.status).toBe(202)
    expect(await res.text()).toBe("")
    expect((await rpc(h, agent.key, "ping")).result).toEqual({})
  })

  it("requires a valid agent key", async () => {
    const { agent } = await setup()
    const missing = await mcpPost(h, null, { jsonrpc: "2.0", id: 1, method: "ping" })
    expect(missing.status).toBe(401)
    expect(missing.headers.get("WWW-Authenticate")).toMatch(/^Bearer /)
    const wrong = await mcpPost(h, "sl_agent_nope", { jsonrpc: "2.0", id: 1, method: "ping" })
    expect(wrong.status).toBe(401)
    // A REST API key is not an agent key.
    const restKey = await h.createKey(await h.newUser())
    expect((await mcpPost(h, restKey, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401)
    expect((await mcpPost(h, agent.key, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(200)
  })

  it("reports JSON-RPC errors", async () => {
    const { agent } = await setup()
    const parse = await mcpPost(h, agent.key, "{not json")
    expect(parse.status).toBe(400)
    expect(((await parse.json()) as { error: { code: number } }).error.code).toBe(-32700)
    const batch = await mcpPost(h, agent.key, [{ jsonrpc: "2.0", id: 1, method: "ping" }])
    expect(((await batch.json()) as { error: { code: number } }).error.code).toBe(-32600)
    expect((await rpc(h, agent.key, "resources/list")).error?.code).toBe(-32601)
    expect((await rpc(h, agent.key, "tools/call", { name: "nope", arguments: {} })).error?.code).toBe(-32602)
    const badVersion = await mcpPost(h, agent.key, { jsonrpc: "2.0", id: 1, method: "ping" }, { "MCP-Protocol-Version": "1999-01-01" })
    expect(badVersion.status).toBe(400)
  })

  it("has no SSE stream: GET is 405", async () => {
    const { agent } = await setup()
    const res = await h.fetch("/mcp", { headers: { Authorization: `Bearer ${agent.key}`, Accept: "text/event-stream" } })
    expect(res.status).toBe(405)
  })
})

describe("tools", () => {
  it("tools/list describes the five tools with JSON Schemas", async () => {
    const { agent } = await setup()
    const res = await rpc(h, agent.key, "tools/list")
    const tools = res.result?.["tools"] as Array<{ name: string; description: string; inputSchema: { type: string; required?: Array<string> } }>
    expect(tools.map((t) => t.name)).toEqual(["send_sms", "list_conversations", "get_conversation", "list_devices", "get_message_status"])
    for (const tool of tools) {
      expect(tool.inputSchema.type).toBe("object")
      expect(tool.description.length).toBeGreaterThan(80)
    }
    expect(tools[0]?.inputSchema.required).toEqual(["to", "body"])
    expect(tools[0]?.description).toMatch(/pending_approval/)
    expect(tools[0]?.description).toMatch(/E\.164/)
  })

  it("send_sms inside the policy goes to the phone, attributed to the agent", async () => {
    const { device, agent } = await setup(policy("never"))
    const phone = await FakePhone.connect(h.baseUrl, device.deviceToken)
    phone.hello()
    const to = freshNumber()
    const result = await callTool(h, agent.key, "send_sms", { to, body: "Your table is ready" })
    expect(result.isError).toBeUndefined()
    const sent = result.structuredContent as { status: string; messageId: string; message: { sentByThisAgent: boolean } }
    expect(sent.status).toBe("sent")
    expect(sent.message.sentByThisAgent).toBe(true)
    await phone.waitFor((f) => f["type"] === "send" && f["id"] === sent.messageId && f["to"] === to)
    phone.send({ type: "ack", id: sent.messageId })

    const status = await h.until(async () => {
      const r = await callTool(h, agent.key, "get_message_status", { id: sent.messageId })
      const s = r.structuredContent as { message: { status: string }; events: Array<{ state: string }> }
      return s.message.status === "accepted" ? s : undefined
    })
    expect(status.events.map((e) => e.state)).toContain("queued")

    // The stored message carries agent_id.
    const conv = await callTool(h, agent.key, "get_conversation", { contact: to })
    expect((conv.structuredContent as { messages: Array<{ id: string }> }).messages[0]?.id).toBe(sent.messageId)
    phone.close()
  })

  it("validates arguments as a tool error the model can fix", async () => {
    const { agent } = await setup()
    const result = await callTool(h, agent.key, "send_sms", { to: "0911234567", body: "hi" })
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toMatch(/Invalid arguments for send_sms/)
  })

  it("policy denials explain the rule and send nothing", async () => {
    const allowed = freshNumber()
    const { agent } = await setup(policy("never", { contacts: "list", allowedContacts: [allowed] }))
    const denied = await callTool(h, agent.key, "send_sms", { to: freshNumber(), body: "hi" })
    expect(denied.isError).toBe(true)
    expect(denied.content[0]?.text).toMatch(/not on this agent's contact list/)
    expect(((await callTool(h, agent.key, "send_sms", { to: allowed, body: "hi" })).structuredContent as { status: string }).status).toBe("sent")
  })

  it("max texts per hour", async () => {
    const { agent } = await setup(policy("never", { maxPerHour: 2 }))
    for (let i = 0; i < 2; i++) {
      expect((await callTool(h, agent.key, "send_sms", { to: freshNumber(), body: `n${i}` })).isError).toBeUndefined()
    }
    const third = await callTool(h, agent.key, "send_sms", { to: freshNumber(), body: "n3" })
    expect(third.isError).toBe(true)
    expect(third.content[0]?.text).toMatch(/already sent 2 texts in the last hour \(limit 2\)/)
  })

  it("only people who texted first", async () => {
    const { device, agent } = await setup(policy("never", { contacts: "texted_first" }))
    const contact = freshNumber()
    expect((await callTool(h, agent.key, "send_sms", { to: contact, body: "hi" })).isError).toBe(true)
    await h.events.send({
      type: "message.inbound",
      deviceId: device.deviceId,
      localId: `in_${Date.now()}`,
      from: contact,
      body: "Is my order ready?",
      simSlot: 0,
      receivedAt: new Date().toISOString()
    })
    await h.until(async () => {
      const r = await callTool(h, agent.key, "list_conversations")
      const list = (r.structuredContent as { conversations: Array<{ contact: string }> }).conversations
      return list.some((c) => c.contact === contact) ? true : undefined
    })
    const reply = await callTool(h, agent.key, "send_sms", { to: contact, body: "Yes, it is" })
    expect((reply.structuredContent as { status: string }).status).toBe("sent")
  })

  it("allowed devices: a SIM outside the list is refused", async () => {
    const { cookie, device } = await setup()
    const other = await h.pairDevice(cookie)
    const agent = await createAgent(h, cookie, policy("never", { senders: [{ deviceId: device.deviceId, simSlot: null }] }))
    const refused = await callTool(h, agent.key, "send_sms", { to: freshNumber(), body: "x", from: other.deviceId })
    expect(refused.isError).toBe(true)
    expect(refused.content[0]?.text).toMatch(/may only send from/)
    const auto = await callTool(h, agent.key, "send_sms", { to: freshNumber(), body: "x" })
    expect((auto.structuredContent as { message: { deviceId: string } }).message.deviceId).toBe(device.deviceId)
  })

  it("a paused agent can connect but every tool call is refused", async () => {
    const { cookie, agent } = await setup()
    const res = await h.fetch(`/v1/agents/${agent.id}`, { method: "PATCH", cookie, body: JSON.stringify({ enabled: false }) })
    expect(res.status).toBe(200)
    expect((await rpc(h, agent.key, "tools/list")).result).toBeDefined()
    const result = await callTool(h, agent.key, "list_devices")
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toMatch(/paused/)
  })

  it("list_devices shows phones, presence and SIMs", async () => {
    const { cookie, device, agent } = await setup()
    const phone = await FakePhone.connect(h.baseUrl, device.deviceToken)
    phone.hello([
      { slot: 0, carrier: "Carrier A", isDefault: true },
      { slot: 1, carrier: "Carrier B", isDefault: false }
    ])
    await phone.waitFor((f) => f["type"] === "config")
    const result = await callTool(h, agent.key, "list_devices")
    const devices = (result.structuredContent as { devices: Array<{ id: string; online: boolean; sims: Array<{ id: string; slot: number; carrier: string }> }> }).devices
    expect(devices).toHaveLength(1)
    expect(devices[0]).toMatchObject({ id: device.deviceId, online: true })
    expect(devices[0]?.sims.map((s) => s.carrier)).toEqual(["Carrier A", "Carrier B"])
    const simB = devices[0]?.sims[1]
    expect(simB?.id).toMatch(/^sim_/)

    // A SIM id works as `from`, and is checked against the agent's allowed SIMs.
    const sent = await callTool(h, agent.key, "send_sms", { to: freshNumber(), body: "from SIM B", from: simB?.id })
    expect((sent.structuredContent as { message: { simSlot: number } }).message.simSlot).toBe(1)
    const pinned = await createAgent(h, cookie, policy("never", { senders: [{ deviceId: device.deviceId, simSlot: 0 }] }))
    const refused = await callTool(h, pinned.key, "send_sms", { to: freshNumber(), body: "x", from: simB?.id })
    expect(refused.isError).toBe(true)
    expect(refused.content[0]?.text).toMatch(/may only send from/)
    phone.close()
  })
})

describe("approvals over MCP", () => {
  it("always: returns pending_approval with an approvalId, nothing is sent", async () => {
    const { agent } = await setup(policy("always"))
    const result = await callTool(h, agent.key, "send_sms", { to: freshNumber(), body: "Hi, this is Acme" })
    const pending = result.structuredContent as { status: string; approvalId: string; expiresAt: string; note: string }
    expect(pending.status).toBe("pending_approval")
    expect(pending.approvalId).toMatch(/^apr_/)
    expect(Date.parse(pending.expiresAt) - Date.now()).toBeGreaterThan(59 * 60 * 1000)
    expect(pending.note).toMatch(/approve/)
    const status = await callTool(h, agent.key, "get_message_status", { id: pending.approvalId })
    expect((status.structuredContent as { status: string }).status).toBe("pending_approval")
  })

  it("rules: outside the rules asks a person, with the reason", async () => {
    const { agent } = await setup(policy("rules", { contacts: "texted_first" }))
    const result = await callTool(h, agent.key, "send_sms", { to: freshNumber(), body: "Hello" })
    const pending = result.structuredContent as { status: string; reasons: Array<string> }
    expect(pending.status).toBe("pending_approval")
    expect(pending.reasons[0]).toMatch(/has never texted you/)
  })

  it("wait_seconds returns the person's decision in the same call (edited text is what goes out)", async () => {
    const { cookie, device, agent } = await setup(policy("always"))
    const phone = await FakePhone.connect(h.baseUrl, device.deviceToken)
    phone.hello()
    const to = freshNumber()
    const call = callTool(h, agent.key, "send_sms", { to, body: "Your part arrives Friday", wait_seconds: 15 })

    const approvalId = await h.until(async () => {
      const res = await h.fetch("/v1/approvals?status=pending", { cookie })
      const body = (await res.json()) as { approvals: Array<{ id: string }> }
      return body.approvals[0]?.id
    })
    const approve = await h.postJson(`/v1/approvals/${approvalId}/approve`, { body: "Your part arrives Friday. Reply YES to confirm." }, { cookie })
    expect(approve.status).toBe(200)

    const result = (await call).structuredContent as { status: string; editedByUser: boolean; body: string; messageId: string }
    expect(result).toMatchObject({ status: "sent", editedByUser: true, body: "Your part arrives Friday. Reply YES to confirm." })
    await phone.waitFor((f) => f["type"] === "send" && f["id"] === result.messageId && f["body"] === "Your part arrives Friday. Reply YES to confirm.")
    phone.close()
  }, 30_000)

  it("wait_seconds: a denial comes back as denied", async () => {
    const { cookie, agent } = await setup(policy("always"))
    const call = callTool(h, agent.key, "send_sms", { to: freshNumber(), body: "Buy now!!!", wait_seconds: 15 })
    const approvalId = await h.until(async () => {
      const body = (await (await h.fetch("/v1/approvals?status=pending", { cookie })).json()) as { approvals: Array<{ id: string }> }
      return body.approvals[0]?.id
    })
    expect((await h.postJson(`/v1/approvals/${approvalId}/deny`, {}, { cookie })).status).toBe(200)
    const result = (await call).structuredContent as { status: string; note: string }
    expect(result.status).toBe("denied")
    expect(result.note).toMatch(/declined/)
  }, 30_000)
})

describe("iPhone through Simline for Mac", () => {
  it("send_sms takes a channel; list_devices shows the Mac's kind and channels; iMessage on Android is an error", async () => {
    const cookie = await h.newUser()
    const android = await h.pairDevice(cookie)
    const mac = await h.pairDevice(cookie, MAC_CLAIM_DEVICE)
    const agent = await createAgent(h, cookie, policy("never"))
    const link = await FakePhone.connect(h.baseUrl, mac.deviceToken)
    link.helloMac()

    const tools = (await rpc(h, agent.key, "tools/list")).result?.["tools"] as Array<{
      name: string
      inputSchema: { properties: Record<string, { enum?: Array<string> }> }
    }>
    expect(tools[0]?.inputSchema.properties["channel"]?.enum).toEqual(["sms", "imessage", "sms_or_imessage"])

    const devices = (await callTool(h, agent.key, "list_devices")).structuredContent as {
      devices: Array<{ id: string; kind: string; channels: Array<string>; deliveryReports: boolean }>
    }
    expect(devices.devices.find((d) => d.id === mac.deviceId)).toMatchObject({
      kind: "iphone_via_mac",
      channels: ["sms", "imessage"],
      deliveryReports: false
    })
    expect(devices.devices.find((d) => d.id === android.deviceId)).toMatchObject({ kind: "android", channels: ["sms"] })

    const to = freshNumber()
    const sent = await callTool(h, agent.key, "send_sms", { to, body: "Running 5 min late", channel: "imessage" })
    expect(sent.isError).toBeUndefined()
    const payload = sent.structuredContent as { messageId: string; message: { channel: string; deviceId: string; finalStatus: boolean } }
    expect(payload.message).toMatchObject({ channel: "imessage", deviceId: mac.deviceId, finalStatus: false })
    await link.waitFor((f) => f["type"] === "send" && f["id"] === payload.messageId && f["channel"] === "imessage")

    const refused = await callTool(h, agent.key, "send_sms", { to, body: "hi", from: android.deviceId, channel: "imessage" })
    expect(refused.isError).toBe(true)
    expect(refused.content[0]?.text).toMatch(/can't send iMessage/)
    const bad = await callTool(h, agent.key, "send_sms", { to, body: "hi", channel: "carrier-pigeon" })
    expect(bad.isError).toBe(true)

    // A held text keeps its channel until a person approves it.
    const careful = await createAgent(h, cookie, policy("always"), "Careful agent")
    const held = (await callTool(h, careful.key, "send_sms", { to, body: "Approved iMessage", channel: "imessage" }))
      .structuredContent as { status: string; approvalId: string }
    expect(held.status).toBe("pending_approval")
    const approved = await h.postJson(`/v1/approvals/${held.approvalId}/approve`, {}, { cookie })
    expect(approved.status).toBe(200)
    const decided = (await approved.json()) as { approval: { channel: string }; message: { channel: string; deviceId: string } }
    expect(decided.approval.channel).toBe("imessage")
    expect(decided.message).toMatchObject({ channel: "imessage", deviceId: mac.deviceId })
    link.close()
  })
})
