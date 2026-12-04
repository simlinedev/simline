/**
 * Agents and approvals: `/v1/agents*` and `/v1/approvals*` for the dashboard.
 * `index.ts` calls `handleAgentsRequest`; the MCP endpoint is `src/mcp`.
 */
import { Effect, Layer } from "effect"
import { json } from "../auth/http.js"
import type { Env } from "../env.js"
import { type ApiError, apiErrorResponse } from "../http/errors.js"
import { apiLayer } from "../http/layer.js"
import { corsHeaders } from "../http/router.js"
import type { ApiServices } from "../http/types.js"
import { AgentsRepo } from "./AgentsRepo.js"
import { ApprovalsRepo } from "./ApprovalsRepo.js"
import type { AgentPaused, ApprovalClosed, PolicyDenied } from "./errors.js"
import {
  approveApproval,
  createAgent,
  deleteAgent,
  denyApproval,
  getAgent,
  getApproval,
  listAgents,
  listApprovals,
  rotateAgentKey,
  updateAgent
} from "./routes.js"

export type AgentsServices = ApiServices | AgentsRepo | ApprovalsRepo
export type AgentsError = ApiError | ApprovalClosed | AgentPaused | PolicyDenied

export type AgentsHandler = (
  request: Request,
  params: ReadonlyArray<string>
) => Effect.Effect<Response, AgentsError, AgentsServices>

/** The REST API's services plus the agents repos. */
export const agentsLayer = (env: Env): Layer.Layer<AgentsServices> =>
  Layer.mergeAll(AgentsRepo.layer, ApprovalsRepo.layer).pipe(Layer.provideMerge(apiLayer(env)))

interface Route {
  readonly method: "GET" | "POST" | "PATCH" | "DELETE"
  readonly path: string
  readonly handler: AgentsHandler
}

export const agentsRoutes: ReadonlyArray<Route> = [
  { method: "GET", path: "/v1/agents", handler: listAgents },
  { method: "POST", path: "/v1/agents", handler: createAgent },
  { method: "GET", path: "/v1/agents/{id}", handler: getAgent },
  { method: "PATCH", path: "/v1/agents/{id}", handler: updateAgent },
  { method: "DELETE", path: "/v1/agents/{id}", handler: deleteAgent },
  { method: "POST", path: "/v1/agents/{id}/key", handler: rotateAgentKey },
  { method: "GET", path: "/v1/approvals", handler: listApprovals },
  { method: "GET", path: "/v1/approvals/{id}", handler: getApproval },
  { method: "POST", path: "/v1/approvals/{id}/approve", handler: approveApproval },
  { method: "POST", path: "/v1/approvals/{id}/deny", handler: denyApproval }
]

const compiled = agentsRoutes.map((route) => ({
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

export const agentsErrorResponse = (error: AgentsError): Response => {
  switch (error._tag) {
    case "ApprovalClosed":
      return json({ error: "approval_closed", message: `This approval is already ${error.status}`, status: error.status }, { status: 409 })
    case "AgentPaused":
      return json({ error: "agent_paused", message: `${error.agentName} is paused` }, { status: 403 })
    case "PolicyDenied":
      return json({ error: "policy_denied", message: error.reasons.join("; ") }, { status: 403 })
    default:
      return apiErrorResponse(error)
  }
}

/** Handles `/v1/agents*` and `/v1/approvals*`; null for anything else. */
export const handleAgentsRequest = async (request: Request, env: Env): Promise<Response | null> => {
  const url = new URL(request.url)
  if (!url.pathname.startsWith("/v1/agents") && !url.pathname.startsWith("/v1/approvals")) return null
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
            Effect.catch((error) => Effect.succeed(agentsErrorResponse(error))),
            Effect.catchDefect((defect) =>
              Effect.sync(() => {
                console.error("agents route defect", defect)
                return json({ error: "internal", message: "Internal error" }, { status: 500 })
              })
            ),
            Effect.provide(agentsLayer(env))
          )
        )
  for (const [k, v] of Object.entries(cors)) response.headers.set(k, v)
  return response
}
