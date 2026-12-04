import { Effect, Option } from "effect"
import { AccountsRepo, SESSION_TTL_MS, type User } from "./AccountsRepo.js"
import { AuthConfig } from "./AuthConfig.js"
import { signValue, verifySignedValue } from "./crypto.js"
import { Forbidden, Unauthorized } from "./errors.js"
import { clearCookie, readCookie, setCookie } from "./http.js"

export const SESSION_COOKIE = "simline_session"

/**
 * Sessions are signed cookies: `<sessionId>.<HMAC(SESSION_SECRET, sessionId)>`. The signature
 * lets us reject forged cookies without a D1 read; the session row (keyed by SHA-256 of the
 * id) makes sign-out and account deletion revoke it server side.
 */
export const startSession = Effect.fn("session.start")(function* (userId: string) {
  const accounts = yield* AccountsRepo
  const secret = yield* (yield* AuthConfig).sessionSecret
  const sessionId = yield* accounts.createSession(userId)
  const cookie = yield* Effect.promise(() => signValue(secret, sessionId))
  return setCookie(SESSION_COOKIE, cookie, { maxAgeSeconds: SESSION_TTL_MS / 1000 })
})

const sessionIdFrom = Effect.fn("session.id")(function* (request: Request) {
  const raw = readCookie(request, SESSION_COOKIE)
  if (!raw) return Option.none<string>()
  const secret = yield* (yield* AuthConfig).sessionSecret
  return Option.fromNullishOr(yield* Effect.promise(() => verifySignedValue(secret, raw)))
})

/**
 * The signed-in user. Cookie-authenticated writes from a browser must come from an allowed
 * origin (CSRF defence on top of SameSite=Lax); requests without `Origin` (curl, the
 * phone, tests) are not browser cross-site requests.
 */
export const requireUser = Effect.fn("session.requireUser")(function* (request: Request) {
  const config = yield* AuthConfig
  const origin = request.headers.get("Origin")
  const apiOrigin = config.apiOrigin ?? new URL(request.url).origin
  if (request.method !== "GET" && origin !== null && origin !== apiOrigin && !config.allowedOrigins.includes(origin)) {
    return yield* new Forbidden({ reason: "cross-origin request" })
  }
  const sessionId = yield* sessionIdFrom(request)
  if (Option.isNone(sessionId)) return yield* new Unauthorized()
  const user = yield* (yield* AccountsRepo).findSessionUser(sessionId.value)
  if (Option.isNone(user)) return yield* new Unauthorized()
  return user.value satisfies User
})

export const endSession = Effect.fn("session.end")(function* (request: Request) {
  const sessionId = yield* sessionIdFrom(request)
  if (Option.isSome(sessionId)) yield* (yield* AccountsRepo).deleteSession(sessionId.value)
  return clearCookie(SESSION_COOKIE)
})
