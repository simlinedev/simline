/**
 * Accounts, workspaces, pairing and device tokens.
 *
 * `index.ts` calls `handleAuthRequest` for the routes below and `resolveDeviceId` before
 * handing a phone's WebSocket to its `DeviceSession`.
 */
import { Effect, Layer } from "effect"
import type { Env } from "../env.js"
import { NotificationsConfig } from "../notifications/config.js"
import { policyLayer } from "../policy/layer.js"
import { AccountsRepo } from "./AccountsRepo.js"
import { AuthConfig, DeviceSockets } from "./AuthConfig.js"
import { Db } from "./Db.js"
import { DevicesRepo } from "./DevicesRepo.js"
import { errorResponse, json } from "./http.js"
import { EmailSender } from "./providers/EmailSender.js"
import { OAuth } from "./providers/OAuth.js"
import { Turnstile } from "./providers/Turnstile.js"
import { RateLimiter } from "./RateLimiter.js"
import { type AuthServices, authenticateDevice, matchRoute } from "./routes.js"
import { WorkspacesRepo } from "./WorkspacesRepo.js"

export { DEV_DEVICE_ID } from "./dev.js"

/**
 * External providers. Production always uses the real ones (and fails closed with a 500 if
 * a secret is missing). `test` uses fakes; `development` uses the real provider when its
 * secrets are set, otherwise the fake.
 */
const providerMode = (env: Env) =>
  env.ENVIRONMENT === "test" ? "test" : env.ENVIRONMENT === "development" ? "development" : "production"

/**
 * The `EmailSender` for this environment (also used by webhooks for owner notices). The EMAIL
 * binding exists in every environment (wrangler.jsonc), so it is only used in production;
 * development logs emails unless a Resend key is set.
 */
export const emailSenderLayer = (env: Env): Layer.Layer<EmailSender> => {
  const mode = providerMode(env)
  return mode === "production" && env.EMAIL
    ? EmailSender.layerCloudflare({ binding: env.EMAIL, from: env.EMAIL_FROM })
    : mode === "test" || (mode === "development" && !env.RESEND_API_KEY)
      ? EmailSender.layerLog
      : EmailSender.layerResend({ apiKey: env.RESEND_API_KEY, from: env.EMAIL_FROM })
}

/**
 * Turnstile guards the email form when it's set up: `TURNSTILE_SECRET_KEY` (secret) or
 * `TURNSTILE_SITE_KEY` (public var) is set. With the site key alone it fails closed. Neither = no
 * bot check (servers without Turnstile).
 */
export const turnstileEnabled = (env: Env): boolean => !!(env.TURNSTILE_SECRET_KEY || env.TURNSTILE_SITE_KEY)

/** Whether email sign-in can send its link in production (EMAIL binding or a Resend key). */
const emailConfigured = (env: Env): boolean => !!(env.EMAIL || env.RESEND_API_KEY)

const providersLayer = (env: Env) => {
  const mode = providerMode(env)
  const fake = (configured: boolean) => mode === "test" || (mode === "development" && !configured)
  return Layer.mergeAll(
    emailSenderLayer(env),
    fake(!!env.TURNSTILE_SECRET_KEY)
      ? Turnstile.layerTest
      : turnstileEnabled(env)
        ? Turnstile.layerCloudflare(env.TURNSTILE_SECRET_KEY)
        : Turnstile.layerOff,
    fake(!!(env.GOOGLE_CLIENT_ID || env.GITHUB_CLIENT_ID))
      ? OAuth.layerTest
      : OAuth.layerLive({
          google: { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET },
          github: { clientId: env.GITHUB_CLIENT_ID, clientSecret: env.GITHUB_CLIENT_SECRET }
        })
  )
}

/** Every service the auth routes need, built from the Worker's bindings. */
export const authLayer = (env: Env): Layer.Layer<AuthServices> =>
  Layer.mergeAll(
    Layer.mergeAll(AccountsRepo.layer, WorkspacesRepo.layer, DevicesRepo.layer, RateLimiter.layer, policyLayer(env)).pipe(
      Layer.provideMerge(Db.layer(env.DB))
    ),
    AuthConfig.layer(env),
    DeviceSockets.layer(env.DEVICE_SESSION),
    providersLayer(env),
    NotificationsConfig.layer(env)
  )

const run = (program: Effect.Effect<Response, never, AuthServices>, env: Env) =>
  Effect.runPromise(program.pipe(Effect.provide(authLayer(env))))

export const corsHeaders = (request: Request, env: Env): Record<string, string> => {
  const origin = request.headers.get("Origin")
  const allowed = new URL(env.APP_ORIGIN ?? "https://app.simline.dev").origin
  if (origin !== allowed) return {}
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "600",
    Vary: "Origin"
  }
}

/**
 * `GET /v1/auth/options`: which sign-in methods this server offers, for the sign-in page.
 * `turnstileSiteKey` is null when the page should use its built-in key (or none).
 */
export const signInOptions = (env: Env) => {
  const configured = providerMode(env) !== "production"
  return {
    email: configured || emailConfigured(env),
    google: configured || !!env.GOOGLE_CLIENT_ID,
    github: configured || !!env.GITHUB_CLIENT_ID,
    turnstile: providerMode(env) === "production" ? turnstileEnabled(env) : true,
    turnstileSiteKey: env.TURNSTILE_SITE_KEY ?? null
  }
}

/** Handles auth, workspace, pairing and device-management routes; null for anything else. */
export const handleAuthRequest = async (request: Request, env: Env): Promise<Response | null> => {
  const url = new URL(request.url)
  if (url.pathname === "/v1/auth/options" && request.method === "GET") {
    return json(signInOptions(env), { headers: { ...corsHeaders(request, env), "Cache-Control": "no-store" } })
  }
  const cors = corsHeaders(request, env)
  if (request.method === "OPTIONS" && matchRoute("POST", url.pathname) !== null) {
    return new Response(null, { status: 204, headers: cors })
  }
  const route = matchRoute(request.method, url.pathname)
  if (route === null) return null
  const response =
    route === "method-not-allowed"
      ? json({ error: "method_not_allowed", message: "Method not allowed" }, { status: 405 })
      : await run(
          route.handler(request, route.params).pipe(
            Effect.catch((error) => Effect.succeed(errorResponse(error))),
            Effect.catchDefect((defect) =>
              Effect.sync(() => {
                console.error("auth route defect", defect)
                return json({ error: "internal", message: "Internal error" }, { status: 500 })
              })
            )
          ),
          env
        )
  for (const [k, v] of Object.entries(cors)) response.headers.set(k, v)
  return response
}

/**
 * The device behind `Authorization: Bearer sdt_…`, or the error response to send: 401 for a
 * missing/unknown/revoked token (the app then returns to pairing), 503 when D1 is
 * unavailable — never 401 for that, or a blip would unpair every phone.
 */
export const authorizeDevice = (request: Request, env: Env): Promise<{ readonly deviceId: string } | Response> =>
  Effect.runPromise(
    authenticateDevice(request.headers.get("Authorization")).pipe(
      Effect.map((deviceId): { readonly deviceId: string } | Response => ({ deviceId })),
      Effect.catchTag("Unauthorized", (e) => Effect.succeed(errorResponse(e))),
      Effect.catchTag("DbError", (e) =>
        Effect.sync(() => {
          console.error("device token lookup failed", e.cause)
          return json({ error: "unavailable", message: "Try again shortly" }, { status: 503, headers: { "Retry-After": "5" } })
        })
      ),
      Effect.provide(Layer.mergeAll(DevicesRepo.layer.pipe(Layer.provide(Db.layer(env.DB))), AuthConfig.layer(env)))
    )
  )
