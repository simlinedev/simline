import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { newId, randomToken, sha256Hex } from "../auth/crypto.js"
import { Db, sql } from "../auth/Db.js"
import type { DbError } from "../auth/errors.js"
import { Policy } from "./policy.js"

/** Every agent key starts with this (distinct from `sl_live_` REST keys). */
export const AGENT_KEY_PREFIX = "sl_agent_"
const DISPLAY_PREFIX_LENGTH = AGENT_KEY_PREFIX.length + 4
const LAST_USED_RESOLUTION_MS = 60_000
const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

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
  /** Texts sent by this agent in the last 24 hours. */
  sentLast24h: Schema.Number,
  /** Approvals waiting for a person. */
  pendingApprovals: Schema.Number
})
export type Agent = typeof Agent.Type

const PolicyJson = Schema.fromJsonString(Policy)
const decodePolicy = Schema.decodeUnknownEffect(PolicyJson)
const encodePolicy = Schema.encodeSync(PolicyJson)

const AgentRow = Schema.Struct({
  id: Schema.String,
  workspace_id: Schema.String,
  name: Schema.String,
  key_prefix: Schema.String,
  policy: PolicyJson,
  enabled: Schema.Number,
  created_by: Schema.NullOr(Schema.String),
  created_at: Schema.Number,
  updated_at: Schema.Number,
  last_used_at: Schema.NullOr(Schema.Number),
  sent_24h: Schema.Number,
  pending: Schema.Number
})
type AgentRow = typeof AgentRow.Type

/** `?1` = now. Stats are subqueries so one SELECT serves list and find. */
const SELECT = `SELECT a.id, a.workspace_id, a.name, a.key_prefix, a.policy, a.enabled, a.created_by, a.created_at,
    a.updated_at, a.last_used_at,
    (SELECT COUNT(*) FROM messages m WHERE m.agent_id = a.id AND m.created_at > ?1 - ${DAY_MS}) AS sent_24h,
    (SELECT COUNT(*) FROM agent_approvals p WHERE p.agent_id = a.id AND p.status = 'pending' AND p.expires_at > ?1) AS pending
  FROM agents a`

const iso = (ms: number) => new Date(ms).toISOString()

const toAgent = (row: AgentRow): Agent => ({
  id: row.id,
  workspaceId: row.workspace_id,
  name: row.name,
  keyPrefix: row.key_prefix,
  policy: row.policy,
  enabled: row.enabled === 1,
  createdBy: row.created_by,
  createdAt: iso(row.created_at),
  updatedAt: iso(row.updated_at),
  lastUsedAt: row.last_used_at === null ? null : iso(row.last_used_at),
  sentLast24h: row.sent_24h,
  pendingApprovals: row.pending
})

/** The agent behind a valid `Bearer sl_agent_…` key. */
export interface AgentPrincipal {
  readonly id: string
  readonly workspaceId: string
  readonly name: string
  readonly policy: Policy
  readonly enabled: boolean
}

const PrincipalRow = Schema.Struct({
  id: Schema.String,
  workspace_id: Schema.String,
  name: Schema.String,
  policy: Schema.String,
  enabled: Schema.Number,
  last_used_at: Schema.NullOr(Schema.Number)
})
const CountRow = Schema.Struct({ n: Schema.Number })

export interface AgentUpdate {
  readonly name?: string | undefined
  readonly enabled?: boolean | undefined
  readonly policy?: Policy | undefined
}

const newKey = Effect.fn("AgentsRepo.newKey")(function* () {
  const key = `${AGENT_KEY_PREFIX}${randomToken(32)}`
  return { key, prefix: key.slice(0, DISPLAY_PREFIX_LENGTH), hash: yield* Effect.promise(() => sha256Hex(key)) }
})

/** Agents: name, hashed key, policy, paused or not. */
export class AgentsRepo extends Context.Service<
  AgentsRepo,
  {
    /** Creates an agent and returns it with its raw key (only ever returned here and by `rotateKey`). */
    create(input: {
      readonly workspaceId: string
      readonly name: string
      readonly policy: Policy
      readonly createdBy: string
    }): Effect.Effect<Agent & { readonly key: string }, DbError>
    listForWorkspace(workspaceId: string): Effect.Effect<ReadonlyArray<Agent>, DbError>
    find(id: string): Effect.Effect<Option.Option<Agent>, DbError>
    update(id: string, update: AgentUpdate): Effect.Effect<Option.Option<Agent>, DbError>
    /** Replaces the key; the old one stops working at once. */
    rotateKey(id: string): Effect.Effect<Option.Option<Agent & { readonly key: string }>, DbError>
    /** Deletes the agent and its approvals. Its sent messages keep `agent_id`. */
    remove(id: string): Effect.Effect<void, DbError>
    /** Resolves a raw key (paused agents too, so they get a clear error) and records its use. */
    authenticate(key: string): Effect.Effect<Option.Option<AgentPrincipal>, DbError>
    /** Outbound texts this agent sent since `since` (ms). */
    countSentSince(agentId: string, since: number): Effect.Effect<number, DbError>
    /** Whether `contact` ever texted this workspace. */
    hasTextedWorkspace(workspaceId: string, contact: string): Effect.Effect<boolean, DbError>
  }
>()("simline/api/agents/AgentsRepo") {
  static readonly layer = Layer.effect(
    AgentsRepo,
    Effect.gen(function* () {
      const db = yield* Db

      const find = Effect.fn("AgentsRepo.find")(function* (id: string) {
        const now = yield* Clock.currentTimeMillis
        const row = yield* db.first(AgentRow, sql(`${SELECT} WHERE a.id = ?2 AND a.kind = 'mcp'`, now, id))
        return Option.map(row, toAgent)
      })

      const create = Effect.fn("AgentsRepo.create")(function* (input: {
        readonly workspaceId: string
        readonly name: string
        readonly policy: Policy
        readonly createdBy: string
      }) {
        const now = yield* Clock.currentTimeMillis
        const id = newId("agt")
        const { key, prefix, hash } = yield* newKey()
        yield* db.run(
          sql(
            `INSERT INTO agents (id, workspace_id, name, key_prefix, key_hash, policy, enabled, created_by, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
            id,
            input.workspaceId,
            input.name,
            prefix,
            hash,
            encodePolicy(input.policy),
            input.createdBy,
            now,
            now
          )
        )
        const agent = yield* find(id)
        if (Option.isNone(agent)) return yield* Effect.die(new Error(`agent ${id} missing after insert`))
        return { ...agent.value, key }
      })

      const listForWorkspace = Effect.fn("AgentsRepo.list")(function* (workspaceId: string) {
        const now = yield* Clock.currentTimeMillis
        const rows = yield* db.all(AgentRow, sql(`${SELECT} WHERE a.workspace_id = ?2 AND a.kind = 'mcp' ORDER BY a.created_at DESC, a.id DESC`, now, workspaceId))
        return rows.map(toAgent)
      })

      const update = Effect.fn("AgentsRepo.update")(function* (id: string, change: AgentUpdate) {
        const now = yield* Clock.currentTimeMillis
        yield* db.run(
          sql(
            `UPDATE agents SET name = COALESCE(?, name), enabled = COALESCE(?, enabled), policy = COALESCE(?, policy),
               updated_at = ? WHERE id = ?`,
            change.name ?? null,
            change.enabled === undefined ? null : change.enabled ? 1 : 0,
            change.policy === undefined ? null : encodePolicy(change.policy),
            now,
            id
          )
        )
        return yield* find(id)
      })

      const rotateKey = Effect.fn("AgentsRepo.rotateKey")(function* (id: string) {
        const now = yield* Clock.currentTimeMillis
        const { key, prefix, hash } = yield* newKey()
        const changed = yield* db.run(
          sql("UPDATE agents SET key_prefix = ?, key_hash = ?, updated_at = ?, last_used_at = NULL WHERE id = ?", prefix, hash, now, id)
        )
        if (changed.changes === 0) return Option.none()
        return Option.map(yield* find(id), (agent) => ({ ...agent, key }))
      })

      const remove = (id: string) =>
        db.batch([sql("DELETE FROM agent_approvals WHERE agent_id = ?", id), sql("DELETE FROM agents WHERE id = ?", id)])

      const authenticate = Effect.fn("AgentsRepo.authenticate")(function* (key: string) {
        if (!key.startsWith(AGENT_KEY_PREFIX)) return Option.none<AgentPrincipal>()
        const row = yield* db.first(
          PrincipalRow,
          sql(
            "SELECT id, workspace_id, name, policy, enabled, last_used_at FROM agents WHERE key_hash = ? AND kind = 'mcp'",
            yield* Effect.promise(() => sha256Hex(key))
          )
        )
        if (Option.isNone(row)) return Option.none<AgentPrincipal>()
        const now = yield* Clock.currentTimeMillis
        if (row.value.last_used_at === null || row.value.last_used_at <= now - LAST_USED_RESOLUTION_MS) {
          yield* db.run(sql("UPDATE agents SET last_used_at = ? WHERE id = ?", now, row.value.id))
        }
        const policy = yield* decodePolicy(row.value.policy).pipe(Effect.orDie)
        return Option.some<AgentPrincipal>({
          id: row.value.id,
          workspaceId: row.value.workspace_id,
          name: row.value.name,
          policy,
          enabled: row.value.enabled === 1
        })
      })

      const countSentSince = (agentId: string, since: number) =>
        db
          .first(
            CountRow,
            sql("SELECT COUNT(*) AS n FROM messages WHERE agent_id = ? AND created_at > ? AND direction = 'outbound'", agentId, since)
          )
          .pipe(Effect.map(Option.match({ onNone: () => 0, onSome: (r) => r.n })))

      const hasTextedWorkspace = (workspaceId: string, contact: string) =>
        db
          .first(
            CountRow,
            sql(
              "SELECT COUNT(*) AS n FROM (SELECT 1 FROM messages WHERE workspace_id = ? AND contact = ? AND direction = 'inbound' LIMIT 1)",
              workspaceId,
              contact
            )
          )
          .pipe(Effect.map(Option.match({ onNone: () => false, onSome: (r) => r.n > 0 })))

      return AgentsRepo.of({
        create,
        listForWorkspace,
        find,
        update,
        rotateKey,
        remove,
        authenticate,
        countSentSince,
        hasTextedWorkspace
      })
    })
  )
}

export const HOUR = HOUR_MS
