/**
 * `/v1/telegram/*`: the dashboard's Integrations → Telegram page. Session only.
 * Any member can see the connection and make link codes; connecting, settings, removing chats
 * and disconnecting are for workspace owners.
 */
import { Clock, Data, Effect, Option, Schema } from "effect"
import { BadRequest, ConfigMissing, Forbidden, NotFound } from "../auth/errors.js"
import { decodeJsonBody, json, noContent } from "../auth/http.js"
import { randomToken, sha256Hex } from "../auth/crypto.js"
import { requireUser } from "../auth/session.js"
import { WorkspacesRepo } from "../auth/WorkspacesRepo.js"
import { sessionWorkspace } from "../http/caller.js"
import { deleteWebhook, getMe, setWebhook, type TelegramError, tokenRejected } from "./api.js"
import { post } from "./bot.js"
import { botToken, sealToken, TelegramConfig, type TelegramServices } from "./layer.js"
import * as repo from "./repo.js"
import type { Connection, TelegramSettings } from "./repo.js"
import type { ApiError } from "../http/errors.js"

export type TelegramHandler = (request: Request, params: ReadonlyArray<string>) => Effect.Effect<Response, ApiError | TelegramUnavailable, TelegramServices>

/** Telegram didn't answer (or rate-limited us) while connecting. Maps to 502. */
export class TelegramUnavailable extends Data.TaggedError("TelegramUnavailable")<{ readonly detail: string }> {}

/** A link code works for 15 minutes, once. */
export const LINK_CODE_TTL_MS = 15 * 60 * 1000

/** Bot tokens from @BotFather: `<bot id>:<35 characters>`. */
const TOKEN_PATTERN = /^\d{5,15}:[A-Za-z0-9_-]{30,64}$/

const TimeZone = Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(64)))

const ConnectBody = Schema.Struct({
  token: Schema.String.pipe(Schema.check(Schema.isMaxLength(200))),
  timeZone: Schema.optionalKey(TimeZone)
})

const SettingsPatch = Schema.Struct({
  forwardTexts: Schema.optionalKey(Schema.Boolean),
  includeText: Schema.optionalKey(Schema.Boolean),
  approvals: Schema.optionalKey(Schema.Boolean),
  alerts: Schema.optionalKey(
    Schema.Struct({
      deviceOffline: Schema.optionalKey(Schema.Boolean),
      webhookDisabled: Schema.optionalKey(Schema.Boolean),
      usage: Schema.optionalKey(Schema.Boolean)
    })
  ),
  timeZone: Schema.optionalKey(TimeZone)
})

const validTimeZone = (tz: string): boolean => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz })
    return true
  } catch {
    return false
  }
}

const caller = Effect.fn("telegram.caller")(function* (request: Request) {
  const user = yield* requireUser(request)
  const workspaceId = yield* sessionWorkspace(request, user.id)
  const role = yield* (yield* WorkspacesRepo).roleOf(workspaceId, user.id)
  return { userId: user.id, workspaceId, isOwner: Option.getOrNull(role) === "owner" }
})

const requireOwner = Effect.fn("telegram.requireOwner")(function* (request: Request) {
  const c = yield* caller(request)
  if (!c.isOwner) return yield* new Forbidden({ reason: "Only workspace owners can change the Telegram connection." })
  return c
})

const requireConnection = Effect.fn("telegram.requireConnection")(function* (workspaceId: string) {
  const connection = yield* repo.connectionForWorkspace(workspaceId)
  if (Option.isNone(connection)) return yield* new NotFound({ what: "Telegram connection" })
  return connection.value
})

const iso = (ms: number) => new Date(ms).toISOString()

const view = Effect.fn("telegram.view")(function* (workspaceId: string, isOwner: boolean) {
  const { keysSecret } = yield* TelegramConfig
  const connection = yield* repo.connectionForWorkspace(workspaceId)
  const base = { workspaceId, available: keysSecret !== null, canManage: isOwner }
  if (Option.isNone(connection)) return { ...base, connection: null, chats: [] }
  const c = connection.value
  const chats = yield* repo.listChats(c.id)
  return {
    ...base,
    connection: {
      id: c.id,
      bot: { id: c.botId, username: c.botUsername, name: c.botName, link: `https://t.me/${c.botUsername}` },
      settings: c.settings,
      timeZone: c.timeZone,
      connectedAt: iso(c.createdAt),
      updatedAt: iso(c.updatedAt)
    },
    chats: chats.map((chat) => ({
      id: chat.id,
      kind: chat.kind,
      title: chat.title,
      username: chat.username,
      linkedBy: chat.linkedBy,
      active: chat.active,
      inactiveReason: chat.inactiveReason,
      linkedAt: iso(chat.linkedAt)
    }))
  }
})

const NO_STORE = { headers: { "Cache-Control": "no-store" } }

export const getTelegram: TelegramHandler = Effect.fn("telegram.get")(function* (request) {
  const { workspaceId, isOwner } = yield* caller(request)
  return json(yield* view(workspaceId, isOwner), NO_STORE)
})

const describeTelegramError = (e: TelegramError) =>
  e.code === 429 ? `Telegram asked us to slow down; try again in ${e.retryAfter ?? 30} seconds.` : "Telegram didn't answer. Try again in a moment."

/**
 * `POST /v1/telegram/connection {token}`: checks the token with getMe, points the bot's
 * webhook at us with a fresh secret, stores the token encrypted. Pasting a new token for the
 * same bot keeps its linked chats; another bot starts over.
 */
export const connect: TelegramHandler = Effect.fn("telegram.connect")(function* (request) {
  const { workspaceId, userId } = yield* requireOwner(request)
  const body = yield* decodeJsonBody(request, ConnectBody)
  const token = body.token.trim()
  if (!TOKEN_PATTERN.test(token)) {
    return yield* new BadRequest({ reason: "That doesn't look like a bot token. Copy the whole token @BotFather sent, like 123456789:AAE…" })
  }
  const timeZone = body.timeZone !== undefined && validTimeZone(body.timeZone) ? body.timeZone : undefined
  const config = yield* TelegramConfig
  if (config.keysSecret === null) return yield* new ConfigMissing({ name: "SECRETS_KEY" })

  const bot = yield* getMe(token).pipe(
    Effect.catchTag("TelegramError", (e): Effect.Effect<never, BadRequest | TelegramUnavailable> =>
      tokenRejected(e)
        ? Effect.fail(new BadRequest({ reason: "Telegram didn't accept that token. Check it in @BotFather, or make a new one with /token." }))
        : Effect.fail(new TelegramUnavailable({ detail: describeTelegramError(e) }))
    )
  )
  const owner = yield* repo.workspaceOfBot(bot.id)
  if (Option.isSome(owner) && owner.value !== workspaceId) {
    return yield* new BadRequest({ reason: `@${bot.username} is already connected to another workspace. Create a separate bot for this one.` })
  }

  const previous = yield* repo.connectionForWorkspace(workspaceId)
  const id = Option.isSome(previous) && previous.value.botId === bot.id ? previous.value.id : `tgc_${randomToken(16)}`
  const secret = randomToken(32)
  yield* setWebhook(token, `${config.apiOrigin}/telegram/webhook/${id}`, secret).pipe(
    Effect.catchTag("TelegramError", (e) => Effect.fail(new TelegramUnavailable({ detail: describeTelegramError(e) })))
  )
  // The old bot stops talking to us (best effort: its token may already be revoked).
  if (Option.isSome(previous) && previous.value.botId !== bot.id) yield* forgetWebhook(previous.value)

  const now = yield* Clock.currentTimeMillis
  yield* repo.saveConnection(
    {
      id,
      workspaceId,
      botId: bot.id,
      botUsername: bot.username,
      botName: bot.first_name,
      tokenCiphertext: yield* sealToken(config.keysSecret, workspaceId, token),
      webhookSecretHash: yield* Effect.promise(() => sha256Hex(secret)),
      timeZone: timeZone ?? (Option.isSome(previous) ? previous.value.timeZone : "UTC"),
      createdBy: userId
    },
    previous,
    now
  )
  return json(yield* view(workspaceId, true), NO_STORE)
})

const forgetWebhook = Effect.fn("telegram.forgetWebhook")(function* (connection: Connection) {
  const token = yield* botToken(connection)
  if (token === null) return
  yield* deleteWebhook(token).pipe(Effect.catchTag("TelegramError", (e) => Effect.logWarning("deleteWebhook failed", e.description)))
})

/** `DELETE /v1/telegram/connection`: deleteWebhook, then forget the bot, its chats and threads. */
export const disconnect: TelegramHandler = Effect.fn("telegram.disconnect")(function* (request) {
  const { workspaceId } = yield* requireOwner(request)
  const connection = yield* requireConnection(workspaceId)
  yield* forgetWebhook(connection)
  yield* repo.deleteConnection(connection.id)
  return noContent()
})

export const patchSettings: TelegramHandler = Effect.fn("telegram.settings")(function* (request) {
  const { workspaceId } = yield* requireOwner(request)
  const connection = yield* requireConnection(workspaceId)
  const patch = yield* decodeJsonBody(request, SettingsPatch)
  if (patch.timeZone !== undefined && !validTimeZone(patch.timeZone)) return yield* new BadRequest({ reason: `unknown time zone ${patch.timeZone}` })
  const current = connection.settings
  const next: TelegramSettings = {
    forwardTexts: patch.forwardTexts ?? current.forwardTexts,
    includeText: patch.includeText ?? current.includeText,
    approvals: patch.approvals ?? current.approvals,
    alerts: { ...current.alerts, ...patch.alerts }
  }
  yield* repo.saveSettings(connection.id, next, patch.timeZone ?? connection.timeZone, yield* Clock.currentTimeMillis)
  return json(yield* view(workspaceId, true), NO_STORE)
})

/** `POST /v1/telegram/link-codes`: a one-time code (15 min) as a t.me link and a group command. */
export const createLinkCode: TelegramHandler = Effect.fn("telegram.linkCode")(function* (request) {
  const { workspaceId, userId } = yield* caller(request)
  const connection = yield* requireConnection(workspaceId)
  const code = randomToken(18) // 24 characters of [A-Za-z0-9_-]
  const now = yield* Clock.currentTimeMillis
  const expiresAt = now + LINK_CODE_TTL_MS
  yield* repo.insertLinkCode(connection.id, yield* Effect.promise(() => sha256Hex(code)), userId, now, expiresAt)
  return json(
    {
      code,
      url: `https://t.me/${connection.botUsername}?start=${code}`,
      groupUrl: `https://t.me/${connection.botUsername}?startgroup=${code}`,
      groupCommand: `/link ${code}`,
      expiresAt: iso(expiresAt)
    },
    { status: 201, headers: { "Cache-Control": "no-store" } }
  )
})

/** `DELETE /v1/telegram/chats/{id}`: that chat stops getting texts and can't act anymore. */
export const removeChat: TelegramHandler = Effect.fn("telegram.removeChat")(function* (request, [id = ""]) {
  const { workspaceId } = yield* requireOwner(request)
  const connection = yield* requireConnection(workspaceId)
  const removed = yield* repo.removeChat(connection.id, id)
  if (Option.isNone(removed)) return yield* new NotFound({ what: "chat" })
  const token = yield* botToken(connection)
  if (token !== null) {
    yield* post(connection, token, { chatId: removed.value, html: "This chat was disconnected from Simline. It won't get texts anymore." })
  }
  return noContent()
})

