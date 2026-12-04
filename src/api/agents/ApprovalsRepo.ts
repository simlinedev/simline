import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { newId } from "../auth/crypto.js"
import { Db, type SqlParam, sql } from "../auth/Db.js"
import type { DbError } from "../auth/errors.js"
import { Channel, From } from "../messages/sender.js"

/** A pending approval lapses after this long (the agent can ask again). */
export const APPROVAL_TTL_MS = 60 * 60 * 1000

export const ApprovalStatus = Schema.Literals(["pending", "approved", "denied", "expired", "failed"])
export type ApprovalStatus = typeof ApprovalStatus.Type

export const Approval = Schema.Struct({
  id: Schema.String,
  workspaceId: Schema.String,
  agentId: Schema.String,
  agentName: Schema.String,
  contact: Schema.String,
  /** What will be (or was) sent: the agent's text, or the approver's edit. */
  body: Schema.String,
  /** The agent's text when the approver edited it; otherwise null. */
  originalBody: Schema.NullOr(Schema.String),
  /** The `from` the agent asked for (after policy); null = auto. */
  from: Schema.NullOr(From),
  /** The channel the agent asked for (`sms` unless it asked for iMessage). */
  channel: Channel,
  /** Rules the text broke; empty when the agent always asks. */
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

const FromJson = Schema.fromJsonString(From)
const ReasonsJson = Schema.fromJsonString(Schema.Array(Schema.String))

const ApprovalRow = Schema.Struct({
  id: Schema.String,
  workspace_id: Schema.String,
  agent_id: Schema.String,
  agent_name: Schema.String,
  contact: Schema.String,
  body: Schema.String,
  original_body: Schema.NullOr(Schema.String),
  sender: Schema.NullOr(FromJson),
  channel: Channel,
  reasons: ReasonsJson,
  status: ApprovalStatus,
  message_id: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  decided_by: Schema.NullOr(Schema.String),
  decided_at: Schema.NullOr(Schema.Number),
  created_at: Schema.Number,
  expires_at: Schema.Number
})
type ApprovalRow = typeof ApprovalRow.Type

const COLUMNS = `p.id, p.workspace_id, p.agent_id, a.name AS agent_name, p.contact, p.body, p.original_body, p.sender,
  p.reasons, p.status, p.message_id, p.error, p.decided_by, p.decided_at, p.created_at, p.expires_at, p.channel`
const FROM = "FROM agent_approvals p JOIN agents a ON a.id = p.agent_id"

const iso = (ms: number) => new Date(ms).toISOString()

const toApproval = (row: ApprovalRow): Approval => ({
  id: row.id,
  workspaceId: row.workspace_id,
  agentId: row.agent_id,
  agentName: row.agent_name,
  contact: row.contact,
  body: row.body,
  originalBody: row.original_body,
  from: row.sender,
  channel: row.channel,
  reasons: row.reasons,
  status: row.status,
  messageId: row.message_id,
  error: row.error,
  decidedBy: row.decided_by,
  decidedAt: row.decided_at === null ? null : iso(row.decided_at),
  createdAt: iso(row.created_at),
  expiresAt: iso(row.expires_at)
})

const CountRow = Schema.Struct({ n: Schema.Number })

export interface NewApproval {
  readonly workspaceId: string
  readonly agentId: string
  readonly contact: string
  readonly body: string
  readonly from: From | undefined
  readonly channel?: Channel | undefined
  readonly reasons: ReadonlyArray<string>
}

/**
 * Pending sends waiting for a person. Expiry is lazy: every read first marks pending rows
 * past `expires_at` as `expired`, so nobody can approve a stale text.
 */
export class ApprovalsRepo extends Context.Service<
  ApprovalsRepo,
  {
    create(input: NewApproval): Effect.Effect<Approval, DbError>
    find(workspaceId: string, id: string): Effect.Effect<Option.Option<Approval>, DbError>
    list(
      workspaceId: string,
      status: ApprovalStatus | undefined,
      limit: number
    ): Effect.Effect<ReadonlyArray<Approval>, DbError>
    countPending(workspaceId: string): Effect.Effect<number, DbError>
    /**
     * Moves a live pending approval to `approved` (optionally with an edited body). None when
     * it is no longer pending (decided, expired) — only one approver wins. `userId` is null when
     * the decision came from outside the dashboard (a linked Telegram chat).
     */
    approve(workspaceId: string, id: string, userId: string | null, body: string | undefined): Effect.Effect<Option.Option<Approval>, DbError>
    deny(workspaceId: string, id: string, userId: string | null): Effect.Effect<Option.Option<Approval>, DbError>
    /** After approving: the message it became, or why it couldn't be sent (`failed`). */
    recordOutcome(id: string, outcome: { readonly messageId: string } | { readonly error: string }): Effect.Effect<void, DbError>
  }
>()("simline/api/agents/ApprovalsRepo") {
  static readonly layer = Layer.effect(
    ApprovalsRepo,
    Effect.gen(function* () {
      const db = yield* Db

      const expire = Effect.fn("ApprovalsRepo.expire")(function* (workspaceId: string) {
        const now = yield* Clock.currentTimeMillis
        yield* db.run(
          sql(
            "UPDATE agent_approvals SET status = 'expired' WHERE workspace_id = ? AND status = 'pending' AND expires_at <= ?",
            workspaceId,
            now
          )
        )
      })

      const find = Effect.fn("ApprovalsRepo.find")(function* (workspaceId: string, id: string) {
        yield* expire(workspaceId)
        const row = yield* db.first(ApprovalRow, sql(`SELECT ${COLUMNS} ${FROM} WHERE p.id = ? AND p.workspace_id = ?`, id, workspaceId))
        return Option.map(row, toApproval)
      })

      const create = Effect.fn("ApprovalsRepo.create")(function* (input: NewApproval) {
        const now = yield* Clock.currentTimeMillis
        const id = newId("apr")
        yield* db.run(
          sql(
            `INSERT INTO agent_approvals (id, workspace_id, agent_id, contact, body, sender, reasons, status, created_at, expires_at, channel)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
            id,
            input.workspaceId,
            input.agentId,
            input.contact,
            input.body,
            input.from === undefined ? null : JSON.stringify(input.from),
            JSON.stringify(input.reasons),
            now,
            now + APPROVAL_TTL_MS,
            input.channel ?? "sms"
          )
        )
        const created = yield* find(input.workspaceId, id)
        if (Option.isNone(created)) return yield* Effect.die(new Error(`approval ${id} missing after insert`))
        return created.value
      })

      const list = Effect.fn("ApprovalsRepo.list")(function* (workspaceId: string, status: ApprovalStatus | undefined, limit: number) {
        yield* expire(workspaceId)
        const params: Array<SqlParam> = [workspaceId]
        let where = "p.workspace_id = ?"
        if (status !== undefined) {
          where += " AND p.status = ?"
          params.push(status)
        }
        const rows = yield* db.all(
          ApprovalRow,
          // Pending: oldest first (a queue). Anything else: most recent first (a log).
          sql(
            `SELECT ${COLUMNS} ${FROM} WHERE ${where} ORDER BY ${status === "pending" ? "p.created_at ASC" : "COALESCE(p.decided_at, p.created_at) DESC"}, p.id LIMIT ?`,
            ...params,
            limit
          )
        )
        return rows.map(toApproval)
      })

      const countPending = Effect.fn("ApprovalsRepo.countPending")(function* (workspaceId: string) {
        const now = yield* Clock.currentTimeMillis
        const row = yield* db.first(
          CountRow,
          sql(
            "SELECT COUNT(*) AS n FROM agent_approvals WHERE workspace_id = ? AND status = 'pending' AND expires_at > ?",
            workspaceId,
            now
          )
        )
        return Option.match(row, { onNone: () => 0, onSome: (r) => r.n })
      })

      const decide = Effect.fn("ApprovalsRepo.decide")(function* (
        workspaceId: string,
        id: string,
        userId: string | null,
        status: "approved" | "denied",
        body: string | undefined
      ) {
        const now = yield* Clock.currentTimeMillis
        const won = yield* db.run(
          sql(
            `UPDATE agent_approvals SET status = ?1, decided_by = ?2, decided_at = ?3,
               original_body = CASE WHEN ?4 IS NOT NULL AND ?4 <> body THEN body ELSE NULL END,
               body = COALESCE(?4, body)
             WHERE id = ?5 AND workspace_id = ?6 AND status = 'pending' AND expires_at > ?3`,
            status,
            userId,
            now,
            body ?? null,
            id,
            workspaceId
          )
        )
        if (won.changes === 0) return Option.none<Approval>()
        return yield* find(workspaceId, id)
      })

      const recordOutcome = (id: string, outcome: { readonly messageId: string } | { readonly error: string }) =>
        db
          .run(
            "messageId" in outcome
              ? sql("UPDATE agent_approvals SET message_id = ? WHERE id = ?", outcome.messageId, id)
              : sql("UPDATE agent_approvals SET status = 'failed', error = ? WHERE id = ?", outcome.error, id)
          )
          .pipe(Effect.asVoid)

      return ApprovalsRepo.of({
        create,
        find,
        list,
        countPending,
        approve: (workspaceId, id, userId, body) => decide(workspaceId, id, userId, "approved", body),
        deny: (workspaceId, id, userId) => decide(workspaceId, id, userId, "denied", undefined),
        recordOutcome
      })
    })
  )
}
