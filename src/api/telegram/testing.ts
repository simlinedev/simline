/**
 * A fake Telegram Bot API server for tests. The Worker under test points
 * `TELEGRAM_API_BASE` at it; it answers getMe / setWebhook / deleteWebhook / sendMessage /
 * editMessageText / answerCallbackQuery like Telegram does, records every call, and can be
 * told to rate-limit (429 + retry_after) or to act as if a chat blocked the bot (403).
 * Never talks to api.telegram.org.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"

export interface FakeBot {
  readonly id: number
  readonly username: string
  readonly firstName: string
}

export interface Call {
  readonly token: string
  readonly method: string
  readonly params: Record<string, unknown>
  readonly at: number
}

export interface BotMessage {
  readonly chatId: number
  readonly messageId: number
  text: string
  replyMarkup: unknown
  readonly replyTo: number | null
  /** Every text this message had (the first post, then each edit). */
  readonly history: Array<string>
}

type Json = Record<string, unknown>

export class FakeTelegram {
  readonly calls: Array<Call> = []
  readonly messages: Array<BotMessage> = []
  /** token → bot */
  private readonly bots = new Map<string, FakeBot>()
  /** token → webhook */
  readonly webhooks = new Map<string, { url: string; secret: string }>()
  readonly blockedChats = new Set<number>()
  private readonly failures: Array<{ method: string; status: number; body: Json }> = []
  private nextMessageId = 1000
  private server: Server | null = null
  baseUrl = ""

  addBot(token: string, bot: FakeBot) {
    this.bots.set(token, bot)
  }

  /** The next call of `method` gets this error instead (FIFO). */
  failNext(method: string, status: number, body: Json) {
    this.failures.push({ method, status, body })
  }

  rateLimitNext(method: string, retryAfter: number) {
    this.failNext(method, 429, { ok: false, error_code: 429, description: `Too Many Requests: retry after ${retryAfter}`, parameters: { retry_after: retryAfter } })
  }

  callsOf(method: string) {
    return this.calls.filter((c) => c.method === method)
  }

  messagesIn(chatId: number) {
    return this.messages.filter((m) => m.chatId === chatId)
  }

  async start(): Promise<string> {
    this.server = createServer((req, res) => void this.handle(req, res))
    await new Promise<void>((resolve) => this.server?.listen(0, "127.0.0.1", resolve))
    this.baseUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
    return this.baseUrl
  }

  async stop() {
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()))
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const chunks: Array<Buffer> = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const m = /^\/bot([^/]+)\/(\w+)$/.exec(req.url ?? "")
    const send = (status: number, body: Json) => {
      res.writeHead(status, { "Content-Type": "application/json" })
      res.end(JSON.stringify(body))
    }
    if (!m) return send(404, { ok: false, error_code: 404, description: "Not Found" })
    const [, token = "", method = ""] = m
    const raw = Buffer.concat(chunks).toString("utf8")
    const params = (raw === "" ? {} : JSON.parse(raw)) as Json
    this.calls.push({ token, method, params, at: Date.now() })
    const bot = this.bots.get(token)
    if (!bot) return send(401, { ok: false, error_code: 401, description: "Unauthorized" })
    const failureAt = this.failures.findIndex((f) => f.method === method)
    if (failureAt >= 0) {
      const [failure] = this.failures.splice(failureAt, 1)
      if (failure) return send(failure.status, failure.body)
    }
    const ok = (result: unknown) => send(200, { ok: true, result })
    switch (method) {
      case "getMe":
        return ok({ id: bot.id, is_bot: true, first_name: bot.firstName, username: bot.username })
      case "setWebhook":
        this.webhooks.set(token, { url: String(params["url"]), secret: String(params["secret_token"]) })
        return ok(true)
      case "deleteWebhook":
        this.webhooks.delete(token)
        return ok(true)
      case "sendMessage": {
        const chatId = Number(params["chat_id"])
        if (this.blockedChats.has(chatId)) return send(403, { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" })
        const text = String(params["text"])
        if (text.length > 4096) return send(400, { ok: false, error_code: 400, description: "Bad Request: message is too long" })
        const message: BotMessage = {
          chatId,
          messageId: ++this.nextMessageId,
          text,
          replyMarkup: params["reply_markup"] ?? null,
          replyTo: (params["reply_parameters"] as { message_id?: number } | undefined)?.message_id ?? null,
          history: [text]
        }
        this.messages.push(message)
        return ok({ message_id: message.messageId, chat: { id: chatId }, date: Math.floor(Date.now() / 1000), text })
      }
      case "editMessageText": {
        const target = this.messages.find((x) => x.chatId === Number(params["chat_id"]) && x.messageId === Number(params["message_id"]))
        if (!target) return send(400, { ok: false, error_code: 400, description: "Bad Request: message to edit not found" })
        const text = String(params["text"])
        if (text === target.text) return send(400, { ok: false, error_code: 400, description: "Bad Request: message is not modified" })
        target.text = text
        target.replyMarkup = params["reply_markup"] ?? null
        target.history.push(text)
        return ok(true)
      }
      case "answerCallbackQuery":
        return ok(true)
      default:
        return send(404, { ok: false, error_code: 404, description: "Not Found: method not found" })
    }
  }
}

// ── Updates as Telegram sends them ───────────────────────────────────────────

let updateCounter = 500_000
export const nextUpdateId = () => ++updateCounter

export const MAYA = { id: 7001, is_bot: false, first_name: "Maya", last_name: "Okafor", username: "maya_okafor" }

export const privateChat = (id: number, first = "Maya", last = "Okafor") => ({ id, type: "private", first_name: first, last_name: last })
export const groupChat = (id: number, title: string) => ({ id, type: "group", title })

export const textUpdate = (
  chat: Record<string, unknown>,
  text: string,
  options: { replyTo?: number; from?: Record<string, unknown>; updateId?: number } = {}
) => ({
  update_id: options.updateId ?? nextUpdateId(),
  message: {
    message_id: Math.floor(Math.random() * 1_000_000),
    date: Math.floor(Date.now() / 1000),
    chat,
    from: options.from ?? MAYA,
    text,
    ...(options.replyTo === undefined ? {} : { reply_to_message: { message_id: options.replyTo, date: 0, chat } })
  }
})

export const callbackUpdate = (chat: Record<string, unknown>, messageId: number, data: string, from: Record<string, unknown> = MAYA) => ({
  update_id: nextUpdateId(),
  callback_query: { id: `cb${nextUpdateId()}`, from, chat_instance: "1", data, message: { message_id: messageId, date: 0, chat } }
})
