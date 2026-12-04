/**
 * Notification and onboarding routes. `index.ts` calls `handleNotificationsRequest`.
 *
 * | Route | Auth | What |
 * |---|---|---|
 * | `GET /v1/onboarding?workspaceId=` | session | The checklist, derived from the workspace's data |
 * | `POST /v1/onboarding/dismiss`, `POST /v1/onboarding/reopen` | session | Hide / show it again (per user) |
 * | `GET/PATCH /v1/notifications/preferences` | session | Email categories on/off |
 * | `GET /v1/notifications/unsubscribe?t=` | signed token | Confirm page (mail scanners prefetch links, so GET changes nothing) |
 * | `POST /v1/notifications/unsubscribe?t=` | signed token | Unsubscribes. Also the RFC 8058 one-click target of `List-Unsubscribe-Post` |
 */
import { Effect, Layer, Option } from "effect"
import { AccountsRepo } from "../auth/AccountsRepo.js"
import { AuthConfig } from "../auth/AuthConfig.js"
import { Db } from "../auth/Db.js"
import { BadRequest, type HttpError } from "../auth/errors.js"
import { decodeJsonBody, errorResponse, json, noContent } from "../auth/http.js"
import { emailSenderLayer } from "../auth/index.js"
import type { EmailSender } from "../auth/providers/EmailSender.js"
import { requireUser } from "../auth/session.js"
import { WorkspacesRepo } from "../auth/WorkspacesRepo.js"
import type { Env } from "../env.js"
import { sessionWorkspace } from "../http/caller.js"
import { corsHeaders } from "../http/router.js"
import { NotificationsConfig } from "./config.js"
import { findRecipient, preferencesUrl } from "./notify.js"
import { onboardingState } from "./onboarding.js"
import { getSettings, PreferencesPatch, setOnboardingDismissed, unsubscribe, updatePreferences } from "./preferences.js"
import { escapeHtml } from "./render.js"
import { type UnsubscribeScope, verifyUnsubscribeToken } from "./token.js"

export type NotificationsServices = Db | AccountsRepo | WorkspacesRepo | AuthConfig | EmailSender | NotificationsConfig

type Handler = (request: Request) => Effect.Effect<Response, HttpError, NotificationsServices>

const NO_STORE = { headers: { "Cache-Control": "no-store" } }

const getOnboarding: Handler = Effect.fn("onboarding.get")(function* (request) {
  const user = yield* requireUser(request)
  const workspaceId = yield* sessionWorkspace(request, user.id)
  return json(yield* onboardingState(user.id, workspaceId), NO_STORE)
})

const dismissOnboarding = (dismissed: boolean): Handler =>
  Effect.fn("onboarding.dismiss")(function* (request) {
    const user = yield* requireUser(request)
    yield* setOnboardingDismissed(user.id, dismissed)
    return noContent()
  })

const getPreferences: Handler = Effect.fn("notifications.preferences.get")(function* (request) {
  const user = yield* requireUser(request)
  return json({ email: user.email, preferences: (yield* getSettings(user.id)).preferences }, NO_STORE)
})

const patchPreferences: Handler = Effect.fn("notifications.preferences.patch")(function* (request) {
  const user = yield* requireUser(request)
  const patch = yield* decodeJsonBody(request, PreferencesPatch)
  return json({ email: user.email, preferences: yield* updatePreferences(user.id, patch) }, NO_STORE)
})

// ── Unsubscribe ──────────────────────────────────────────────────────────────

const SCOPE_LABEL: Record<UnsubscribeScope, string> = {
  onboarding: "getting-started emails",
  phone_alerts: "phone alerts",
  usage: "usage warnings",
  weekly_summary: "the weekly summary",
  all: "all Simline emails"
}

const page = (status: number, title: string, body: string) =>
  new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${escapeHtml(title)} · Simline</title>
<style>
body{margin:0;background:#eef2f0;color:#0f1613;font:15px/1.6 Figtree,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:460px;margin:12vh auto 0;padding:32px;background:#fff;border-radius:12px}
.brand{color:#12513f;font-weight:700;font-size:18px;margin:0 0 20px}h1{font-size:20px;line-height:1.3;margin:0 0 8px}
p{margin:0 0 16px;color:#464e4a}button{font:inherit;font-weight:600;border:0;border-radius:8px;padding:10px 18px;cursor:pointer}
.primary{background:#12513f;color:#fff}.quiet{background:none;color:#12513f;padding:10px 0;text-decoration:underline}
a{color:#12513f}form{margin:0 0 8px}
@media (prefers-color-scheme:dark){body{background:#0b110e;color:#e7eeea}main{background:#121a16}p{color:#b0bbb5}.brand,a,.quiet{color:#8fd0b4}.primary{background:#1a6b54}}
</style>
<main><p class="brand">Simline</p>${body}</main></html>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } }
  )

const tokenFrom = (request: Request) => new URL(request.url).searchParams.get("t") ?? ""

const verify = Effect.fn("notifications.unsubscribe.verify")(function* (request: Request) {
  const secret = yield* (yield* NotificationsConfig).secret
  const claims = yield* Effect.promise(() => verifyUnsubscribeToken(secret, tokenFrom(request)))
  if (claims === null) return Option.none()
  const user = yield* findRecipient(claims.userId)
  return Option.map(user, (u) => ({ ...claims, email: u.email }))
})

const invalidLink = (appUrl: string) =>
  page(
    400,
    "Link not valid",
    `<h1>This link doesn't work</h1><p>It may be incomplete, or the account no longer exists. You can change which emails you get in your <a href="${escapeHtml(preferencesUrl(appUrl))}">email preferences</a>.</p>`
  )

const unsubscribePage: Handler = Effect.fn("notifications.unsubscribe.page")(function* (request) {
  const { appUrl } = yield* NotificationsConfig
  const claims = yield* verify(request)
  if (Option.isNone(claims)) return invalidLink(appUrl)
  const action = escapeHtml(`/v1/notifications/unsubscribe?t=${encodeURIComponent(tokenFrom(request))}`)
  const { scope, email } = claims.value
  return page(
    200,
    "Unsubscribe",
    `<h1>Unsubscribe from ${escapeHtml(SCOPE_LABEL[scope])}?</h1>
<p>${escapeHtml(email)} won't get ${escapeHtml(SCOPE_LABEL[scope])} anymore. Sign-in links and notices about your account still arrive.</p>
<form method="post" action="${action}"><button class="primary" type="submit">Unsubscribe</button></form>
${scope === "all" ? "" : `<form method="post" action="${action}"><input type="hidden" name="scope" value="all"><button class="quiet" type="submit">Unsubscribe from all Simline emails</button></form>`}
<p><a href="${escapeHtml(preferencesUrl(appUrl))}">Choose which emails you get</a></p>`
  )
})

const unsubscribeAction: Handler = Effect.fn("notifications.unsubscribe.apply")(function* (request) {
  const { appUrl } = yield* NotificationsConfig
  const claims = yield* verify(request)
  if (Option.isNone(claims)) return invalidLink(appUrl)
  // One-click (RFC 8058) posts `List-Unsubscribe=One-Click`; our own page may ask for `scope=all`.
  const form = yield* Effect.tryPromise({ try: () => request.formData(), catch: () => new BadRequest({ reason: "expected a form" }) }).pipe(
    Effect.orElseSucceed(() => null)
  )
  const scope: UnsubscribeScope = form?.get("scope") === "all" ? "all" : claims.value.scope
  yield* unsubscribe(claims.value.userId, scope)
  return page(
    200,
    "Unsubscribed",
    `<h1>You're unsubscribed</h1><p>${escapeHtml(claims.value.email)} won't get ${escapeHtml(SCOPE_LABEL[scope])} anymore.</p>
<p>Changed your mind? Turn them back on in your <a href="${escapeHtml(preferencesUrl(appUrl))}">email preferences</a>.</p>`
  )
})

// ── Routing ──────────────────────────────────────────────────────────────────

const routes: ReadonlyArray<readonly [method: string, path: string, handler: Handler]> = [
  ["GET", "/v1/onboarding", getOnboarding],
  ["POST", "/v1/onboarding/dismiss", dismissOnboarding(true)],
  ["POST", "/v1/onboarding/reopen", dismissOnboarding(false)],
  ["GET", "/v1/notifications/preferences", getPreferences],
  ["PATCH", "/v1/notifications/preferences", patchPreferences],
  ["GET", "/v1/notifications/unsubscribe", unsubscribePage],
  ["POST", "/v1/notifications/unsubscribe", unsubscribeAction]
]

export const notificationsLayer = (env: Env): Layer.Layer<NotificationsServices> =>
  Layer.mergeAll(
    Layer.mergeAll(AccountsRepo.layer, WorkspacesRepo.layer).pipe(Layer.provideMerge(Db.layer(env.DB))),
    AuthConfig.layer(env),
    emailSenderLayer(env),
    NotificationsConfig.layer(env)
  )

/** Handles the routes above; null for anything else. */
export const handleNotificationsRequest = async (request: Request, env: Env): Promise<Response | null> => {
  const url = new URL(request.url)
  const matching = routes.filter(([, path]) => path === url.pathname)
  if (matching.length === 0) return null
  const isUnsubscribe = url.pathname === "/v1/notifications/unsubscribe"
  const cors = isUnsubscribe ? {} : corsHeaders(request, env)
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors })
  const route = matching.find(([method]) => method === request.method)
  const response =
    route === undefined
      ? json({ error: "method_not_allowed", message: "Method not allowed" }, { status: 405 })
      : await Effect.runPromise(
          route[2](request).pipe(
            Effect.catch((error) => Effect.succeed(errorResponse(error))),
            Effect.catchDefect((defect) =>
              Effect.sync(() => {
                console.error("notifications route defect", defect)
                return json({ error: "internal", message: "Internal error" }, { status: 500 })
              })
            ),
            Effect.provide(notificationsLayer(env))
          )
        )
  for (const [k, v] of Object.entries(cors)) response.headers.set(k, v)
  return response
}
