/**
 * Agents and approvals (src/api/agents): schemas, calls, queries and mutations. Kept
 * next to the agents routes so this issue doesn't widen the shared api/ files.
 */
import { queryOptions, useMutation, useQueryClient } from "@tanstack/react-query"
import { Effect, Schema } from "effect"
import { requestJson, requestVoid, run } from "../../api/client"
import { queryKeys } from "../../api/queries"

// ── Schemas ─────────────────────────────────────────────────────────────────

export const ApprovalMode = Schema.Literals(["always", "rules", "never"])
export type ApprovalMode = typeof ApprovalMode.Type

export const ContactsMode = Schema.Literals(["anyone", "list", "texted_first"])
export type ContactsMode = typeof ContactsMode.Type

export const AllowedSender = Schema.Struct({ deviceId: Schema.String, simSlot: Schema.NullOr(Schema.Number) })
export type AllowedSender = typeof AllowedSender.Type

export const QuietHours = Schema.Struct({ start: Schema.String, end: Schema.String, timezone: Schema.String })
export type QuietHours = typeof QuietHours.Type

export const Policy = Schema.Struct({
  approval: ApprovalMode,
  rules: Schema.Struct({
    contacts: ContactsMode,
    allowedContacts: Schema.Array(Schema.String),
    maxPerHour: Schema.NullOr(Schema.Number),
    senders: Schema.Array(AllowedSender),
    quietHours: Schema.NullOr(QuietHours)
  })
})
export type Policy = typeof Policy.Type

export const Agent = Schema.Struct({
  id: Schema.String,
  workspaceId: Schema.String,
  name: Schema.String,
  keyPrefix: Schema.String,
  policy: Policy,
  enabled: Schema.Boolean,
  createdBy: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  lastUsedAt: Schema.NullOr(Schema.String),
  sentLast24h: Schema.Number,
  pendingApprovals: Schema.Number
})
export type Agent = typeof Agent.Type

/** Create / rotate: the raw key, shown once. */
export const AgentWithKey = Schema.Struct({ ...Agent.fields, key: Schema.String })
export type AgentWithKey = typeof AgentWithKey.Type

const AgentsResponse = Schema.Struct({ agents: Schema.Array(Agent) })

export const ApprovalStatus = Schema.Literals(["pending", "approved", "denied", "expired", "failed"])
export type ApprovalStatus = typeof ApprovalStatus.Type

const From = Schema.Union([Schema.String, Schema.Struct({ deviceId: Schema.String, simSlot: Schema.Number })])

export const Approval = Schema.Struct({
  id: Schema.String,
  workspaceId: Schema.String,
  agentId: Schema.String,
  agentName: Schema.String,
  contact: Schema.String,
  body: Schema.String,
  originalBody: Schema.NullOr(Schema.String),
  from: Schema.NullOr(From),
  reasons: Schema.Array(Schema.String),
  status: ApprovalStatus,
  messageId: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  decidedBy: Schema.NullOr(Schema.String),
  decidedAt: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  expiresAt: Schema.String
})
export type Approval = typeof Approval.Type

const ApprovalsResponse = Schema.Struct({ approvals: Schema.Array(Approval), pendingCount: Schema.Number })
export type ApprovalsResponse = typeof ApprovalsResponse.Type

const DecisionResponse = Schema.Struct({ approval: Approval })

export const DEFAULT_POLICY: Policy = {
  approval: "always",
  rules: { contacts: "anyone", allowedContacts: [], maxPerHour: 20, senders: [], quietHours: null }
}

// ── Calls ───────────────────────────────────────────────────────────────────

const ws = (workspaceId: string) => `workspaceId=${encodeURIComponent(workspaceId)}`
const agentPath = (id: string) => `/v1/agents/${encodeURIComponent(id)}`
const approvalPath = (id: string, workspaceId: string, action: "approve" | "deny") =>
  `/v1/approvals/${encodeURIComponent(id)}/${action}?${ws(workspaceId)}`

export const agentsApi = {
  list: (workspaceId: string, signal?: AbortSignal) =>
    run(requestJson(`/v1/agents?${ws(workspaceId)}`, AgentsResponse, { signal }).pipe(Effect.map((r) => r.agents))),
  create: (workspaceId: string, input: { readonly name: string; readonly policy: Policy }) =>
    run(requestJson("/v1/agents", AgentWithKey, { method: "POST", body: { ...input, workspaceId } })),
  update: (id: string, input: { readonly name?: string; readonly enabled?: boolean; readonly policy?: Policy }) =>
    run(requestJson(agentPath(id), Agent, { method: "PATCH", body: input })),
  rotateKey: (id: string) => run(requestJson(`${agentPath(id)}/key`, AgentWithKey, { method: "POST", body: {} })),
  remove: (id: string) => run(requestVoid(agentPath(id), { method: "DELETE" })),

  approvals: (workspaceId: string, status: ApprovalStatus | "all", signal?: AbortSignal) =>
    run(requestJson(`/v1/approvals?status=${status}&limit=50&${ws(workspaceId)}`, ApprovalsResponse, { signal })),
  approve: (workspaceId: string, id: string, body?: string) =>
    run(
      requestJson(approvalPath(id, workspaceId, "approve"), DecisionResponse, {
        method: "POST",
        body: body === undefined ? {} : { body }
      }).pipe(Effect.map((r) => r.approval))
    ),
  deny: (workspaceId: string, id: string) =>
    run(requestJson(approvalPath(id, workspaceId, "deny"), DecisionResponse, { method: "POST", body: {} }).pipe(Effect.map((r) => r.approval)))
}

// ── Queries ─────────────────────────────────────────────────────────────────

export const agentKeys = {
  agents: (workspaceId: string) => [...queryKeys.workspace(workspaceId), "agents"] as const,
  approvals: (workspaceId: string, status: ApprovalStatus | "all") => [...queryKeys.workspace(workspaceId), "approvals", status] as const,
  allApprovals: (workspaceId: string) => [...queryKeys.workspace(workspaceId), "approvals"] as const
}

export const agentsQuery = (workspaceId: string) =>
  queryOptions({ queryKey: agentKeys.agents(workspaceId), queryFn: ({ signal }) => agentsApi.list(workspaceId, signal) })

/** Pending approvals; polled so the nav count and the inbox stay live. */
export const pendingApprovalsQuery = (workspaceId: string) =>
  queryOptions({
    queryKey: agentKeys.approvals(workspaceId, "pending"),
    queryFn: ({ signal }) => agentsApi.approvals(workspaceId, "pending", signal),
    refetchInterval: 10_000
  })

export const recentApprovalsQuery = (workspaceId: string) =>
  queryOptions({
    queryKey: agentKeys.approvals(workspaceId, "all"),
    queryFn: ({ signal }) => agentsApi.approvals(workspaceId, "all", signal)
  })

// ── Mutations ───────────────────────────────────────────────────────────────

export const useCreateAgent = (workspaceId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: { readonly name: string; readonly policy: Policy }) => agentsApi.create(workspaceId, input),
    onSuccess: async ({ key: _key, ...agent }) => {
      // Show it at once (the page navigates to it), then refetch. The key never enters the cache.
      qc.setQueryData(agentKeys.agents(workspaceId), (old: ReadonlyArray<Agent> | undefined) => [agent, ...(old ?? [])])
      await qc.invalidateQueries({ queryKey: agentKeys.agents(workspaceId) })
    }
  })
}

export const useUpdateAgent = (workspaceId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: { readonly id: string; readonly name?: string; readonly enabled?: boolean; readonly policy?: Policy }) => {
      const { id, ...change } = input
      return agentsApi.update(id, change)
    },
    onSuccess: (agent) =>
      qc.setQueryData(agentKeys.agents(workspaceId), (old: ReadonlyArray<Agent> | undefined) =>
        old?.map((a) => (a.id === agent.id ? agent : a))
      )
  })
}

export const useRotateAgentKey = (workspaceId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => agentsApi.rotateKey(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: agentKeys.agents(workspaceId) })
  })
}

export const useDeleteAgent = (workspaceId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => agentsApi.remove(id),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: agentKeys.agents(workspaceId) })
      await qc.invalidateQueries({ queryKey: agentKeys.allApprovals(workspaceId) })
    }
  })
}

export const useDecideApproval = (workspaceId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: { readonly id: string; readonly decision: "approve" | "deny"; readonly body?: string | undefined }) =>
      input.decision === "approve" ? agentsApi.approve(workspaceId, input.id, input.body) : agentsApi.deny(workspaceId, input.id),
    onSettled: async () => {
      await qc.invalidateQueries({ queryKey: agentKeys.allApprovals(workspaceId) })
      await qc.invalidateQueries({ queryKey: agentKeys.agents(workspaceId) })
    }
  })
}
