/**
 * Telegram: `/v1/telegram/*` for the dashboard and the bot's webhook
 * `POST /telegram/webhook/{connectionId}`. `index.ts` calls `handleTelegramRequest`.
 */
import { Effect } from "effect"
import { json } from "../auth/http.js"
import type { Env } from "../env.js"
import { apiErrorResponse } from "../http/errors.js"
import { corsHeaders } from "../http/router.js"
import { telegramLayer } from "./layer.js"
import { connect, createLinkCode, disconnect, getTelegram, patchSettings, removeChat, type TelegramHandler, type TelegramUnavailable } from "./routes.js"
import { acceptUpdate, processUpdate, SECRET_HEADER } from "./webhook.js"
import type { ApiError } from "../http/errors.js"

interface Route {
  readonly method: "GET" | "POST" | "PATCH" | "DELETE"
  readonly path: string
  readonly handler: TelegramHandler
}

export const telegramRoutes: ReadonlyArray<Route> = [
  { method: "GET", path: "/v1/telegram", handler: getTelegram },
  { method: "POST", path: "/v1/telegram/connection", handler: connect },
  { method: "DELETE", path: "/v1/telegram/connection", handler: disconnect },
  { method: "PATCH", path: "/v1/telegram/settings", handler: patchSettings },
  { method: "POST", path: "/v1/telegram/link-codes", handler: createLinkCode },
  { method: "DELETE", path: "/v1/telegram/chats/{id}", handler: removeChat }
]

const compiled = telegramRoutes.map((route) => ({
  ...route,
  pattern: new RegExp(`^${route.path.replace(/\{[^}]+\}/g, "([^/]+)")}$`)
}))

const match = (method: string, pathname: string) => {
  let pathMatched = false
  for (const route of compiled) {
    const m = route.pattern.exec(pathname)
    if (!m) continue
    if (route.method === method) return { handler: route.handler, params: m.slice(1) }
    pathMatched = true
  }
  return pathMatched ? ("method-not-allowed" as const) : null
}

const errorResponse = (error: ApiError | TelegramUnavailable): Response =>
  error._tag === "TelegramUnavailable"
    ? json({ error: "telegram_unavailable", message: error.detail }, { status: 502 })
    : apiErrorResponse(error)

const internal = (what: string) => (defect: unknown) =>
  Effect.sync(() => {
    console.error(`telegram ${what} defect`, defect)
    return json({ error: "internal", message: "Internal error" }, { status: 500 })
  })

const WEBHOOK_PATH = /^\/telegram\/webhook\/(tgc_[A-Za-z0-9_-]{1,64})$/

/**
 * The bot's webhook. Answers as soon as the update is authenticated and recorded; the work
 * (sending SMS, editing messages, deciding approvals) continues in `waitUntil`, so Telegram
 * never times out and redelivers.
 */
const handleWebhook = async (request: Request, env: Env, ctx: ExecutionContext, connectionId: string): Promise<Response> => {
  if (request.method !== "POST") return json({ error: "method_not_allowed", message: "Method not allowed" }, { status: 405 })
  const body: unknown = await request.json().catch(() => null)
  return Effect.runPromise(
    acceptUpdate(connectionId, request.headers.get(SECRET_HEADER), body).pipe(
      Effect.map((accepted) => {
        switch (accepted._tag) {
          case "not_found":
            return json({ error: "not_found", message: "Unknown bot" }, { status: 404 })
          case "unauthorized":
            return json({ error: "unauthorized", message: "Bad secret token" }, { status: 401 })
          case "ack":
            return json({ ok: true })
          case "process":
            ctx.waitUntil(
              Effect.runPromise(
                processUpdate(accepted.connection, accepted.update).pipe(
                  Effect.catch((e) => Effect.logError("telegram update failed", e)),
                  Effect.catchDefect((d) => Effect.logError("telegram update defect", d)),
                  Effect.provide(telegramLayer(env))
                )
              )
            )
            return json({ ok: true })
        }
      }),
      // D1 down: a 5xx makes Telegram redeliver later, which is what we want.
      Effect.catch(() => Effect.succeed(json({ error: "unavailable", message: "Try again" }, { status: 503 }))),
      Effect.catchDefect(internal("webhook")),
      Effect.provide(telegramLayer(env))
    )
  )
}

/** Handles `/v1/telegram*` and `/telegram/webhook/*`; null for anything else. */
export const handleTelegramRequest = async (request: Request, env: Env, ctx: ExecutionContext): Promise<Response | null> => {
  const url = new URL(request.url)
  const hook = WEBHOOK_PATH.exec(url.pathname)
  if (hook) return handleWebhook(request, env, ctx, hook[1] ?? "")
  if (url.pathname !== "/v1/telegram" && !url.pathname.startsWith("/v1/telegram/")) return null
  const cors = corsHeaders(request, env)
  if (request.method === "OPTIONS" && match("OPTIONS", url.pathname) !== null) {
    return new Response(null, { status: 204, headers: cors })
  }
  const route = match(request.method, url.pathname)
  if (route === null) return null
  const response =
    route === "method-not-allowed"
      ? json({ error: "method_not_allowed", message: "Method not allowed" }, { status: 405 })
      : await Effect.runPromise(
          route.handler(request, route.params).pipe(
            Effect.catch((error) => Effect.succeed(errorResponse(error))),
            Effect.catchDefect(internal("route")),
            Effect.provide(telegramLayer(env))
          )
        )
  for (const [k, v] of Object.entries(cors)) response.headers.set(k, v)
  return response
}
