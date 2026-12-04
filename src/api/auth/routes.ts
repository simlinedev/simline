import { PairingClaimRequest, PairingClaimResponse, pairingLink } from "../../protocol/index.js"
import { Effect, Option, Schema } from "effect"
import type { NotificationsConfig } from "../notifications/config.js"
import { sendWelcome } from "../notifications/triggers.js"
import { WorkspacePolicy } from "../policy/WorkspacePolicy.js"
import { AccountsRepo, type OAuthProviderName } from "./AccountsRepo.js"
import { AuthConfig, DeviceSockets } from "./AuthConfig.js"
import { randomToken, sha256Base64Url, signValue, verifySignedValue } from "./crypto.js"
import { DEV_DEVICE_ID, DEV_DEVICE_TOKEN, DEV_PAIRING_CODE } from "./dev.js"
import type { Db } from "./Db.js"
import { DevicesRepo } from "./DevicesRepo.js"
import { BadRequest, Forbidden, type HttpError, NotFound, Unauthorized } from "./errors.js"
import { clearCookie, clientIp, decodeJsonBody, json, noContent, readCookie, redirect, setCookie } from "./http.js"
import { EmailSender } from "./providers/EmailSender.js"
import { OAuth } from "./providers/OAuth.js"
import { Turnstile } from "./providers/Turnstile.js"
import { EMAIL_SIGN_IN_LIMIT, PAIRING_CLAIM_LIMIT, RateLimiter } from "./RateLimiter.js"
import { endSession, requireUser, startSession } from "./session.js"
import { Role, WorkspacesRepo } from "./WorkspacesRepo.js"

export type AuthServices =
  | Db
  | AccountsRepo
  | WorkspacesRepo
  | DevicesRepo
  | RateLimiter
  | AuthConfig
  | DeviceSockets
  | EmailSender
  | Turnstile
  | OAuth
  /** Checks on sign-up, workspaces, members, pairing and deletion. */
  | WorkspacePolicy
  /** The welcome email after the first sign-in. */
  | NotificationsConfig

type Handler = (request: Request, params: ReadonlyArray<string>) => Effect.Effect<Response, HttpError, AuthServices>

/** QR payload for a pairing code (docs/protocol.md "Pairing"). */
export const pairingQrPayload = (code: string) => `https://simline.dev/pair/${code}`

/** The QR payload this server hands out: with its own origin when `PAIRING_QR` is "server". */
const qrPayloadFor = (request: Request, code: string) =>
  Effect.gen(function* () {
    const config = yield* AuthConfig
    if (!config.pairingQrWithServer) return pairingQrPayload(code)
    return pairingLink(code, yield* apiOrigin(request))
  })

const OAUTH_COOKIE = "simline_oauth"
const OAUTH_COOKIE_PATH = "/v1/auth/oauth"

// ── Request bodies ───────────────────────────────────────────────────────────

const Email = Schema.String.pipe(Schema.check(Schema.isPattern(/^[^\s@]+@[^\s@]+\.[^\s@]+$/), Schema.isMaxLength(254)))
const Name = Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(100)))

const EmailSignInBody = Schema.Struct({ email: Email, turnstileToken: Schema.String })
const MagicLinkBody = Schema.Struct({ token: Schema.String.pipe(Schema.check(Schema.isMinLength(16))) })
const CreateWorkspaceBody = Schema.Struct({ name: Name })
const AddMemberBody = Schema.Struct({ email: Email, role: Role })
const CreatePairingCodeBody = Schema.Struct({ workspaceId: Schema.optionalKey(Schema.String) })
const FcmTokenBody = Schema.Struct({ fcmToken: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(4096))) })

// ── Helpers ──────────────────────────────────────────────────────────────────

const apiOrigin = (request: Request) =>
  AuthConfig.use((config) => Effect.succeed(config.apiOrigin ?? new URL(request.url).origin))

/** The caller's role in a workspace; non-members get 404 so ids can't be probed. */
const requireMembership = Effect.fn("requireMembership")(function* (workspaceId: string, userId: string, needed?: "owner") {
  const role = yield* (yield* WorkspacesRepo).roleOf(workspaceId, userId)
  if (Option.isNone(role)) return yield* new NotFound({ what: "workspace" })
  if (needed === "owner" && role.value !== "owner") return yield* new Forbidden({ reason: "owner role required" })
  return role.value
})

/** Device id for a `Bearer sdt_…` header. The dev token only works in development. */
export const authenticateDevice = Effect.fn("authenticateDevice")(function* (authorization: string | null) {
  const token = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length).trim() : null
  if (!token) return yield* new Unauthorized()
  if (token === DEV_DEVICE_TOKEN) {
    if ((yield* AuthConfig).isDevelopment) return DEV_DEVICE_ID
    return yield* new Unauthorized()
  }
  const deviceId = yield* (yield* DevicesRepo).resolveToken(token)
  if (Option.isNone(deviceId)) return yield* new Unauthorized()
  return deviceId.value
})

const signInRedirect = Effect.fn("signInRedirect")(function* (userId: string, extraHeaders: Array<[string, string]> = []) {
  const cookie = yield* startSession(userId)
  // Welcome email: only for an account created moments ago, once. Never blocks sign-in.
  yield* sendWelcome(userId).pipe(
    Effect.catch((e) => Effect.logWarning("welcome email failed", e._tag)),
    Effect.catchDefect((d) => Effect.logWarning("welcome email defect", d))
  )
  return redirect((yield* AuthConfig).appUrl, [cookie, ...extraHeaders], 303)
})

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c)

// ── Sign in: email magic link ───────────────────────────────────────────────

const emailSignIn: Handler = Effect.fn("auth.emailSignIn")(function* (request) {
  const body = yield* decodeJsonBody(request, EmailSignInBody)
  const ip = clientIp(request)
  yield* (yield* RateLimiter).hit(EMAIL_SIGN_IN_LIMIT, ip ?? "unknown")
  if (!(yield* (yield* Turnstile).verify(body.turnstileToken, ip))) {
    return yield* new BadRequest({ reason: "turnstile verification failed" })
  }
  yield* (yield* WorkspacePolicy).beforeSignUp(body.email)
  const token = yield* (yield* AccountsRepo).createMagicLink(body.email)
  const link = `${yield* apiOrigin(request)}/v1/auth/email/verify?token=${encodeURIComponent(token)}`
  yield* (yield* EmailSender).send({
    to: body.email,
    subject: "Sign in to Simline",
    text: `Sign in to Simline: ${link}\n\nThis link works once and expires in 15 minutes. If you didn't ask for it, ignore this email.`,
    html: `<p><a href="${escapeHtml(link)}">Sign in to Simline</a></p><p>This link works once and expires in 15 minutes. If you didn't ask for it, ignore this email.</p>`
  })
  // Same answer whether or not the address has an account.
  return json({ ok: true }, { status: 202 })
})

/**
 * GET only renders a confirm button. Mail scanners prefetch links; consuming the token on
 * GET would burn it before the person clicks (the "stuck verification" failure mode).
 */
const magicLinkPage: Handler = (request) => {
  const token = new URL(request.url).searchParams.get("token") ?? ""
  return Effect.succeed(
    new Response(
      `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Sign in to Simline</title>
<form method="post" action="/v1/auth/email/verify"><input type="hidden" name="token" value="${escapeHtml(token)}">
<button type="submit">Continue to Simline</button></form>`,
      { headers: { "Content-Type": "text/html; charset=utf-8", "Referrer-Policy": "no-referrer", "Cache-Control": "no-store" } }
    )
  )
}

const magicLinkVerify: Handler = Effect.fn("auth.magicLinkVerify")(function* (request) {
  const isJson = request.headers.get("Content-Type")?.includes("application/json") ?? false
  const body = isJson
    ? yield* decodeJsonBody(request, MagicLinkBody)
    : yield* Effect.tryPromise({ try: () => request.formData(), catch: () => new BadRequest({ reason: "expected a form" }) }).pipe(
        Effect.flatMap((form) =>
          Schema.decodeUnknownEffect(MagicLinkBody)({ token: form.get("token") }).pipe(
            Effect.mapError((e) => new BadRequest({ reason: e.message }))
          )
        )
      )
  const accounts = yield* AccountsRepo
  const email = yield* accounts.consumeMagicLink(body.token)
  if (Option.isNone(email)) return yield* new BadRequest({ reason: "sign-in link is invalid, used or expired" })
  const user = yield* accounts.findOrCreateUser(email.value, null)
  yield* (yield* WorkspacePolicy).afterSignIn(user.id, clientIp(request))
  return yield* signInRedirect(user.id)
})

// ── Sign in: Google / GitHub ────────────────────────────────────────────────

const parseProvider = (value: string | undefined): Effect.Effect<OAuthProviderName, NotFound> =>
  value === "google" || value === "github" ? Effect.succeed(value) : Effect.fail(new NotFound({ what: "provider" }))

const oauthStart: Handler = Effect.fn("auth.oauthStart")(function* (request, params) {
  const provider = yield* parseProvider(params[0])
  const secret = yield* (yield* AuthConfig).sessionSecret
  const state = randomToken(16)
  const verifier = randomToken(32)
  const url = yield* (yield* OAuth).authorizeUrl(provider, {
    state,
    redirectUri: `${yield* apiOrigin(request)}/v1/auth/oauth/${provider}/callback`,
    codeChallenge: yield* Effect.promise(() => sha256Base64Url(verifier))
  })
  const cookie = yield* Effect.promise(() => signValue(secret, `${provider}~${state}~${verifier}`))
  return redirect(url, [setCookie(OAUTH_COOKIE, cookie, { maxAgeSeconds: 600, path: OAUTH_COOKIE_PATH })])
})

const oauthCallback: Handler = Effect.fn("auth.oauthCallback")(function* (request, params) {
  const provider = yield* parseProvider(params[0])
  const url = new URL(request.url)
  const code = url.searchParams.get("code")
  const state = url.searchParams.get("state")
  const secret = yield* (yield* AuthConfig).sessionSecret
  const raw = readCookie(request, OAUTH_COOKIE)
  const stored = raw ? yield* Effect.promise(() => verifySignedValue(secret, raw)) : null
  const [storedProvider, storedState, verifier] = stored?.split("~") ?? []
  if (!code || !state || storedProvider !== provider || storedState !== state || !verifier) {
    return yield* new BadRequest({ reason: "sign-in expired, please try again" })
  }
  const profile = yield* (yield* OAuth).exchange(provider, {
    code,
    redirectUri: `${yield* apiOrigin(request)}/v1/auth/oauth/${provider}/callback`,
    codeVerifier: verifier
  })
  const accounts = yield* AccountsRepo
  const linked = yield* accounts.findUserByOAuth(provider, profile.accountId)
  const policy = yield* WorkspacePolicy
  if (Option.isNone(linked)) yield* policy.beforeSignUp(profile.email)
  const user = Option.isSome(linked) ? linked.value : yield* accounts.findOrCreateUser(profile.email, profile.name)
  yield* policy.afterSignIn(user.id, clientIp(request))
  // Providers only hand us verified addresses, so linking by email is safe.
  yield* accounts.linkOAuth(provider, profile.accountId, user.id)
  return yield* signInRedirect(user.id, [clearCookie(OAUTH_COOKIE, OAUTH_COOKIE_PATH)])
})

// ── Session, account ────────────────────────────────────────────────────────

const signOut: Handler = (request) => endSession(request).pipe(Effect.map((cookie) => noContent([cookie])))

const me: Handler = Effect.fn("auth.me")(function* (request) {
  const user = yield* requireUser(request)
  const workspaces = yield* (yield* WorkspacesRepo).listForUser(user.id)
  return json({ user, workspaces })
})

/**
 * In-app account deletion. Removes the user and their workspaces' data. The workspace policy
 * runs first (`beforeDeleteWorkspaces`); if it refuses, nothing is deleted.
 */
const deleteAccount: Handler = Effect.fn("auth.deleteAccount")(function* (request) {
  const user = yield* requireUser(request)
  const accounts = yield* AccountsRepo
  yield* (yield* WorkspacePolicy).beforeDeleteWorkspaces(yield* accounts.soleOwnedWorkspaces(user.id))
  const deviceIds = yield* accounts.deleteAccount(user.id)
  const sockets = yield* DeviceSockets
  yield* Effect.forEach(deviceIds, (id) => sockets.disconnect(id), { discard: true })
  return noContent([clearCookie("simline_session")])
})

// ── Workspaces & members ────────────────────────────────────────────────────

const listWorkspaces: Handler = Effect.fn("workspaces.list")(function* (request) {
  const user = yield* requireUser(request)
  return json({ workspaces: yield* (yield* WorkspacesRepo).listForUser(user.id) })
})

const createWorkspace: Handler = Effect.fn("workspaces.create")(function* (request) {
  const user = yield* requireUser(request)
  const body = yield* decodeJsonBody(request, CreateWorkspaceBody)
  const policy = yield* WorkspacePolicy
  yield* policy.beforeCreateWorkspace(clientIp(request))
  const workspace = yield* (yield* WorkspacesRepo).create(user.id, body.name)
  yield* policy.afterCreateWorkspace(workspace.id, clientIp(request))
  return json(workspace, { status: 201 })
})

const listMembers: Handler = Effect.fn("members.list")(function* (request, [workspaceId = ""]) {
  const user = yield* requireUser(request)
  yield* requireMembership(workspaceId, user.id)
  return json({ members: yield* (yield* WorkspacesRepo).listMembers(workspaceId) })
})

/** Owners add people who already have an account (invitations by email are a later issue). */
const addMember: Handler = Effect.fn("members.add")(function* (request, [workspaceId = ""]) {
  const user = yield* requireUser(request)
  yield* requireMembership(workspaceId, user.id, "owner")
  const body = yield* decodeJsonBody(request, AddMemberBody)
  const target = yield* (yield* AccountsRepo).findUserByEmail(body.email)
  if (Option.isNone(target)) return yield* new NotFound({ what: "user" })
  yield* (yield* WorkspacePolicy).beforeAddMember(workspaceId, target.value.id)
  yield* (yield* WorkspacesRepo).upsertMember(workspaceId, target.value.id, body.role)
  return noContent()
})

const removeMember: Handler = Effect.fn("members.remove")(function* (request, [workspaceId = "", userId = ""]) {
  const user = yield* requireUser(request)
  const role = yield* requireMembership(workspaceId, user.id)
  if (userId !== user.id && role !== "owner") return yield* new Forbidden({ reason: "owner role required" })
  const workspaces = yield* WorkspacesRepo
  const targetRole = yield* workspaces.roleOf(workspaceId, userId)
  if (Option.isNone(targetRole)) return yield* new NotFound({ what: "member" })
  if (targetRole.value === "owner" && (yield* workspaces.ownerCount(workspaceId)) <= 1) {
    return yield* new BadRequest({ reason: "a workspace needs at least one owner" })
  }
  yield* workspaces.removeMember(workspaceId, userId)
  return noContent()
})

// ── Devices & pairing ───────────────────────────────────────────────────────

const createPairingCode: Handler = Effect.fn("pairing.createCode")(function* (request) {
  const user = yield* requireUser(request)
  const body = yield* decodeJsonBody(request, CreatePairingCodeBody)
  let workspaceId = body.workspaceId
  if (workspaceId === undefined) {
    const first = (yield* (yield* WorkspacesRepo).listForUser(user.id))[0]
    if (!first) return yield* new NotFound({ what: "workspace" })
    workspaceId = first.id
  }
  yield* requireMembership(workspaceId, user.id)
  yield* (yield* WorkspacePolicy).beforeCreatePairingCode(workspaceId)
  const { code, expiresAt } = yield* (yield* DevicesRepo).createPairingCode(workspaceId, user.id)
  const qrPayload = yield* qrPayloadFor(request, code)
  return json({ code, workspaceId, expiresAt: new Date(expiresAt).toISOString(), qrPayload }, { status: 201 })
})

const claimPairingCode: Handler = Effect.fn("pairing.claim")(function* (request) {
  yield* (yield* RateLimiter).hit(PAIRING_CLAIM_LIMIT, clientIp(request) ?? "unknown")
  const claim = yield* decodeJsonBody(request, PairingClaimRequest)
  if (claim.code === DEV_PAIRING_CODE && (yield* AuthConfig).isDevelopment) {
    return json({
      deviceId: DEV_DEVICE_ID,
      deviceToken: DEV_DEVICE_TOKEN,
      workspaceName: "Local development",
      deviceName: `${claim.device.manufacturer} ${claim.device.model}`
    } satisfies typeof PairingClaimResponse.Type)
  }
  yield* (yield* WorkspacePolicy).beforeClaimPairingCode(claim.code)
  const result = yield* (yield* DevicesRepo).claim(claim.code, claim.device)
  if (claim.device.fcmToken) yield* (yield* DeviceSockets).setFcmToken(result.deviceId, claim.device.fcmToken)
  return json(result satisfies typeof PairingClaimResponse.Type)
})

/** Unpair from the dashboard: revoke the token, then drop the live socket. */
const unpairDevice: Handler = Effect.fn("devices.unpair")(function* (request, [deviceId = ""]) {
  const user = yield* requireUser(request)
  const devices = yield* DevicesRepo
  const device = yield* devices.find(deviceId)
  if (Option.isNone(device) || device.value.revokedAt !== null) return yield* new NotFound({ what: "device" })
  yield* requireMembership(device.value.workspaceId, user.id).pipe(
    Effect.catchTag("NotFound", () => Effect.fail(new NotFound({ what: "device" })))
  )
  yield* devices.revoke(deviceId)
  const sockets = yield* DeviceSockets
  yield* sockets.setFcmToken(deviceId, null)
  yield* sockets.disconnect(deviceId)
  return noContent()
})

/** Called by the phone itself (device token) when FCM rotates its registration token. */
const rotateFcmToken: Handler = Effect.fn("devices.rotateFcmToken")(function* (request, [deviceId = ""]) {
  const authenticated = yield* authenticateDevice(request.headers.get("Authorization"))
  if (authenticated !== deviceId) return yield* new NotFound({ what: "device" })
  const body = yield* decodeJsonBody(request, FcmTokenBody)
  yield* (yield* DevicesRepo).setFcmToken(deviceId, body.fcmToken)
  yield* (yield* DeviceSockets).setFcmToken(deviceId, body.fcmToken)
  return noContent()
})

// ── Routing ─────────────────────────────────────────────────────────────────

const ID = "([A-Za-z0-9_-]+)"

const routes: ReadonlyArray<readonly [method: string, pattern: RegExp, handler: Handler]> = [
  ["POST", /^\/v1\/auth\/email$/, emailSignIn],
  ["GET", /^\/v1\/auth\/email\/verify$/, magicLinkPage],
  ["POST", /^\/v1\/auth\/email\/verify$/, magicLinkVerify],
  ["GET", new RegExp(`^/v1/auth/oauth/${ID}/start$`), oauthStart],
  ["GET", new RegExp(`^/v1/auth/oauth/${ID}/callback$`), oauthCallback],
  ["POST", /^\/v1\/auth\/sign-out$/, signOut],
  ["GET", /^\/v1\/auth\/me$/, me],
  ["DELETE", /^\/v1\/account$/, deleteAccount],
  ["GET", /^\/v1\/workspaces$/, listWorkspaces],
  ["POST", /^\/v1\/workspaces$/, createWorkspace],
  ["GET", new RegExp(`^/v1/workspaces/${ID}/members$`), listMembers],
  ["POST", new RegExp(`^/v1/workspaces/${ID}/members$`), addMember],
  ["DELETE", new RegExp(`^/v1/workspaces/${ID}/members/${ID}$`), removeMember],
  // GET /v1/workspaces/{id}/devices (with presence and SIMs) is served by src/devices.
  ["POST", /^\/v1\/pairing\/codes$/, createPairingCode],
  ["POST", /^\/v1\/pairing\/claim$/, claimPairingCode],
  ["DELETE", new RegExp(`^/v1/devices/${ID}$`), unpairDevice],
  ["POST", new RegExp(`^/v1/devices/${ID}/fcm-token$`), rotateFcmToken]
]

/** The route for this request: a handler, 405 when only the method is wrong, or null. */
export const matchRoute = (
  method: string,
  pathname: string
): { readonly handler: Handler; readonly params: ReadonlyArray<string> } | "method-not-allowed" | null => {
  let pathMatched = false
  for (const [m, pattern, handler] of routes) {
    const match = pattern.exec(pathname)
    if (!match) continue
    if (m === method) return { handler, params: match.slice(1) }
    pathMatched = true
  }
  return pathMatched ? "method-not-allowed" : null
}
