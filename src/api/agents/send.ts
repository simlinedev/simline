import { Clock, Duration, Effect, Option } from "effect"
import { NotFound } from "../auth/errors.js"
import type { Caller } from "../http/caller.js"
import type { ApiError } from "../http/errors.js"
import { ALL_SCOPES } from "../keys/ApiKeysRepo.js"
import { MessagesRepo } from "../messages/MessagesRepo.js"
import type { Message } from "../messages/model.js"
import { sendMessage } from "../messages/send.js"
import { type Channel, type From, SenderDirectory } from "../messages/sender.js"
import { type AgentPrincipal, AgentsRepo, HOUR } from "./AgentsRepo.js"
import { type Approval, ApprovalsRepo } from "./ApprovalsRepo.js"
import { AgentPaused, ApprovalClosed, PolicyDenied } from "./errors.js"
import { evaluatePolicy } from "./policy.js"

/** Longest `wait` an agent may ask for: MCP clients time out tool calls not much later. */
export const MAX_APPROVAL_WAIT_SECONDS = 25
const POLL_INTERVAL = Duration.seconds(1)

/** Sends attributed to an agent (messages.agent_id), never to a key or a user. */
export const agentCaller = (workspaceId: string, agentId: string): Caller => ({
  workspaceId,
  scopes: ALL_SCOPES,
  apiKeyId: null,
  userId: null,
  agentId
})

export interface AgentSendInput {
  readonly to: string
  readonly body: string
  readonly from?: From | undefined
  /** Default `sms`. */
  readonly channel?: Channel | undefined
  /** Seconds to wait for a person to decide, 0–25. */
  readonly waitSeconds?: number | undefined
}

export type AgentSendResult =
  /** Inside the policy: handed to the phone. */
  | { readonly _tag: "sent"; readonly message: Message }
  /** Waiting for a person (still pending after `waitSeconds`). */
  | { readonly _tag: "pending"; readonly approval: Approval }
  /** A person decided while we waited. `message` is set when it was approved and sent. */
  | { readonly _tag: "decided"; readonly approval: Approval; readonly message: Message | null }

const result = (r: AgentSendResult): AgentSendResult => r

/** An approval is settled once it is denied/expired/failed, or approved and its message exists. */
const isSettled = (a: Approval) => a.status !== "pending" && !(a.status === "approved" && a.messageId === null)

/** Polls D1 until a person settles the approval or `seconds` pass. */
const waitForDecision = Effect.fn("agents.waitForDecision")(function* (approval: Approval, seconds: number) {
  const approvals = yield* ApprovalsRepo
  const deadline = (yield* Clock.currentTimeMillis) + seconds * 1000
  let current = approval
  while (!isSettled(current) && (yield* Clock.currentTimeMillis) < deadline) {
    yield* Effect.sleep(POLL_INTERVAL)
    current = Option.getOrElse(yield* approvals.find(approval.workspaceId, approval.id), () => current)
  }
  return current
})

const withMessage = Effect.fn("agents.withMessage")(function* (approval: Approval) {
  if (approval.messageId === null) return null
  return Option.getOrNull(yield* (yield* MessagesRepo).find(approval.workspaceId, approval.messageId))
})

/**
 * `send_sms` for an agent: check it isn't paused, evaluate its policy, then either send now
 * (normal send path, `agent_id` set), refuse, or create a pending approval and optionally
 * wait up to 25 s for a person to decide.
 */
/**
 * A SIM id (`sim_…`) or a SIM's number becomes `{ deviceId, simSlot }`, so the policy's allowed
 * senders can check it. Unknown refs pass through; the send path reports them.
 */
const resolveFrom = Effect.fn("agents.resolveFrom")(function* (workspaceId: string, from: From | undefined) {
  if (typeof from !== "string" || !(from.startsWith("sim_") || from.startsWith("+"))) return from
  const resolved = yield* (yield* SenderDirectory).resolveSender(workspaceId, from)
  if (Option.isNone(resolved)) return from
  const { deviceId, simSlot } = resolved.value
  return simSlot === null ? deviceId : { deviceId, simSlot }
})

export const agentSend = Effect.fn("agentSend")(function* (agent: AgentPrincipal, input: AgentSendInput) {
  if (!agent.enabled) return yield* new AgentPaused({ agentName: agent.name })
  const agents = yield* AgentsRepo
  const now = yield* Clock.currentTimeMillis
  const decision = evaluatePolicy(agent.policy, {
    to: input.to,
    from: yield* resolveFrom(agent.workspaceId, input.from),
    now,
    sentLastHour: yield* agents.countSentSince(agent.id, now - HOUR),
    contactTextedFirst:
      agent.policy.rules.contacts === "texted_first" ? yield* agents.hasTextedWorkspace(agent.workspaceId, input.to) : false
  })

  switch (decision._tag) {
    case "deny":
      return yield* new PolicyDenied({ reasons: decision.reasons })
    case "send": {
      const { message } = yield* sendMessage(agentCaller(agent.workspaceId, agent.id), {
        to: input.to,
        body: input.body,
        ...(decision.from === undefined ? {} : { from: decision.from }),
        ...(input.channel === undefined ? {} : { channel: input.channel })
      })
      return result({ _tag: "sent", message })
    }
    case "approval": {
      const approval = yield* (yield* ApprovalsRepo).create({
        workspaceId: agent.workspaceId,
        agentId: agent.id,
        contact: input.to,
        body: input.body,
        from: decision.from,
        channel: input.channel,
        reasons: decision.reasons
      })
      const wait = Math.min(Math.max(input.waitSeconds ?? 0, 0), MAX_APPROVAL_WAIT_SECONDS)
      if (wait === 0) return result({ _tag: "pending", approval })
      const current = yield* waitForDecision(approval, wait)
      if (current.status === "pending") return result({ _tag: "pending", approval: current })
      return result({ _tag: "decided", approval: current, message: yield* withMessage(current) })
    }
  }
})

/** Why an approved text could not be sent, in words for the dashboard and the agent. */
export const describeSendFailure = (error: ApiError): string => {
  switch (error._tag) {
    case "UsageLimitExceeded":
      return `The workspace reached its daily limit of ${error.limit} texts.`
    case "NoDevice":
      return error.reason
    case "ContactOptedOut":
      return `${error.contact} replied ${error.keyword} and opted out of texts from this workspace.`
    case "Refused":
      return error.body.message
    case "DispatchFailed":
      return "The phone's session could not take the message."
    case "BadRequest":
      return error.reason
    case "Forbidden":
      return error.reason
    default:
      return "Simline could not send the message."
  }
}

/**
 * A person approves (optionally editing the text) or denies an agent's text. Approving sends
 * it through the normal send path attributed to the agent; the approval id doubles as the
 * idempotency key, so it can never go out twice. A send failure marks the approval `failed`
 * with the reason instead of failing the request.
 */
export const decideApproval = Effect.fn("decideApproval")(function* (input: {
  readonly workspaceId: string
  readonly approvalId: string
  /** Null when decided from a linked Telegram chat. */
  readonly userId: string | null
  readonly decision: "approve" | "deny"
  readonly body?: string | undefined
}) {
  const approvals = yield* ApprovalsRepo
  const decided =
    input.decision === "approve"
      ? yield* approvals.approve(input.workspaceId, input.approvalId, input.userId, input.body)
      : yield* approvals.deny(input.workspaceId, input.approvalId, input.userId)
  if (Option.isNone(decided)) {
    const existing = yield* approvals.find(input.workspaceId, input.approvalId)
    if (Option.isNone(existing)) return yield* new NotFound({ what: "approval" })
    return yield* new ApprovalClosed({ status: existing.value.status })
  }
  const approval = decided.value
  if (input.decision === "deny") return { approval, message: null }

  const sent = yield* sendMessage(agentCaller(approval.workspaceId, approval.agentId), {
    to: approval.contact,
    body: approval.body,
    idempotencyKey: approval.id,
    ...(approval.from === null ? {} : { from: approval.from }),
    channel: approval.channel
  }).pipe(
    Effect.map((r) => ({ ok: true as const, message: r.message })),
    Effect.catchTags({
      UsageLimitExceeded: (e) => Effect.succeed({ ok: false as const, error: describeSendFailure(e) }),
      NoDevice: (e) => Effect.succeed({ ok: false as const, error: describeSendFailure(e) }),
      ContactOptedOut: (e) => Effect.succeed({ ok: false as const, error: describeSendFailure(e) }),
      DispatchFailed: (e) => Effect.succeed({ ok: false as const, error: describeSendFailure(e) }),
      BadRequest: (e) => Effect.succeed({ ok: false as const, error: describeSendFailure(e) }),
      Refused: (e) => Effect.succeed({ ok: false as const, error: describeSendFailure(e) })
    })
  )
  yield* approvals.recordOutcome(approval.id, sent.ok ? { messageId: sent.message.id } : { error: sent.error })
  const final = Option.getOrElse(yield* approvals.find(approval.workspaceId, approval.id), () => approval)
  return { approval: final, message: sent.ok ? sent.message : null }
})
