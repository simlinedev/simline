/**
 * REST API v1 core: `/v1/keys`, `/v1/messages`, `/v1/conversations`,
 * `/v1/openapi.json`. `index.ts` calls `handleApiRequest` after the auth routes.
 */
import { Effect } from "effect"
import { json } from "../auth/http.js"
import type { Env } from "../env.js"
import { createKey, listKeys, revokeKey } from "../keys/routes.js"
import {
  createMessage,
  getConversation,
  getMessage,
  listConversations,
  listMessages,
  markConversationRead
} from "../messages/routes.js"
import { webhookRoutes } from "../webhooks/routes.js"
import { apiErrorResponse } from "./errors.js"
import { apiLayer } from "./layer.js"
import { openApiSpec } from "./openapi.js"
import type { Handler } from "./types.js"

export interface ApiRoute {
  readonly method: "GET" | "POST" | "PATCH" | "DELETE"
  /** OpenAPI-style template, e.g. `/v1/messages/{id}`. */
  readonly path: string
  readonly handler: Handler
}

const openApi: Handler = (request) =>
  Effect.succeed(json(openApiSpec(new URL(request.url).origin), { headers: { "Access-Control-Allow-Origin": "*" } }))

export const apiRoutes: ReadonlyArray<ApiRoute> = [
  { method: "POST", path: "/v1/keys", handler: createKey },
  { method: "GET", path: "/v1/keys", handler: listKeys },
  { method: "DELETE", path: "/v1/keys/{id}", handler: revokeKey },
  { method: "POST", path: "/v1/messages", handler: createMessage },
  { method: "GET", path: "/v1/messages", handler: listMessages },
  { method: "GET", path: "/v1/messages/{id}", handler: getMessage },
  { method: "GET", path: "/v1/conversations", handler: listConversations },
  { method: "GET", path: "/v1/conversations/{contact}", handler: getConversation },
  { method: "POST", path: "/v1/conversations/{contact}/read", handler: markConversationRead },
  { method: "GET", path: "/v1/openapi.json", handler: openApi },
  // /v1/webhooks*, /v1/webhook-deliveries/*
  ...webhookRoutes
]

const compiled = apiRoutes.map((route) => ({
  ...route,
  pattern: new RegExp(`^${route.path.replace(/\{[^}]+\}/g, "([^/]+)")}$`)
}))

/** The route for this request: a handler, 405 when only the method is wrong, or null. */
export const matchApiRoute = (
  method: string,
  pathname: string
): { readonly handler: Handler; readonly params: ReadonlyArray<string> } | "method-not-allowed" | null => {
  let pathMatched = false
  for (const route of compiled) {
    const match = route.pattern.exec(pathname)
    if (!match) continue
    if (route.method === method) return { handler: route.handler, params: match.slice(1) }
    pathMatched = true
  }
  return pathMatched ? "method-not-allowed" : null
}

/** The dashboard (APP_ORIGIN) calls these with its session cookie. Also used by `/v1/agents`. */
export const corsHeaders = (request: Request, env: Env): Record<string, string> => {
  const origin = request.headers.get("Origin")
  const allowed = new URL(env.APP_ORIGIN ?? "https://app.simline.dev").origin
  if (origin !== allowed) return {}
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, Idempotency-Key, Simline-Workspace",
    "Access-Control-Max-Age": "600",
    Vary: "Origin"
  }
}

/** Handles the REST API v1 routes; null for anything else. */
export const handleApiRequest = async (request: Request, env: Env, ctx?: ExecutionContext): Promise<Response | null> => {
  const url = new URL(request.url)
  const cors = corsHeaders(request, env)
  if (request.method === "OPTIONS" && matchApiRoute("GET", url.pathname) !== null) {
    return new Response(null, { status: 204, headers: cors })
  }
  const route = matchApiRoute(request.method, url.pathname)
  if (route === null) return null
  const response =
    route === "method-not-allowed"
      ? json({ error: "method_not_allowed", message: "Method not allowed" }, { status: 405 })
      : await Effect.runPromise(
          route.handler(request, route.params).pipe(
            Effect.catch((error) => Effect.succeed(apiErrorResponse(error))),
            Effect.catchDefect((defect) =>
              Effect.sync(() => {
                console.error("api route defect", defect)
                return json({ error: "internal", message: "Internal error" }, { status: 500 })
              })
            ),
            Effect.provide(apiLayer(env, ctx ? (p) => ctx.waitUntil(p) : undefined))
          )
        )
  for (const [k, v] of Object.entries(cors)) response.headers.set(k, v)
  return response
}
