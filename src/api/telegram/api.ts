import { Context, Data, Duration, Effect, Layer, Schema } from "effect"
import type { Env } from "../env.js"

/**
 * The Telegram Bot API (https://core.telegram.org/bots/api), the few methods Simline uses.
 * Every call takes the workspace's own bot token. Calls that Telegram rate-limits (429 with
 * `retry_after`) are retried after the wait when it is short; longer waits fail with
 * `retryAfter` set so the caller can give up or try later.
 *
 * Production always talks to api.telegram.org. `TELEGRAM_API_BASE` (development and tests
 * only) points it at a fake server (`testing.ts`).
 */

export const TELEGRAM_API = "https://api.telegram.org"
/** Longest `retry_after` we wait for inline; the Worker has ~30 s after responding. */
const MAX_INLINE_RETRY_SECONDS = 10
const MAX_RETRIES = 2
const TIMEOUT_MS = 10_000

export class TelegramError extends Data.TaggedError("TelegramError")<{
  readonly method: string
  /** Telegram's `error_code` (HTTP status); null for network errors and garbage. */
  readonly code: number | null
  readonly description: string
  /** 429: seconds Telegram asked us to wait. */
  readonly retryAfter?: number | undefined
  /** 400 after a group became a supergroup: its new chat id. */
  readonly migrateToChatId?: number | undefined
}> {}

/** The bot was blocked by the person, removed from the group, or the chat is gone. */
export const chatIsGone = (e: TelegramError): boolean =>
  e.code === 403 || (e.code === 400 && /chat not found|group chat was deactivated|chat_write_forbidden|have no rights/i.test(e.description))

/** 401: the token was revoked (/revoke in @BotFather) or is wrong. */
export const tokenRejected = (e: TelegramError): boolean => e.code === 401 || e.code === 404

/** "Bad Request: message is not modified" — an edit to identical text; harmless. */
export const notModified = (e: TelegramError): boolean => e.code === 400 && /message is not modified/i.test(e.description)

export const BotUser = Schema.Struct({
  id: Schema.Number,
  is_bot: Schema.Boolean,
  first_name: Schema.String,
  username: Schema.String
})
export type BotUser = typeof BotUser.Type

export const SentMessage = Schema.Struct({ message_id: Schema.Number })

export interface InlineButton {
  readonly text: string
  readonly callback_data?: string
  readonly url?: string
}
export type InlineKeyboard = ReadonlyArray<ReadonlyArray<InlineButton>>

export interface OutgoingMessage {
  readonly chatId: number
  /** HTML (`parse_mode: "HTML"`), already escaped. */
  readonly html: string
  readonly replyTo?: number | undefined
  readonly keyboard?: InlineKeyboard | undefined
}

export interface TelegramApiService {
  /** One Bot API call. `params` is sent as JSON; `result` is decoded with `schema`. */
  readonly call: <T>(token: string, method: string, params: Record<string, unknown>, schema: Schema.Decoder<T>) => Effect.Effect<T, TelegramError>
}

export class TelegramApi extends Context.Service<TelegramApi, TelegramApiService>()("simline/api/telegram/TelegramApi") {
  static readonly make = (options: {
    readonly baseUrl: string
    readonly fetch?: typeof fetch
  }): TelegramApiService => {
    const doFetch = options.fetch ?? ((input, init) => fetch(input, init))
    const once = <T>(token: string, method: string, params: Record<string, unknown>, schema: Schema.Decoder<T>) =>
      Effect.gen(function* () {
        const response = yield* Effect.tryPromise({
          try: () =>
            doFetch(`${options.baseUrl}/bot${token}/${method}`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(params),
              signal: AbortSignal.timeout(TIMEOUT_MS)
            }),
          // Never include the URL: it holds the token.
          catch: (e) => new TelegramError({ method, code: null, description: `network: ${e instanceof Error ? e.name : "error"}` })
        })
        const body = yield* Effect.tryPromise({
          try: () => response.json() as Promise<unknown>,
          catch: () => new TelegramError({ method, code: response.status, description: "non-JSON response" })
        })
        const envelope = yield* Schema.decodeUnknownEffect(Envelope)(body).pipe(
          Effect.mapError(() => new TelegramError({ method, code: response.status, description: "unexpected response" }))
        )
        if (!envelope.ok) {
          return yield* new TelegramError({
            method,
            code: envelope.error_code ?? response.status,
            description: envelope.description ?? `HTTP ${response.status}`,
            retryAfter: envelope.parameters?.retry_after,
            migrateToChatId: envelope.parameters?.migrate_to_chat_id
          })
        }
        return yield* Schema.decodeUnknownEffect(schema)(envelope.result).pipe(
          Effect.mapError(() => new TelegramError({ method, code: response.status, description: "unexpected result" }))
        )
      })

    const call = <T>(token: string, method: string, params: Record<string, unknown>, schema: Schema.Decoder<T>): Effect.Effect<T, TelegramError> => {
      const attempt = (n: number): Effect.Effect<T, TelegramError> =>
        once(token, method, params, schema).pipe(
          Effect.catchTag("TelegramError", (e) =>
            e.code === 429 && n < MAX_RETRIES && (e.retryAfter ?? 1) <= MAX_INLINE_RETRY_SECONDS
              ? Effect.sleep(Duration.seconds(e.retryAfter ?? 1)).pipe(Effect.andThen(attempt(n + 1)))
              : Effect.fail(e)
          )
        )
      return attempt(0)
    }
    return { call }
  }

  static readonly layer = (env: Env): Layer.Layer<TelegramApi> => {
    const local = env.ENVIRONMENT === "development" || env.ENVIRONMENT === "test"
    const baseUrl = local && env.TELEGRAM_API_BASE ? env.TELEGRAM_API_BASE.replace(/\/$/, "") : TELEGRAM_API
    return Layer.succeed(TelegramApi, TelegramApi.of(TelegramApi.make({ baseUrl })))
  }
}

const Envelope = Schema.Struct({
  ok: Schema.Boolean,
  result: Schema.optionalKey(Schema.Unknown),
  error_code: Schema.optionalKey(Schema.Number),
  description: Schema.optionalKey(Schema.String),
  parameters: Schema.optionalKey(
    Schema.Struct({
      retry_after: Schema.optionalKey(Schema.Number),
      migrate_to_chat_id: Schema.optionalKey(Schema.Number)
    })
  )
})

// ── Typed helpers ─────────────────────────────────────────────────────────────

const True = Schema.Boolean

export const getMe = (token: string) => TelegramApi.use((api) => api.call(token, "getMe", {}, BotUser))

/** Points the bot at our webhook. Only the updates we handle; old queued ones are dropped. */
export const setWebhook = (token: string, url: string, secretToken: string) =>
  TelegramApi.use((api) =>
    api.call(
      token,
      "setWebhook",
      { url, secret_token: secretToken, allowed_updates: ["message", "callback_query", "my_chat_member"], drop_pending_updates: true },
      True
    )
  )

export const deleteWebhook = (token: string) =>
  TelegramApi.use((api) => api.call(token, "deleteWebhook", { drop_pending_updates: true }, True))

const keyboardParam = (keyboard: InlineKeyboard | undefined) =>
  keyboard === undefined ? {} : { reply_markup: { inline_keyboard: keyboard } }

export const sendMessage = (token: string, message: OutgoingMessage) =>
  TelegramApi.use((api) =>
    api.call(
      token,
      "sendMessage",
      {
        chat_id: message.chatId,
        text: message.html,
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        ...(message.replyTo === undefined ? {} : { reply_parameters: { message_id: message.replyTo, allow_sending_without_reply: true } }),
        ...keyboardParam(message.keyboard)
      },
      SentMessage
    )
  )

/** Edits a bot message; "message is not modified" counts as success. `keyboard: []` removes buttons. */
export const editMessageText = (token: string, chatId: number, messageId: number, html: string, keyboard?: InlineKeyboard) =>
  TelegramApi.use((api) =>
    api
      .call(
        token,
        "editMessageText",
        {
          chat_id: chatId,
          message_id: messageId,
          text: html,
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
          ...keyboardParam(keyboard)
        },
        Schema.Unknown
      )
      .pipe(
        Effect.asVoid,
        Effect.catchTag("TelegramError", (e) => (notModified(e) ? Effect.void : Effect.fail(e)))
      )
  )

export const answerCallbackQuery = (token: string, callbackQueryId: string, text: string) =>
  TelegramApi.use((api) => api.call(token, "answerCallbackQuery", { callback_query_id: callbackQueryId, text }, True)).pipe(Effect.asVoid)
