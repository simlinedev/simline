import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { newId } from "./crypto.js"
import { Db, sql } from "./Db.js"
import type { DbError } from "./errors.js"

export const Role = Schema.Literals(["owner", "member"])
export type Role = typeof Role.Type

export const WorkspaceSummary = Schema.Struct({ id: Schema.String, name: Schema.String, role: Role })
export type WorkspaceSummary = typeof WorkspaceSummary.Type

export const Member = Schema.Struct({
  userId: Schema.String,
  email: Schema.String,
  name: Schema.NullOr(Schema.String),
  role: Role
})
export type Member = typeof Member.Type

const RoleRow = Schema.Struct({ role: Role })
const CountRow = Schema.Struct({ n: Schema.Number })

/** Workspaces and their owner/member roles. */
export class WorkspacesRepo extends Context.Service<
  WorkspacesRepo,
  {
    listForUser(userId: string): Effect.Effect<ReadonlyArray<WorkspaceSummary>, DbError>
    roleOf(workspaceId: string, userId: string): Effect.Effect<Option.Option<Role>, DbError>
    create(ownerId: string, name: string): Effect.Effect<WorkspaceSummary, DbError>
    listMembers(workspaceId: string): Effect.Effect<ReadonlyArray<Member>, DbError>
    /** Adds (or changes the role of) an existing user. */
    upsertMember(workspaceId: string, userId: string, role: Role): Effect.Effect<void, DbError>
    removeMember(workspaceId: string, userId: string): Effect.Effect<void, DbError>
    ownerCount(workspaceId: string): Effect.Effect<number, DbError>
  }
>()("simline/api/auth/WorkspacesRepo") {
  static readonly layer = Layer.effect(
    WorkspacesRepo,
    Effect.gen(function* () {
      const db = yield* Db

      const listForUser = (userId: string) =>
        db.all(
          WorkspaceSummary,
          sql(
            "SELECT w.id, w.name, m.role FROM members m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = ? ORDER BY w.created_at",
            userId
          )
        )

      const roleOf = (workspaceId: string, userId: string) =>
        db
          .first(RoleRow, sql("SELECT role FROM members WHERE workspace_id = ? AND user_id = ?", workspaceId, userId))
          .pipe(Effect.map(Option.map((r) => r.role)))

      const create = Effect.fn("WorkspacesRepo.create")(function* (ownerId: string, name: string) {
        const now = yield* Clock.currentTimeMillis
        const id = newId("ws")
        yield* db.batch([
          sql("INSERT INTO workspaces (id, name, created_at) VALUES (?, ?, ?)", id, name, now),
          sql("INSERT INTO members (workspace_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)", id, ownerId, now)
        ])
        return { id, name, role: "owner" as const }
      })

      const listMembers = (workspaceId: string) =>
        db.all(
          Member,
          sql(
            "SELECT u.id AS userId, u.email, u.name, m.role FROM members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? ORDER BY m.created_at",
            workspaceId
          )
        )

      const upsertMember = Effect.fn("WorkspacesRepo.upsertMember")(function* (workspaceId: string, userId: string, role: Role) {
        const now = yield* Clock.currentTimeMillis
        yield* db.run(
          sql(
            "INSERT INTO members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(workspace_id, user_id) DO UPDATE SET role = excluded.role",
            workspaceId,
            userId,
            role,
            now
          )
        )
      })

      const removeMember = (workspaceId: string, userId: string) =>
        db.run(sql("DELETE FROM members WHERE workspace_id = ? AND user_id = ?", workspaceId, userId)).pipe(Effect.asVoid)

      const ownerCount = (workspaceId: string) =>
        db
          .first(CountRow, sql("SELECT COUNT(*) AS n FROM members WHERE workspace_id = ? AND role = 'owner'", workspaceId))
          .pipe(Effect.map(Option.match({ onNone: () => 0, onSome: (r) => r.n })))

      return WorkspacesRepo.of({ listForUser, roleOf, create, listMembers, upsertMember, removeMember, ownerCount })
    })
  )
}
