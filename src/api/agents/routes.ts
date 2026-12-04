import { MAX_BODY_LENGTH } from "../../protocol/index.js"
import { Effect, Option, Schema } from "effect"
import { BadRequest, NotFound } from "../auth/errors.js"
import { decodeJsonBody, json, noContent } from "../auth/http.js"
import { requireUser } from "../auth/session.js"
import { WorkspacesRepo } from "../auth/WorkspacesRepo.js"
import { sessionWorkspace } from "../http/caller.js"
import { AgentsRepo } from "./AgentsRepo.js"
import { ApprovalStatus, ApprovalsRepo } from "./ApprovalsRepo.js"
import type { AgentsHandler } from "./http.js"
import { DEFAULT_POLICY, Policy } from "./policy.js"
import { decideApproval } from "./send.js"

/**
 * `/v1/agents` and `/v1/approvals`: dashboard only (session cookie). Any member of a
 * workspace can manage its agents and decide its approvals. Ids outside the caller's
 * workspaces are 404.
 */

const Name = Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(100)))

const CreateAgentBody = Schema.Struct({
  name: Name,
  policy: Schema.optionalKey(Policy),
  workspaceId: Schema.optionalKey(Schema.String)
})

const UpdateAgentBody = Schema.Struct({
  name: Schema.optionalKey(Name),
  enabled: Schema.optionalKey(Schema.Boolean),
  policy: Schema.optionalKey(Policy)
})

const ApproveBody = Schema.Struct({
  /** The approver's edit of the text; omitted = send it as the agent wrote it. */
  body: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_BODY_LENGTH))))
})

/** The agent, if the signed-in user is a member of its workspace. */
const memberAgent = Effect.fn("agents.memberAgent")(function* (userId: string, agentId: string) {
  const agent = yield* (yield* AgentsRepo).find(agentId)
  if (Option.isNone(agent)) return yield* new NotFound({ what: "agent" })
  const role = yield* (yield* WorkspacesRepo).roleOf(agent.value.workspaceId, userId)
  if (Option.isNone(role)) return yield* new NotFound({ what: "agent" })
  return agent.value
})

/** An optional JSON body: empty is `{}`. */
const optionalJsonBody = <T>(request: Request, schema: Schema.Decoder<T>) =>
  Effect.tryPromise({ try: () => request.text(), catch: () => new BadRequest({ reason: "body must be JSON" }) }).pipe(
    Effect.flatMap((text) =>
      decodeJsonBody(new Request("https://body", { method: "POST", body: text.trim() === "" ? "{}" : text }), schema)
    )
  )

export const createAgent: AgentsHandler = Effect.fn("agents.create")(function* (request) {
  const user = yield* requireUser(request)
  const body = yield* decodeJsonBody(request, CreateAgentBody)
  const workspaceId =
    body.workspaceId === undefined
      ? yield* sessionWorkspace(request, user.id)
      : Option.isSome(yield* (yield* WorkspacesRepo).roleOf(body.workspaceId, user.id))
        ? body.workspaceId
        : yield* new NotFound({ what: "workspace" })
  const agent = yield* (yield* AgentsRepo).create({
    workspaceId,
    name: body.name,
    policy: body.policy ?? DEFAULT_POLICY,
    createdBy: user.id
  })
  // The raw key is in this response only.
  return json(agent, { status: 201, headers: { "Cache-Control": "no-store" } })
})

export const listAgents: AgentsHandler = Effect.fn("agents.list")(function* (request) {
  const user = yield* requireUser(request)
  const workspaceId = yield* sessionWorkspace(request, user.id)
  return json({ agents: yield* (yield* AgentsRepo).listForWorkspace(workspaceId) })
})

export const getAgent: AgentsHandler = Effect.fn("agents.get")(function* (request, [id = ""]) {
  const user = yield* requireUser(request)
  return json(yield* memberAgent(user.id, id))
})

export const updateAgent: AgentsHandler = Effect.fn("agents.update")(function* (request, [id = ""]) {
  const user = yield* requireUser(request)
  yield* memberAgent(user.id, id)
  const body = yield* decodeJsonBody(request, UpdateAgentBody)
  const updated = yield* (yield* AgentsRepo).update(id, body)
  if (Option.isNone(updated)) return yield* new NotFound({ what: "agent" })
  return json(updated.value)
})

export const rotateAgentKey: AgentsHandler = Effect.fn("agents.rotateKey")(function* (request, [id = ""]) {
  const user = yield* requireUser(request)
  yield* memberAgent(user.id, id)
  const rotated = yield* (yield* AgentsRepo).rotateKey(id)
  if (Option.isNone(rotated)) return yield* new NotFound({ what: "agent" })
  return json(rotated.value, { headers: { "Cache-Control": "no-store" } })
})

export const deleteAgent: AgentsHandler = Effect.fn("agents.delete")(function* (request, [id = ""]) {
  const user = yield* requireUser(request)
  yield* memberAgent(user.id, id)
  yield* (yield* AgentsRepo).remove(id)
  return noContent()
})

export const listApprovals: AgentsHandler = Effect.fn("approvals.list")(function* (request) {
  const user = yield* requireUser(request)
  const workspaceId = yield* sessionWorkspace(request, user.id)
  const query = new URL(request.url).searchParams
  const rawStatus = query.get("status")
  const status =
    rawStatus === null || rawStatus === "all"
      ? undefined
      : yield* Schema.decodeUnknownEffect(ApprovalStatus)(rawStatus).pipe(
          Effect.mapError(() => new BadRequest({ reason: "status must be pending, approved, denied, expired, failed or all" }))
        )
  const limitRaw = query.get("limit")
  const limit = limitRaw === null ? 50 : Number(limitRaw)
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    return yield* new BadRequest({ reason: "limit must be an integer from 1 to 100" })
  }
  const approvals = yield* ApprovalsRepo
  return json({
    approvals: yield* approvals.list(workspaceId, status, limit),
    pendingCount: yield* approvals.countPending(workspaceId)
  })
})

export const getApproval: AgentsHandler = Effect.fn("approvals.get")(function* (request, [id = ""]) {
  const user = yield* requireUser(request)
  const workspaceId = yield* sessionWorkspace(request, user.id)
  const approval = yield* (yield* ApprovalsRepo).find(workspaceId, id)
  if (Option.isNone(approval)) return yield* new NotFound({ what: "approval" })
  return json(approval.value)
})

export const approveApproval: AgentsHandler = Effect.fn("approvals.approve")(function* (request, [id = ""]) {
  const user = yield* requireUser(request)
  const workspaceId = yield* sessionWorkspace(request, user.id)
  const body = yield* optionalJsonBody(request, ApproveBody)
  return json(yield* decideApproval({ workspaceId, approvalId: id, userId: user.id, decision: "approve", body: body.body }))
})

export const denyApproval: AgentsHandler = Effect.fn("approvals.deny")(function* (request, [id = ""]) {
  const user = yield* requireUser(request)
  const workspaceId = yield* sessionWorkspace(request, user.id)
  return json(yield* decideApproval({ workspaceId, approvalId: id, userId: user.id, decision: "deny" }))
})
