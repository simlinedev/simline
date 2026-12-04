/**
 * API keys (`/v1/keys`, src/api/keys). Session only: the dashboard lists, creates and
 * revokes the keys of the selected workspace. The raw key (`sl_live_…`) is in the create
 * response only; it never goes into the query cache.
 */
import { queryOptions, useMutation, useQueryClient } from "@tanstack/react-query"
import { Effect, Schema } from "effect"
import { requestJson, requestVoid, run } from "./client"
import { queryKeys } from "./queries"

// ── Schemas ──────────────────────────────────────────────────────────────────

export const KeyScope = Schema.Literals(["send", "read"])
export type KeyScope = typeof KeyScope.Type
export const ALL_KEY_SCOPES: ReadonlyArray<KeyScope> = ["send", "read"]

export const ApiKey = Schema.Struct({
  id: Schema.String,
  workspaceId: Schema.String,
  name: Schema.String,
  /** `sl_live_AbCd`: the first characters, to recognise a key. */
  prefix: Schema.String,
  scopes: Schema.Array(KeyScope),
  createdBy: Schema.NullOr(Schema.String),
  /** ISO 8601. */
  createdAt: Schema.String,
  lastUsedAt: Schema.NullOr(Schema.String)
})
export type ApiKey = typeof ApiKey.Type

/** `POST /v1/keys` answer: the key plus its raw secret, shown once. */
export const CreatedApiKey = Schema.Struct({ ...ApiKey.fields, key: Schema.String })
export type CreatedApiKey = typeof CreatedApiKey.Type

export const KeysResponse = Schema.Struct({ keys: Schema.Array(ApiKey) })

export interface CreateKeyInput {
  readonly name: string
  readonly scopes: ReadonlyArray<KeyScope>
}

// ── Endpoints ────────────────────────────────────────────────────────────────

/** `path?workspaceId=…`: session callers pick the workspace with this query parameter. */
export const inWorkspace = (path: string, workspaceId: string) => `${path}?${new URLSearchParams({ workspaceId }).toString()}`

export const keysApi = {
  list: (workspaceId: string, signal?: AbortSignal) =>
    run(
      requestJson(inWorkspace("/v1/keys", workspaceId), KeysResponse, { signal }).pipe(
        Effect.map((r): ReadonlyArray<ApiKey> => r.keys)
      )
    ),
  create: (workspaceId: string, input: CreateKeyInput) =>
    run(requestJson("/v1/keys", CreatedApiKey, { method: "POST", body: { ...input, workspaceId } })),
  revoke: (keyId: string) => run(requestVoid(`/v1/keys/${encodeURIComponent(keyId)}`, { method: "DELETE" }))
}

// ── Queries and mutations ────────────────────────────────────────────────────

export const keysKey = (workspaceId: string) => [...queryKeys.workspace(workspaceId), "keys"] as const

export const keysQuery = (workspaceId: string) =>
  queryOptions({
    queryKey: keysKey(workspaceId),
    queryFn: ({ signal }) => keysApi.list(workspaceId, signal)
  })

/** Strips the raw key before anything is cached. */
const withoutSecret = ({ key: _secret, ...rest }: CreatedApiKey): ApiKey => rest

/**
 * Creates a key. The list gets the key without its secret; the caller receives the full
 * answer once (in `onSuccess`) and should hold it only while the reveal dialog is open.
 * `gcTime: 0` drops the mutation (and with it the secret) as soon as nothing observes it.
 */
export const useCreateKey = (workspaceId: string) => {
  const qc = useQueryClient()
  return useMutation({
    gcTime: 0,
    mutationFn: (input: CreateKeyInput) => keysApi.create(workspaceId, input),
    onSuccess: async (created) => {
      qc.setQueryData<ReadonlyArray<ApiKey>>(keysKey(workspaceId), (keys) => (keys ? [withoutSecret(created), ...keys] : keys))
      await qc.invalidateQueries({ queryKey: keysKey(workspaceId) })
    }
  })
}

export const useRevokeKey = (workspaceId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (keyId: string) => keysApi.revoke(keyId),
    onSuccess: async (_, keyId) => {
      qc.setQueryData<ReadonlyArray<ApiKey>>(keysKey(workspaceId), (keys) => keys?.filter((k) => k.id !== keyId))
      await qc.invalidateQueries({ queryKey: keysKey(workspaceId) })
    }
  })
}
