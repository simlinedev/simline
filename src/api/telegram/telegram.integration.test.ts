/**
 * Telegram against the real Worker (local D1, Durable Objects and Queues in
 * workerd) and a fake Telegram Bot API server (`testing.ts`): connecting a bot, linking chats
 * with one-time codes, new texts posted to Telegram, replies sent as SMS from the SIM that
 * received the text with status edits, approvals decided with buttons, and the webhook's
 * secret check, dedupe and rate-limit handling.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { callTool, createAgent, policy } from "../agents/testing.js"
import { type ApiHarness, FakePhone, startApiHarness } from "../http/testing.js"
import { callbackUpdate, FakeTelegram, groupChat, privateChat, textUpdate } from "./testing.js"

vi.setConfig({ testTimeout: 40_000 })
const SECRETS_KEY = "test-secrets-key-0123456789abcdef"
const tg = new FakeTelegram()
let h: ApiHarness

beforeAll(async () => {
  await tg.start()
  h = await startApiHarness({ SECRETS_KEY, TELEGRAM_API_BASE: tg.baseUrl })
}, 120_000)
afterAll(async () => {
  await h?.server.close()
  await tg.stop()
})

let counter = 0
const freshNumber = () => `+1555${String(1_000_000 + ++counter * 7_919).slice(-7)}`
let botCounter = 0
const newBot = () => {
  const n = ++botCounter
  const token = `${100_000_000 + n}:AAE${"x".repeat(30)}${n}`
  const bot = { id: 100_000_000 + n, username: `okafor_bakery_${n}_bot`, firstName: "Okafor Bakery" }
  tg.addBot(token, bot)
  return { token, bot }
}
let chatCounter = 0
const freshChatId = () => 880_000 + ++chatCounter
let localCounter = 0
const inbound = (deviceId: string, from: string, body: string, simSlot = 0) => ({
  type: "message.inbound" as const,
  deviceId,
  localId: `in_${Date.now()}x${++localCounter}`,
  from,
  body,
  simSlot,
  receivedAt: new Date(Date.now() + localCounter).toISOString()
})

interface TelegramView {
  connection: null | { id: string; bot: { username: string }; settings: { includeText: boolean } }
  chats: Array<{ id: string; title: string; kind: string; active: boolean; inactiveReason: string | null }>
  canManage: boolean
  available: boolean
}

const getView = async (cookie: string) => (await (await h.fetch("/v1/telegram", { cookie })).json()) as TelegramView

const connect = async (cookie: string, token: string) => {
  const res = await h.postJson("/v1/telegram/connection", { token, timeZone: "America/New_York" }, { cookie })
  if (res.status !== 200) throw new Error(`connect: ${res.status} ${await res.text()}`)
  return (await res.json()) as TelegramView
}

/** Delivers an update to the bot's webhook the way Telegram does. */
const deliver = (token: string, update: unknown, secret?: string) => {
  const hook = tg.webhooks.get(token)
  if (!hook) throw new Error("no webhook set")
  return h.fetch(new URL(hook.url).pathname, {
    method: "POST",
    body: JSON.stringify(update),
    headers: { "X-Telegram-Bot-Api-Secret-Token": secret ?? hook.secret }
  })
}

const linkCode = async (cookie: string) => {
  const res = await h.postJson("/v1/telegram/link-codes", {}, { cookie })
  if (res.status !== 201) throw new Error(`link code: ${res.status} ${await res.text()}`)
  return (await res.json()) as { code: string; url: string; groupCommand: string; expiresAt: string }
}

const waitForMessage = (chatId: number, match: (text: string) => boolean) =>
  h.until(async () => tg.messagesIn(chatId).find((m) => match(m.text)))

/** A workspace with a phone (two SIMs, slot 1 labelled "Support line"), a bot and two linked chats. */
const setup = async () => {
  const cookie = await h.newUser()
  const device = await h.pairDevice(cookie)
  const workspaceId = await h.firstWorkspaceId(cookie)
  const key = await h.createKey(cookie)
  const phone = await FakePhone.connect(h.baseUrl, device.deviceToken)
  phone.hello([
    { slot: 0, carrier: "Carrier A", isDefault: true },
    { slot: 1, carrier: "Carrier B", isDefault: false }
  ])
  await phone.waitFor((f) => f["type"] === "config")
  const sims = (await (await h.fetch(`/v1/devices/${device.deviceId}/sims`, { cookie })).json()) as { sims: Array<{ id: string; slot: number }> }
  const sim1 = sims.sims.find((s) => s.slot === 1)
  if (!sim1) throw new Error("no slot 1")
  await h.fetch(`/v1/devices/${device.deviceId}/sims/${sim1.id}`, { method: "PATCH", cookie, body: JSON.stringify({ label: "Support line" }) })

  const { token, bot } = newBot()
  await connect(cookie, token)
  const person = freshChatId()
  const group = -freshChatId()
  const a = await linkCode(cookie)
  await deliver(token, textUpdate(privateChat(person), `/start ${a.code}`))
  await waitForMessage(person, (t) => t.includes("Linked to"))
  const b = await linkCode(cookie)
  await deliver(token, textUpdate(groupChat(group, "Okafor Bakery team"), `/link@${bot.username} ${b.code}`))
  await waitForMessage(group, (t) => t.includes("Linked to"))
  return { cookie, device, workspaceId, key, phone, token, bot, person, group }
}

describe("connect", () => {
  it("checks the token with getMe, sets a secret webhook, stores the token encrypted and never returns it", async () => {
    const cookie = await h.newUser()
    expect((await getView(cookie)).connection).toBeNull()
    expect((await h.postJson("/v1/telegram/connection", { token: "nope" }, { cookie })).status).toBe(400)
    const unknown = await h.postJson("/v1/telegram/connection", { token: `999999999:AAE${"y".repeat(32)}` }, { cookie })
    expect(unknown.status).toBe(400)
    expect(((await unknown.json()) as { message: string }).message).toMatch(/didn't accept that token/)

    const { token, bot } = newBot()
    const res = await h.postJson("/v1/telegram/connection", { token }, { cookie })
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).not.toContain(token)
    expect(text).not.toContain(token.split(":")[1])
    const view = JSON.parse(text) as TelegramView
    expect(view.connection?.bot.username).toBe(bot.username)
    expect(view.canManage).toBe(true)

    const hook = tg.webhooks.get(token)
    expect(hook?.url).toMatch(new RegExp(`/telegram/webhook/${view.connection?.id}$`))
    expect(hook?.secret.length).toBeGreaterThanOrEqual(32)
    expect(tg.callsOf("setWebhook").at(-1)?.params).toMatchObject({ allowed_updates: ["message", "callback_query", "my_chat_member"] })

    // The same bot can't serve two workspaces.
    const other = await h.newUser()
    const taken = await h.postJson("/v1/telegram/connection", { token }, { cookie: other })
    expect(taken.status).toBe(400)
    expect(await taken.text()).toMatch(/already connected/)
  })

  it("refuses updates without the right secret token, and takes each update_id once", async () => {
    const cookie = await h.newUser()
    const { token } = newBot()
    await connect(cookie, token)
    const chat = freshChatId()
    expect((await deliver(token, textUpdate(privateChat(chat), "/start"), "wrong-secret")).status).toBe(401)
    const hook = tg.webhooks.get(token)
    if (!hook) throw new Error("no hook")
    expect((await h.fetch(new URL(hook.url).pathname, { method: "POST", body: JSON.stringify(textUpdate(privateChat(chat), "/start")) })).status).toBe(401)
    expect(tg.messagesIn(chat)).toHaveLength(0)

    const update = textUpdate(privateChat(chat), "/start")
    expect((await deliver(token, update)).status).toBe(200)
    expect((await deliver(token, update)).status).toBe(200)
    await waitForMessage(chat, (t) => t.includes("Ask the workspace owner"))
    await new Promise((r) => setTimeout(r, 500))
    expect(tg.messagesIn(chat)).toHaveLength(1)
  })

  it("links with a one-time code; a used or wrong code doesn't link", async () => {
    const cookie = await h.newUser()
    const { token, bot } = newBot()
    await connect(cookie, token)
    const code = await linkCode(cookie)
    expect(code.url).toBe(`https://t.me/${bot.username}?start=${code.code}`)
    expect(code.code).toMatch(/^[A-Za-z0-9_-]{16,64}$/)

    const first = freshChatId()
    await deliver(token, textUpdate(privateChat(first), `/start ${code.code}`))
    await waitForMessage(first, (t) => t.includes("Linked to"))
    const second = freshChatId()
    await deliver(token, textUpdate(privateChat(second, "Sam", "Lee"), `/start ${code.code}`))
    await waitForMessage(second, (t) => t.includes("expired or was already used"))

    const view = await getView(cookie)
    expect(view.chats).toEqual([expect.objectContaining({ title: "Maya Okafor", kind: "private", active: true })])

    // Remove the chat: it is told, and stops being able to act.
    const removed = await h.fetch(`/v1/telegram/chats/${view.chats[0]?.id}`, { method: "DELETE", cookie })
    expect(removed.status).toBe(204)
    await waitForMessage(first, (t) => t.includes("disconnected from Simline"))
    expect((await getView(cookie)).chats).toHaveLength(0)
  })

  it("disconnects: deleteWebhook, and the webhook URL stops working", async () => {
    const cookie = await h.newUser()
    const { token } = newBot()
    const view = await connect(cookie, token)
    const path = new URL(tg.webhooks.get(token)?.url ?? "").pathname
    expect((await h.fetch("/v1/telegram/connection", { method: "DELETE", cookie })).status).toBe(204)
    expect(tg.callsOf("deleteWebhook").some((c) => c.token === token)).toBe(true)
    expect((await getView(cookie)).connection).toBeNull()
    expect((await h.fetch(path, { method: "POST", body: "{}" })).status).toBe(404)
    expect(view.connection).not.toBeNull()
  })
})

describe("texts", () => {
  it("posts a new text to every linked chat, and a reply goes out from the SIM that received it with status edits", async () => {
    const s = await setup()
    const contact = freshNumber()
    await h.events.send(inbound(s.device.deviceId, contact, "Do you have <gluten-free> loaves & rolls?", 1))
    const forwarded = await waitForMessage(s.person, (t) => t.includes("gluten-free"))
    expect(forwarded.text).toContain("→ Support line")
    expect(forwarded.text).toContain("&lt;gluten-free&gt; loaves &amp; rolls?")
    expect(forwarded.text).toContain(`+1 555 ${contact.slice(5, 8)} ${contact.slice(8)}`)
    await waitForMessage(s.group, (t) => t.includes("gluten-free"))

    // Reply in Telegram → SMS from slot 1.
    await deliver(s.token, textUpdate(privateChat(s.person), "Yes, Tuesdays and Saturdays", { replyTo: forwarded.messageId }))
    const frame = await s.phone.waitFor((f) => f["type"] === "send" && f["to"] === contact)
    expect(frame).toMatchObject({ simSlot: 1, body: "Yes, Tuesdays and Saturdays" })
    const status = await waitForMessage(s.person, (t) => t.includes("Sending"))
    await h.until(async () => (status.text.includes("from Support line") ? true : undefined))

    const id = String(frame["id"])
    s.phone.send({ type: "ack", id })
    s.phone.send({ type: "status", id, attempt: 1, state: "sent", parts: 1, at: new Date().toISOString() })
    await h.until(async () => (status.text.includes("Sent ✓") ? true : undefined))
    s.phone.send({ type: "status", id, attempt: 1, state: "delivered", parts: 1, at: new Date(Date.now() + 1000).toISOString() })
    await h.until(async () => (status.text.includes("Delivered") ? true : undefined))
    expect(status.history.map((t) => t.split("\n")[0])).toEqual(["<b>Sending…</b>", "<b>Sending…</b>", "<b>Sent ✓</b>", "<b>Delivered ✓✓</b>"])

    // The message is attributed to the person who connected the bot, from the right SIM.
    const message = await h.getMessage(s.key, id)
    expect(message).toMatchObject({ direction: "outbound", simSlot: 1, deviceId: s.device.deviceId })
    expect(message.userId).not.toBeNull()

    // Replying to the status message continues the same conversation; a failure is shown.
    await deliver(s.token, textUpdate(privateChat(s.person), "See you then", { replyTo: status.messageId }))
    const second = await s.phone.waitFor((f) => f["type"] === "send" && f["body"] === "See you then")
    expect(second).toMatchObject({ to: contact, simSlot: 1 })
    s.phone.send({ type: "status", id: second["id"], attempt: 1, state: "failed", parts: 1, errorCode: "RESULT_ERROR_NO_SERVICE", at: new Date().toISOString() })
    await waitForMessage(s.person, (t) => t.includes("Failed</b> · No signal"))
    s.phone.close()
  })

  it("hides message text when include text is off, and says when someone opted out", async () => {
    const s = await setup()
    const patch = await h.fetch("/v1/telegram/settings", { method: "PATCH", cookie: s.cookie, body: JSON.stringify({ includeText: false }) })
    expect(((await patch.json()) as TelegramView).connection?.settings.includeText).toBe(false)
    const contact = freshNumber()
    await h.events.send(inbound(s.device.deviceId, contact, "My card number is 4242", 0))
    const hidden = await waitForMessage(s.person, (t) => t.includes("hidden"))
    expect(hidden.text).not.toContain("4242")

    await h.fetch("/v1/telegram/settings", { method: "PATCH", cookie: s.cookie, body: JSON.stringify({ includeText: true }) })
    await h.events.send(inbound(s.device.deviceId, contact, "STOP", 0))
    const stop = await waitForMessage(s.person, (t) => t.includes("texted STOP"))
    expect(stop.text).not.toContain("Reply to this message")
    // A reply to an opted-out contact is refused by the normal send path.
    await deliver(s.token, textUpdate(privateChat(s.person), "Sorry to see you go", { replyTo: stop.messageId }))
    await waitForMessage(s.person, (t) => t.includes("Not sent") && t.includes("opted out"))
    expect(s.phone.frames.some((f) => f["type"] === "send")).toBe(false)
    s.phone.close()
  })

  it("/send texts a new number, /status lists phones; chats that aren't linked are ignored", async () => {
    const s = await setup()
    const contact = freshNumber()
    await deliver(s.token, textUpdate(groupChat(s.group, "Okafor Bakery team"), `/send@${s.bot.username} ${contact} Your cake is ready`))
    const frame = await s.phone.waitFor((f) => f["type"] === "send" && f["to"] === contact)
    expect(frame["body"]).toBe("Your cake is ready")
    await waitForMessage(s.group, (t) => t.includes("Sending"))

    await deliver(s.token, textUpdate(privateChat(s.person), "/send 5551234 hi"))
    await waitForMessage(s.person, (t) => t.includes("isn't a phone number"))

    await deliver(s.token, textUpdate(privateChat(s.person), "/status"))
    const status = await waitForMessage(s.person, (t) => t.includes("online"))
    expect(status.text).toContain("Support line")

    // A stranger: replies, /send and /status do nothing at all.
    const stranger = freshChatId()
    const forwarded = tg.messagesIn(s.person)[0]
    await deliver(s.token, textUpdate(privateChat(stranger, "Eve", "X"), "send me money", { replyTo: forwarded?.messageId ?? 1 }))
    await deliver(s.token, textUpdate(privateChat(stranger, "Eve", "X"), `/send ${freshNumber()} hello`))
    await deliver(s.token, textUpdate(privateChat(stranger, "Eve", "X"), "/status"))
    await new Promise((r) => setTimeout(r, 1500))
    expect(tg.messagesIn(stranger)).toHaveLength(0)
    expect(s.phone.frames.filter((f) => f["type"] === "send")).toHaveLength(1)
    s.phone.close()
  })

  it("waits out a 429 and posts anyway; a chat that blocked the bot is marked inactive", async () => {
    const s = await setup()
    tg.rateLimitNext("sendMessage", 1)
    const before = tg.callsOf("sendMessage").length
    await h.events.send(inbound(s.device.deviceId, freshNumber(), "Are you open late?", 0))
    await waitForMessage(s.person, (t) => t.includes("open late"))
    await waitForMessage(s.group, (t) => t.includes("open late"))
    const calls = tg.callsOf("sendMessage").slice(before)
    expect(calls).toHaveLength(3) // 429, retry, second chat
    const [first, retry] = calls
    expect((retry?.at ?? 0) - (first?.at ?? 0)).toBeGreaterThanOrEqual(900)

    tg.blockedChats.add(s.person)
    await h.events.send(inbound(s.device.deviceId, freshNumber(), "Hello?", 0))
    await waitForMessage(s.group, (t) => t.includes("Hello?"))
    const view = await h.until(async () => {
      const v = await getView(s.cookie)
      return v.chats.some((c) => !c.active) ? v : undefined
    })
    expect(view.chats.find((c) => c.kind === "private")).toMatchObject({ active: false, inactiveReason: "blocked" })
    s.phone.close()
  })
})

describe("approvals", () => {
  it("posts pending approvals with buttons; Approve in Telegram sends it and updates every post", async () => {
    const s = await setup()
    const agent = await createAgent(h, s.cookie, policy("always"), "Claude Desktop")
    const contact = freshNumber()
    const held = await callTool(h, agent.key, "send_sms", { to: contact, body: "Your order #42 is ready for pickup" })
    const approvalId = (held.structuredContent as { approvalId: string }).approvalId

    const card = await waitForMessage(s.person, (t) => t.includes("wants to text"))
    expect(card.text).toContain("Claude Desktop")
    expect(card.text).toContain("<blockquote>Your order #42 is ready for pickup</blockquote>")
    expect(card.replyMarkup).toMatchObject({
      inline_keyboard: [
        [
          { text: "Approve", callback_data: `apr:a:${approvalId}` },
          { text: "Deny", callback_data: `apr:d:${approvalId}` }
        ],
        [{ text: "Edit in dashboard", url: "https://app.simline.test/approvals" }]
      ]
    })
    const groupCard = await waitForMessage(s.group, (t) => t.includes("wants to text"))

    // Someone in a chat that isn't linked can't decide.
    await deliver(s.token, callbackUpdate(privateChat(freshChatId(), "Eve", "X"), card.messageId, `apr:a:${approvalId}`))
    await h.until(async () => tg.callsOf("answerCallbackQuery").find((c) => String(c.params["text"]).includes("isn't linked")))
    expect(s.phone.frames.some((f) => f["type"] === "send")).toBe(false)

    await deliver(s.token, callbackUpdate(privateChat(s.person), card.messageId, `apr:a:${approvalId}`))
    const frame = await s.phone.waitFor((f) => f["type"] === "send" && f["to"] === contact)
    expect(frame["body"]).toBe("Your order #42 is ready for pickup")
    await h.until(async () => (card.text.includes("Approved</b> by Maya Okafor in Telegram") ? true : undefined))
    await h.until(async () => (groupCard.text.includes("Approved</b> by Maya Okafor") ? true : undefined))
    expect(card.replyMarkup).toEqual({ inline_keyboard: [] })
    expect(tg.callsOf("answerCallbackQuery").at(-1)?.params["text"]).toMatch(/Approved/)

    // A second tap: already decided.
    await deliver(s.token, callbackUpdate(privateChat(s.person), card.messageId, `apr:d:${approvalId}`))
    await h.until(async () => tg.callsOf("answerCallbackQuery").find((c) => c.params["text"] === "Already approved."))
    s.phone.close()
  })

  it("a decision in the dashboard updates the Telegram post", async () => {
    const s = await setup()
    const agent = await createAgent(h, s.cookie, policy("always"), "Support concierge")
    const held = await callTool(h, agent.key, "send_sms", { to: freshNumber(), body: "Can we move your delivery to 3pm?" })
    const approvalId = (held.structuredContent as { approvalId: string }).approvalId
    const card = await waitForMessage(s.person, (t) => t.includes("move your delivery"))
    const denied = await h.postJson(`/v1/approvals/${approvalId}/deny?workspaceId=${s.workspaceId}`, {}, { cookie: s.cookie })
    expect(denied.status).toBe(200)
    await h.until(async () => (card.text.includes("Denied</b> by") && card.text.includes("in the dashboard") ? true : undefined))
    s.phone.close()
  })
})
