import { Context, Effect, Layer } from "effect"
import { ConfigMissing } from "../auth/errors.js"
import type { Env } from "../env.js"

/** Settings the notification emails need, read once from `env`. */
export class NotificationsConfig extends Context.Service<
  NotificationsConfig,
  {
    /** The dashboard, without a trailing slash (links in emails). */
    readonly appUrl: string
    /** This API's public origin (unsubscribe links). */
    readonly apiOrigin: string
    /** `Simline <notify@example.com>`. */
    readonly from: string | undefined
    /** HMAC key material for unsubscribe tokens (the session secret, domain-separated). */
    readonly secret: Effect.Effect<string, ConfigMissing>
  }
>()("simline/api/notifications/NotificationsConfig") {
  static readonly layer = (env: Env) =>
    Layer.succeed(
      NotificationsConfig,
      NotificationsConfig.of({
        appUrl: (env.APP_ORIGIN ?? "https://app.simline.dev").replace(/\/$/, ""),
        apiOrigin: (env.API_ORIGIN ?? "https://api.simline.dev").replace(/\/$/, ""),
        from: env.NOTIFY_FROM ?? env.EMAIL_FROM,
        secret:
          env.SESSION_SECRET && env.SESSION_SECRET.length >= 32
            ? Effect.succeed(env.SESSION_SECRET)
            : Effect.fail(new ConfigMissing({ name: "SESSION_SECRET" }))
      })
    )

  /** Tests. */
  static readonly layerTest = Layer.succeed(
    NotificationsConfig,
    NotificationsConfig.of({
      appUrl: "https://app.simline.test",
      apiOrigin: "https://api.simline.test",
      from: "Simline <notify@example.com>",
      secret: Effect.succeed("test-notifications-secret-0123456789abcdef")
    })
  )
}
