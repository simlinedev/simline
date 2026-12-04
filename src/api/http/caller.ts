import { Effect, Option } from "effect"
import { Forbidden, NotFound, Unauthorized } from "../auth/errors.js"
import { requireUser } from "../auth/session.js"
import { WorkspacesRepo } from "../auth/WorkspacesRepo.js"
import { ALL_SCOPES, API_KEY_PREFIX, ApiKeysRepo, type Scope } from "../keys/ApiKeysRepo.js"

/** Who is calling the REST API, and in which workspace. */
export interface Caller {
  readonly workspaceId: string
  readonly scopes: ReadonlyArray<Scope>
  /** Set for `Bearer sl_live_…` callers. */
  readonly apiKeyId: string | null
  /** Set for session-cookie callers (the dashboard). */
  readonly userId: string | null
  /** Set for AI agents (MCP, or a dashboard approval of an agent's text). */
  readonly agentId?: string | null
}

/**
 * The workspace a signed-in user acts in: `?workspaceId=` (or the `Simline-Workspace`
 * header), else their first workspace. Non-members get 404 so ids can't be probed.
 */
export const sessionWorkspace = Effect.fn("http.sessionWorkspace")(function* (request: Request, userId: string) {
  const workspaces = yield* WorkspacesRepo
  const requested =
    new URL(request.url).searchParams.get("workspaceId") ?? request.headers.get("Simline-Workspace") ?? undefined
  if (requested !== undefined) {
    const role = yield* workspaces.roleOf(requested, userId)
    if (Option.isNone(role)) return yield* new NotFound({ what: "workspace" })
    return requested
  }
  const first = (yield* workspaces.listForUser(userId))[0]
  if (!first) return yield* new NotFound({ what: "workspace" })
  return first.id
})

/**
 * Authenticates a `/v1/messages*` or `/v1/conversations*` call: `Authorization: Bearer
 * sl_live_…` (scoped to the key's workspace), or the dashboard's session cookie (all scopes).
 * A present but invalid bearer token is 401 even if a cookie is also sent.
 */
export const requireCaller = Effect.fn("http.requireCaller")(function* (request: Request, scope: Scope) {
  const authorization = request.headers.get("Authorization")
  if (authorization !== null) {
    const token = authorization.startsWith("Bearer ") ? authorization.slice("Bearer ".length).trim() : ""
    if (!token.startsWith(API_KEY_PREFIX)) return yield* new Unauthorized()
    const principal = yield* (yield* ApiKeysRepo).authenticate(token)
    if (Option.isNone(principal)) return yield* new Unauthorized()
    if (!principal.value.scopes.includes(scope)) {
      return yield* new Forbidden({ reason: `this API key lacks the ${scope} scope` })
    }
    return {
      workspaceId: principal.value.workspaceId,
      scopes: principal.value.scopes,
      apiKeyId: principal.value.id,
      userId: null
    } satisfies Caller
  }
  const user = yield* requireUser(request)
  return {
    workspaceId: yield* sessionWorkspace(request, user.id),
    scopes: ALL_SCOPES,
    apiKeyId: null,
    userId: user.id
  } satisfies Caller
})
