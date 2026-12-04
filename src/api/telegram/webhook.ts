/**
 * Updates from Telegram: `POST /telegram/webhook/{connectionId}`.
 *
 * The handler checks `X-Telegram-Bot-Api-Secret-Token` (401 otherwise), takes each
 * `update_id` once (Telegram redelivers until it gets a 2xx), answers 200 at once and does
 * the work afterwards (`ctx.waitUntil`). Only linked, active chats can act: everything else
 * is ignored, except `/start <code>` and `/link <code>`, which is how a chat gets linked.
 */
import { MAX_BODY_LENGTH } from "../../protocol/index.js"
import { Clock, Effect, Option, Schema } from "effect"
import { decideApproval, describeSendFailure } from "../agents/send.js"
import { randomToken, sha256Hex, timingSafeEqual } from "../auth/crypto.js"
import { DevicesRepo } from "../auth/DevicesRepo.js"
import { DeviceLink, lastSeenAt, presenceOf } from "../devices/DeviceLink.js"
import type { Caller } from "../http/caller.js"
import type { ApiError } from "../http/errors.js"
import { ALL_SCOPES } from "../keys/ApiKeysRepo.js"
import { sendMessage as sendSms } from "../messages/send.js"
import type { From } from "../messages/sender.js"
import { answerCallbackQuery } from "./api.js"
import { edit, post, refreshApproval, refreshSend } from "./bot.js"
import { type Command, LINK_CODE_PATTERN, parseCallback, parseCommand, parseSendArgs } from "./commands.js"
import { BAD_CODE_MESSAGE, escapeHtml, HELP_MESSAGE, linkedMessage, notSentMessage, sendStatusMessage, simLabel, statusMessage } from "./format.js"
import { botToken } from "./layer.js"
import * as repo from "./repo.js"
import type { Connection, LinkedChat } from "./repo.js"

// ── Update schema (only the fields we use; Telegram adds fields freely) ──────

const TgUser = Schema.Struct({
  id: Schema.Number,
  is_bot: Schema.optionalKey(Schema.Boolean),
  first_name: Schema.String,
  last_name: Schema.optionalKey(Schema.String),
  username: Schema.optionalKey(Schema.String)
})
type TgUser = typeof TgUser.Type

const TgChat = Schema.Struct({
  id: Schema.Number,
  type: Schema.String,
  title: Schema.optionalKey(Schema.String),
  username: Schema.optionalKey(Schema.String),
  first_name: Schema.optionalKey(Schema.String),
  last_name: Schema.optionalKey(Schema.String)
})
type TgChat = typeof TgChat.Type

const TgMessage = Schema.Struct({
  message_id: Schema.Number,
  chat: TgChat,
  from: Schema.optionalKey(TgUser),
  text: Schema.optionalKey(Schema.String),
  reply_to_message: Schema.optionalKey(Schema.Struct({ message_id: Schema.Number })),
  migrate_to_chat_id: Schema.optionalKey(Schema.Number)
})
type TgMessage = typeof TgMessage.Type

const TgCallbackQuery = Schema.Struct({
  id: Schema.String,
  from: TgUser,
  message: Schema.optionalKey(Schema.Struct({ message_id: Schema.Number, chat: TgChat })),
  data: Schema.optionalKey(Schema.String)
})
type TgCallbackQuery = typeof TgCallbackQuery.Type

const TgChatMemberUpdated = Schema.Struct({
  chat: TgChat,
  new_chat_member: Schema.Struct({ status: Schema.String })
})

export const TelegramUpdate = Schema.Struct({
  update_id: Schema.Number,
  message: Schema.optionalKey(TgMessage),
  callback_query: Schema.optionalKey(TgCallbackQuery),
  my_chat_member: Schema.optionalKey(TgChatMemberUpdated)
})
export type TelegramUpdate = typeof TelegramUpdate.Type

export const SECRET_HEADER = "X-Telegram-Bot-Api-Secret-Token"

const displayName = (u: TgUser) => [u.first_name, u.last_name].filter((s) => s !== undefined && s !== "").join(" ") || (u.username ? `@${u.username}` : "Someone")

const chatTitle = (c: TgChat) =>
  c.title ?? ([c.first_name, c.last_name].filter((s) => s !== undefined && s !== "").join(" ") || (c.username ? `@${c.username}` : "Telegram chat"))

const chatKind = (type: string): repo.ChatKind =>
  type === "group" || type === "supergroup" || type === "channel" ? type : "private"

// ── Entry: authenticate, dedupe, then process ────────────────────────────────

export type Accepted =
  | { readonly _tag: "process"; readonly connection: Connection; readonly update: TelegramUpdate }
  | { readonly _tag: "ack" }
  | { readonly _tag: "unauthorized" }
  | { readonly _tag: "not_found" }

/** Everything that must happen before the 200: who is it, is it really Telegram, seen before? */
export const acceptUpdate = Effect.fn("telegram.acceptUpdate")(function* (connectionId: string, secretHeader: string | null, body: unknown) {
  const connection = yield* repo.findConnection(connectionId)
  if (Option.isNone(connection)) return { _tag: "not_found" } as Accepted
  if (secretHeader === null || !timingSafeEqual(yield* Effect.promise(() => sha256Hex(secretHeader)), connection.value.webhookSecretHash)) {
    return { _tag: "unauthorized" } as Accepted
  }
  const update = yield* Schema.decodeUnknownEffect(TelegramUpdate)(body).pipe(Effect.option)
  if (Option.isNone(update)) return { _tag: "ack" } as Accepted
  const fresh = yield* repo.claimUpdate(connection.value.id, update.value.update_id, yield* Clock.currentTimeMillis)
  return (fresh ? { _tag: "process", connection: connection.value, update: update.value } : { _tag: "ack" }) as Accepted
})

/** Acts on one update. Never fails (errors are logged). */
export const processUpdate = Effect.fn("telegram.processUpdate")(function* (connection: Connection, update: TelegramUpdate) {
  const token = yield* botToken(connection)
  if (token === null) return
  const ctx: Ctx = { connection, token, updateId: update.update_id }
  if (update.message) return yield* onMessage(ctx, update.message)
  if (update.callback_query) return yield* onCallback(ctx, update.callback_query)
  if (update.my_chat_member) {
    const status = update.my_chat_member.new_chat_member.status
    if (status === "kicked" || status === "left") {
      const now = yield* Clock.currentTimeMillis
      yield* repo.deactivateChat(connection.id, update.my_chat_member.chat.id, status === "kicked" && update.my_chat_member.chat.type === "private" ? "blocked" : "removed", now)
    }
  }
})

interface Ctx {
  readonly connection: Connection
  readonly token: string
  readonly updateId: number
}

const reply = (ctx: Ctx, chatId: number, html: string, replyTo?: number) => post(ctx.connection, ctx.token, { chatId, html, replyTo })

// ── Messages and commands ────────────────────────────────────────────────────

const onMessage = Effect.fn("telegram.onMessage")(function* (ctx: Ctx, message: TgMessage) {
  const { connection } = ctx
  const chatId = message.chat.id
  const now = yield* Clock.currentTimeMillis
  if (message.migrate_to_chat_id !== undefined) return yield* repo.migrateChat(connection.id, chatId, message.migrate_to_chat_id, now)
  if (message.from?.is_bot) return
  const text = message.text
  const command = text === undefined ? null : parseCommand(text, connection.botUsername)

  // Linking is the only thing an unknown chat can do.
  if (command !== null && (command.name === "start" || command.name === "link")) {
    return yield* link(ctx, message, command.code)
  }
  const chat = yield* repo.findActiveChat(connection.id, chatId)
  if (Option.isNone(chat)) return
  const isPrivate = message.chat.type === "private"

  if (command !== null) return yield* runCommand(ctx, chat.value, message, command)

  const replyTo = message.reply_to_message?.message_id
  if (replyTo !== undefined) {
    const thread = yield* repo.findThread(connection.id, chatId, replyTo)
    if (Option.isSome(thread)) {
      if (text === undefined || text.trim() === "") {
        return yield* reply(ctx, chatId, "Only text can be sent as an SMS.", message.message_id)
      }
      const t = thread.value
      const from: From | undefined = t.deviceId === null ? undefined : t.simSlot === null ? t.deviceId : { deviceId: t.deviceId, simSlot: t.simSlot }
      return yield* sendFromTelegram(ctx, chat.value, message.message_id, t.contact, text, from)
    }
  }
  // In groups (with privacy mode off) people talk among themselves; only answer in private.
  if (isPrivate) {
    yield* reply(ctx, chatId, "Reply to a forwarded text to answer it, or use /send +15555550142 your message.", message.message_id)
  }
})

const link = Effect.fn("telegram.link")(function* (ctx: Ctx, message: TgMessage, code: string | null) {
  const { connection } = ctx
  const chatId = message.chat.id
  const now = yield* Clock.currentTimeMillis
  const existing = yield* repo.findActiveChat(connection.id, chatId)
  if (code === null) {
    if (Option.isSome(existing)) return yield* reply(ctx, chatId, HELP_MESSAGE)
    return yield* reply(ctx, chatId, "This bot sends texts from a Simline workspace. Ask the workspace owner for a link to join.")
  }
  const valid = LINK_CODE_PATTERN.test(code) && (yield* repo.consumeLinkCode(connection.id, yield* Effect.promise(() => sha256Hex(code)), now))
  if (!valid) return yield* reply(ctx, chatId, BAD_CODE_MESSAGE)
  yield* repo.linkChat(
    {
      id: `tgch_${randomToken(12)}`,
      connectionId: connection.id,
      chatId,
      kind: chatKind(message.chat.type),
      title: chatTitle(message.chat),
      username: message.chat.username ?? null,
      linkedBy: message.from ? displayName(message.from) : chatTitle(message.chat)
    },
    now
  )
  yield* reply(ctx, chatId, linkedMessage(yield* repo.workspaceName(connection.workspaceId), message.chat.type))
})

const runCommand = Effect.fn("telegram.runCommand")(function* (ctx: Ctx, chat: LinkedChat, message: TgMessage, command: Command) {
  const chatId = chat.chatId
  switch (command.name) {
    case "start":
    case "link":
      return
    case "help":
      return yield* reply(ctx, chatId, HELP_MESSAGE)
    case "unlink":
      yield* repo.unlinkChat(ctx.connection.id, chatId)
      return yield* reply(ctx, chatId, "This chat won't get texts from Simline anymore. Link it again from the dashboard.")
    case "status":
      return yield* reply(ctx, chatId, yield* phonesStatus(ctx.connection))
    case "send": {
      const args = parseSendArgs(command.args)
      if (!args.ok) return yield* reply(ctx, chatId, escapeHtml(args.error), message.message_id)
      return yield* sendFromTelegram(ctx, chat, message.message_id, args.to, args.body, undefined)
    }
    case "unknown":
      if (message.chat.type === "private") return yield* reply(ctx, chatId, HELP_MESSAGE)
  }
})

/** `/status`: each paired phone, online or since when, with its SIMs. */
const phonesStatus = Effect.fn("telegram.phonesStatus")(function* (connection: Connection) {
  const devices = (yield* (yield* DevicesRepo).listForWorkspace(connection.workspaceId)).filter((d) => d.revokedAt === null)
  const link = yield* DeviceLink
  const now = yield* Clock.currentTimeMillis
  const phones = yield* Effect.forEach(
    devices,
    (d) =>
      Effect.gen(function* () {
        const presence = yield* link.presence(d.id)
        const sims = yield* repo.simLabels(d.id)
        const online = Option.isSome(presence) && presence.value.connected
        return { name: d.name, online, presence: presenceOf(presence), lastSeenAt: online ? now : lastSeenAt(now, presence, []), sims }
      }),
    { concurrency: 5 }
  )
  return statusMessage(phones, connection.timeZone)
})

/**
 * Sends an SMS for a linked chat through the normal send path (opt-outs, limits and SIM
 * checks apply), attributed to the person who connected the bot. A status message replies to
 * the Telegram message and is edited as the text moves on; replying to it continues the
 * conversation from the same SIM.
 */
const sendFromTelegram = Effect.fn("telegram.sendFromTelegram")(function* (
  ctx: Ctx,
  chat: LinkedChat,
  replyTo: number,
  to: string,
  body: string,
  from: From | undefined
) {
  const { connection } = ctx
  if (body.length > MAX_BODY_LENGTH) {
    return yield* reply(ctx, chat.chatId, notSentMessage(to, `Too long: ${body.length} characters, the limit is ${MAX_BODY_LENGTH}.`), replyTo)
  }
  const status = yield* reply(ctx, chat.chatId, sendStatusMessage({ contact: to, sim: null, status: "sending" }), replyTo)
  const caller: Caller = { workspaceId: connection.workspaceId, scopes: ALL_SCOPES, apiKeyId: null, userId: connection.createdBy, agentId: null }
  const sent = yield* sendSms(caller, {
    to,
    body,
    idempotencyKey: `tg_${connection.id}_${ctx.updateId}`,
    ...(from === undefined ? {} : { from })
  }).pipe(
    Effect.map((r) => ({ ok: true as const, message: r.message })),
    Effect.catch((e: ApiError) =>
      Effect.gen(function* () {
        if (e._tag === "DbError") yield* Effect.logError("telegram send failed", e.cause)
        return { ok: false as const, reason: e._tag === "DbError" ? "Simline had a problem. Try again in a moment." : describeSendFailure(e) }
      })
    )
  )
  if (Option.isNone(status)) return
  const now = yield* Clock.currentTimeMillis
  if (!sent.ok) return yield* edit(ctx.token, chat.chatId, status.value, notSentMessage(to, sent.reason))
  const m = sent.message
  yield* repo.insertThread(
    { connectionId: connection.id, chatId: chat.chatId, tgMessageId: status.value, workspaceId: connection.workspaceId, contact: to, deviceId: m.deviceId, simSlot: m.simSlot, messageId: m.id },
    now
  )
  yield* repo.insertSend({ message_id: m.id, connection_id: connection.id, chat_id: chat.chatId, tg_message_id: status.value, shown: "sending" }, now)
  // Name the SIM now that we know it, then catch up with anything the phone already reported.
  const sim = m.deviceId === null ? null : simLabel(yield* repo.simInfo(m.deviceId, m.simSlot))
  if (sim !== null) yield* edit(ctx.token, chat.chatId, status.value, sendStatusMessage({ contact: to, sim, status: "sending" }))
  yield* refreshSend(m.id)
})

// ── Approve / Deny buttons ───────────────────────────────────────────────────

const onCallback = Effect.fn("telegram.onCallback")(function* (ctx: Ctx, query: TgCallbackQuery) {
  const answer = (text: string) =>
    answerCallbackQuery(ctx.token, query.id, text).pipe(Effect.catchTag("TelegramError", (e) => Effect.logWarning("answerCallbackQuery failed", e.description)))
  const chatId = query.message?.chat.id
  const parsed = query.data === undefined ? null : parseCallback(query.data)
  if (chatId === undefined || parsed === null) return yield* answer("That button doesn't do anything anymore.")
  const chat = yield* repo.findActiveChat(ctx.connection.id, chatId)
  if (Option.isNone(chat)) return yield* answer("This chat isn't linked to Simline.")

  const result = yield* decideApproval({
    workspaceId: ctx.connection.workspaceId,
    approvalId: parsed.approvalId,
    userId: null,
    decision: parsed.decision
  }).pipe(
    Effect.map((r) => ({ ok: true as const, status: r.approval.status, error: r.approval.error })),
    Effect.catchTags({
      NotFound: () => Effect.succeed({ ok: false as const, text: "This approval no longer exists." }),
      ApprovalClosed: (e) => Effect.succeed({ ok: false as const, text: `Already ${e.status}.` })
    }),
    Effect.catch((e) =>
      Effect.gen(function* () {
        yield* Effect.logError("telegram approval decision failed", e._tag)
        return { ok: false as const, text: "Simline had a problem. Try again in a moment." }
      })
    )
  )
  if (result.ok) {
    yield* repo.setDecidedByName(parsed.approvalId, displayName(query.from))
    yield* answer(result.status === "denied" ? "Denied." : result.status === "failed" ? `Approved, but not sent: ${result.error ?? ""}` : "Approved. Sending now.")
  } else {
    yield* answer(result.text)
  }
  yield* refreshApproval(ctx.connection, parsed.approvalId)
})

