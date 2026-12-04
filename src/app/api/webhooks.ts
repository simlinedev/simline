/**
 * Webhooks (`/v1/webhooks*`, `/v1/webhook-deliveries/*`, src/api/webhooks). The
 * dashboard calls them with its session and picks the workspace with `?workspaceId=`.
 * Secrets (`whsec_…`) come back from create and rotate only and never enter the query cache.
 */
import { queryOptions, useMutation, useQueryClient } from "@tanstack/react-query"
import { Effect, Schema } from "effect"
import { requestJson, requestVoid, run } from "./client"
import { inWorkspace } from "./keys"
import { queryKeys } from "./queries"

// ── Schemas ──────────────────────────────────────────────────────────────────

export const WebhookEventType = Schema.Literals([
  "message.received",
  "message.sent",
  "message.delivered",
  "message.failed",
  "device.online",
  "device.offline"
])
export type WebhookEventType = typeof WebhookEventType.Type
export const ALL_WEBHOOK_EVENTS: ReadonlyArray<WebhookEventType> = WebhookEventType.literals

export const Webhook = Schema.Struct({
  id: Schema.String,
  workspaceId: Schema.String,
  url: Schema.String,
  description: Schema.NullOr(Schema.String),
  /** Subscribed types. Kept as strings so a type added server-side doesn't break the page. */
  events: Schema.Array(Schema.String),
  /** null = every device. */
  deviceIds: Schema.NullOr(Schema.Array(Schema.String)),
  enabled: Schema.Boolean,
  /** `failing` when auto-disabled after 3 days of failed deliveries. */
  disabledReason: Schema.NullOr(Schema.String),
  /** ISO 8601; start of the current run of failed attempts. */
  failingSince: Schema.NullOr(Schema.String),
  secretPrefix: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String
})
export type Webhook = typeof Webhook.Type

export const WebhooksResponse = Schema.Struct({ webhooks: Schema.Array(Webhook) })

/** Create answer: the endpoint plus its secret, shown once. */
export const CreatedWebhook = Schema.Struct({ ...Webhook.fields, secret: Schema.String })
export type CreatedWebhook = typeof CreatedWebhook.Type

/** Rotate answer: the new secret and until when the old one keeps signing. */
export const RotatedWebhook = Schema.Struct({
  ...Webhook.fields,
  secret: Schema.String,
  previousSecretExpiresAt: Schema.NullOr(Schema.String)
})
export type RotatedWebhook = typeof RotatedWebhook.Type

export const DeliveryStatus = Schema.Literals(["pending", "succeeded", "failed"])
export type DeliveryStatus = typeof DeliveryStatus.Type

export const WebhookDelivery = Schema.Struct({
  id: Schema.String,
  endpointId: Schema.String,
  eventId: Schema.String,
  eventType: Schema.String,
  replayOf: Schema.NullOr(Schema.String),
  status: DeliveryStatus,
  attempts: Schema.Number,
  nextAttemptAt: Schema.NullOr(Schema.String),
  lastStatusCode: Schema.NullOr(Schema.Number),
  lastError: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  completedAt: Schema.NullOr(Schema.String)
})
export type WebhookDelivery = typeof WebhookDelivery.Type

export const DeliveriesResponse = Schema.Struct({ deliveries: Schema.Array(WebhookDelivery) })

export const WebhookAttempt = Schema.Struct({
  id: Schema.Number,
  deliveryId: Schema.String,
  eventId: Schema.String,
  eventType: Schema.String,
  attempt: Schema.Number,
  ok: Schema.Boolean,
  statusCode: Schema.NullOr(Schema.Number),
  error: Schema.NullOr(Schema.String),
  latencyMs: Schema.Number,
  responseSnippet: Schema.NullOr(Schema.String),
  at: Schema.String
})
export type WebhookAttempt = typeof WebhookAttempt.Type

export const AttemptsResponse = Schema.Struct({ attempts: Schema.Array(WebhookAttempt) })

export const TestResult = Schema.Struct({ delivery: WebhookDelivery, attempt: Schema.NullOr(WebhookAttempt) })
export type TestResult = typeof TestResult.Type

export interface WebhookInput {
  readonly url: string
  readonly events: ReadonlyArray<WebhookEventType>
  /** null = every device. */
  readonly deviceIds: ReadonlyArray<string> | null
  readonly description: string | null
}

export interface WebhookPatch {
  readonly url?: string
  readonly events?: ReadonlyArray<WebhookEventType>
  readonly deviceIds?: ReadonlyArray<string> | null
  readonly description?: string | null
  readonly enabled?: boolean
}

// ── Endpoints ────────────────────────────────────────────────────────────────

const hook = (id: string) => `/v1/webhooks/${encodeURIComponent(id)}`
const delivery = (id: string) => `/v1/webhook-deliveries/${encodeURIComponent(id)}`

export const webhooksApi = {
  list: (workspaceId: string, signal?: AbortSignal) =>
    run(
      requestJson(inWorkspace("/v1/webhooks", workspaceId), WebhooksResponse, { signal }).pipe(
        Effect.map((r): ReadonlyArray<Webhook> => r.webhooks)
      )
    ),
  create: (workspaceId: string, input: WebhookInput) =>
    run(requestJson(inWorkspace("/v1/webhooks", workspaceId), CreatedWebhook, { method: "POST", body: input })),
  update: (workspaceId: string, id: string, patch: WebhookPatch) =>
    run(requestJson(inWorkspace(hook(id), workspaceId), Webhook, { method: "PATCH", body: patch })),
  remove: (workspaceId: string, id: string) => run(requestVoid(inWorkspace(hook(id), workspaceId), { method: "DELETE" })),
  rotateSecret: (workspaceId: string, id: string, graceSeconds: number) =>
    run(
      requestJson(inWorkspace(`${hook(id)}/rotate-secret`, workspaceId), RotatedWebhook, {
        method: "POST",
        body: { graceSeconds }
      })
    ),
  test: (workspaceId: string, id: string) =>
    run(requestJson(inWorkspace(`${hook(id)}/test`, workspaceId), TestResult, { method: "POST" })),
  deliveries: (workspaceId: string, id: string, signal?: AbortSignal) =>
    run(
      requestJson(inWorkspace(`${hook(id)}/deliveries`, workspaceId), DeliveriesResponse, { signal }).pipe(
        Effect.map((r): ReadonlyArray<WebhookDelivery> => r.deliveries)
      )
    ),
  attempts: (workspaceId: string, id: string, signal?: AbortSignal) =>
    run(
      requestJson(inWorkspace(`${hook(id)}/attempts`, workspaceId), AttemptsResponse, { signal }).pipe(
        Effect.map((r): ReadonlyArray<WebhookAttempt> => r.attempts)
      )
    ),
  replay: (workspaceId: string, deliveryId: string) =>
    run(requestJson(inWorkspace(`${delivery(deliveryId)}/replay`, workspaceId), WebhookDelivery, { method: "POST" }))
}

// ── Keys and queries ─────────────────────────────────────────────────────────

export const webhookKeys = {
  all: (workspaceId: string) => [...queryKeys.workspace(workspaceId), "webhooks"] as const,
  deliveries: (workspaceId: string, id: string) => [...queryKeys.workspace(workspaceId), "webhooks", id, "deliveries"] as const,
  attempts: (workspaceId: string, id: string) => [...queryKeys.workspace(workspaceId), "webhooks", id, "attempts"] as const,
  /** Everything about one endpoint's log (deliveries + attempts). */
  log: (workspaceId: string, id: string) => [...queryKeys.workspace(workspaceId), "webhooks", id] as const
}

/** The open drawer refreshes its log this often while pending deliveries are retried. */
export const LOG_POLL_MS = 5_000

export const webhooksQuery = (workspaceId: string) =>
  queryOptions({
    queryKey: webhookKeys.all(workspaceId),
    queryFn: ({ signal }) => webhooksApi.list(workspaceId, signal)
  })

export const deliveriesQuery = (workspaceId: string, id: string) =>
  queryOptions({
    queryKey: webhookKeys.deliveries(workspaceId, id),
    queryFn: ({ signal }) => webhooksApi.deliveries(workspaceId, id, signal)
  })

export const attemptsQuery = (workspaceId: string, id: string) =>
  queryOptions({
    queryKey: webhookKeys.attempts(workspaceId, id),
    queryFn: ({ signal }) => webhooksApi.attempts(workspaceId, id, signal)
  })

// ── Mutations ────────────────────────────────────────────────────────────────

type Hooks = ReadonlyArray<Webhook>

const stripSecret = <T extends Webhook>(answer: T): Webhook => {
  const { id, workspaceId, url, description, events, deviceIds, enabled, disabledReason, failingSince, secretPrefix, createdAt, updatedAt } =
    answer
  return { id, workspaceId, url, description, events, deviceIds, enabled, disabledReason, failingSince, secretPrefix, createdAt, updatedAt }
}

const replaceIn = (hooks: Hooks | undefined, next: Webhook): Hooks | undefined =>
  hooks?.some((h) => h.id === next.id) ? hooks.map((h) => (h.id === next.id ? next : h)) : hooks ? [...hooks, next] : hooks

/**
 * Adds an endpoint. Like keys, the secret reaches the caller's `onSuccess` once and the
 * cached list only ever holds the endpoint without it; `gcTime: 0` drops the mutation's copy.
 */
export const useCreateWebhook = (workspaceId: string) => {
  const qc = useQueryClient()
  return useMutation({
    gcTime: 0,
    mutationFn: (input: WebhookInput) => webhooksApi.create(workspaceId, input),
    onSuccess: async (created) => {
      qc.setQueryData<Hooks>(webhookKeys.all(workspaceId), (hooks) => replaceIn(hooks, stripSecret(created)))
      await qc.invalidateQueries({ queryKey: webhookKeys.all(workspaceId), exact: true })
    }
  })
}

export const useUpdateWebhook = (workspaceId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: { readonly id: string; readonly patch: WebhookPatch }) => webhooksApi.update(workspaceId, input.id, input.patch),
    onSuccess: async (updated) => {
      qc.setQueryData<Hooks>(webhookKeys.all(workspaceId), (hooks) => replaceIn(hooks, updated))
      await qc.invalidateQueries({ queryKey: webhookKeys.all(workspaceId), exact: true })
    }
  })
}

export const useDeleteWebhook = (workspaceId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => webhooksApi.remove(workspaceId, id),
    onSuccess: async (_, id) => {
      qc.removeQueries({ queryKey: webhookKeys.log(workspaceId, id) })
      qc.setQueryData<Hooks>(webhookKeys.all(workspaceId), (hooks) => hooks?.filter((h) => h.id !== id))
      await qc.invalidateQueries({ queryKey: webhookKeys.all(workspaceId), exact: true })
    }
  })
}

export const useRotateWebhookSecret = (workspaceId: string) => {
  const qc = useQueryClient()
  return useMutation({
    gcTime: 0,
    mutationFn: (input: { readonly id: string; readonly graceSeconds: number }) =>
      webhooksApi.rotateSecret(workspaceId, input.id, input.graceSeconds),
    onSuccess: (rotated) => {
      qc.setQueryData<Hooks>(webhookKeys.all(workspaceId), (hooks) => replaceIn(hooks, stripSecret(rotated)))
    }
  })
}

/** After a test or a replay the endpoint's log (and its failing state) has news. */
const refreshLog = (qc: ReturnType<typeof useQueryClient>, workspaceId: string, id: string) =>
  Promise.all([
    qc.invalidateQueries({ queryKey: webhookKeys.log(workspaceId, id) }),
    qc.invalidateQueries({ queryKey: webhookKeys.all(workspaceId), exact: true })
  ])

export const useTestWebhook = (workspaceId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => webhooksApi.test(workspaceId, id),
    onSettled: (_data, _error, id) => refreshLog(qc, workspaceId, id)
  })
}

export const useReplayDelivery = (workspaceId: string, endpointId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (deliveryId: string) => webhooksApi.replay(workspaceId, deliveryId),
    onSettled: () => refreshLog(qc, workspaceId, endpointId)
  })
}
