import { Context, Effect, Layer, Schema } from "effect"
import { ConfigMissing, type ProviderError } from "../errors.js"
import { fetchJson } from "./http.js"

/**
 * The token Cloudflare's Turnstile *test* site keys produce. The test layer accepts only
 * this, so the dashboard can run locally with sitekey `1x00000000000000000000AA`.
 */
export const TURNSTILE_TEST_TOKEN = "XXXX.DUMMY.TOKEN.XXXX"

const SiteverifyResponse = Schema.Struct({ success: Schema.Boolean })

/** Verifies Turnstile tokens from the email sign-in form. */
export class Turnstile extends Context.Service<
  Turnstile,
  { verify(token: string, remoteIp: string | null): Effect.Effect<boolean, ProviderError | ConfigMissing> }
>()("simline/api/auth/Turnstile") {
  /** Cloudflare siteverify. Needs `TURNSTILE_SECRET_KEY`; fails closed without it. */
  static readonly layerCloudflare = (secretKey: string | undefined) =>
    Layer.succeed(
      Turnstile,
      Turnstile.of({
        verify: Effect.fn("Turnstile.verify")(function* (token: string, remoteIp: string | null) {
          if (!secretKey) return yield* new ConfigMissing({ name: "TURNSTILE_SECRET_KEY" })
          const form = new FormData()
          form.set("secret", secretKey)
          form.set("response", token)
          if (remoteIp) form.set("remoteip", remoteIp)
          const result = yield* fetchJson("turnstile", SiteverifyResponse, "https://challenges.cloudflare.com/turnstile/v0/siteverify", {
            method: "POST",
            body: form
          })
          return result.success
        })
      })
    )

  /** No bot check: every token passes (Turnstile isn't set up on this server). */
  static readonly layerOff = Layer.succeed(Turnstile, Turnstile.of({ verify: () => Effect.succeed(true) }))

  static readonly layerTest = Layer.succeed(
    Turnstile,
    Turnstile.of({ verify: (token) => Effect.succeed(token === TURNSTILE_TEST_TOKEN) })
  )
}
