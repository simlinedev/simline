import { Context, Effect, Layer } from "effect"
import { ApprovalsRepo } from "../agents/ApprovalsRepo.js"
import { openWorkspaceSecret, sealWorkspaceSecret } from "../crypto/workspaceSecrets.js"
import { DeviceLink } from "../devices/DeviceLink.js"
import type { Env } from "../env.js"
import { apiLayer } from "../http/layer.js"
import type { ApiServices } from "../http/types.js"
import { TelegramApi } from "./api.js"
import type { Connection } from "./repo.js"

/** HKDF salt for bot tokens: never the same derived key as other workspace secrets. */
const TOKEN_PURPOSE = "simline/telegram-bot-token/v1"

export class TelegramConfig extends Context.Service<
  TelegramConfig,
  {
    /** `SECRETS_KEY`; null = bots can't be connected. */
    readonly keysSecret: string | null
    /** Where Telegram reaches our webhook: `{apiOrigin}/telegram/webhook/{connectionId}`. */
    readonly apiOrigin: string
    /** The dashboard, for "Edit in dashboard" buttons (only https links are allowed by Telegram). */
    readonly appOrigin: string
  }
>()("simline/api/telegram/TelegramConfig") {
  static readonly layer = (env: Env) =>
    Layer.succeed(
      TelegramConfig,
      TelegramConfig.of({
        keysSecret: env.SECRETS_KEY !== undefined && env.SECRETS_KEY.length >= 16 ? env.SECRETS_KEY : null,
        apiOrigin: (env.API_ORIGIN ?? "https://api.simline.dev").replace(/\/$/, ""),
        appOrigin: new URL(env.APP_ORIGIN ?? "https://app.simline.dev").origin
      })
    )
}

export const sealToken = Effect.fn("telegram.sealToken")(function* (keysSecret: string, workspaceId: string, token: string) {
  return yield* Effect.promise(() => sealWorkspaceSecret(keysSecret, TOKEN_PURPOSE, workspaceId, token))
})

/** The connection's bot token, decrypted; null when the secret is missing or was rotated. */
export const botToken = Effect.fn("telegram.botToken")(function* (connection: Connection) {
  const { keysSecret } = yield* TelegramConfig
  if (keysSecret === null) return null
  const token = yield* Effect.promise(() => openWorkspaceSecret(keysSecret, TOKEN_PURPOSE, connection.workspaceId, connection.tokenCiphertext))
  if (token === null) yield* Effect.logWarning("telegram bot token unreadable (SECRETS_KEY changed?)", connection.id)
  return token
})

export type TelegramServices = ApiServices | ApprovalsRepo | TelegramApi | TelegramConfig | DeviceLink

/** The REST API's services (the send path included) plus approvals, the Bot API and presence. */
export const telegramLayer = (env: Env): Layer.Layer<TelegramServices> =>
  Layer.mergeAll(ApprovalsRepo.layer, TelegramApi.layer(env), TelegramConfig.layer(env), DeviceLink.layer(env.DEVICE_SESSION)).pipe(
    Layer.provideMerge(apiLayer(env))
  )
