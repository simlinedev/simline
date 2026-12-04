import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { newId, randomToken, sha256Hex } from "./crypto.js"
import { Db, sql } from "./Db.js"
import type { DbError } from "./errors.js"

export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const MAGIC_LINK_TTL_MS = 15 * 60 * 1000

export const User = Schema.Struct({
  id: Schema.String,
  email: Schema.String,
  name: Schema.NullOr(Schema.String)
})
export type User = typeof User.Type

export type OAuthProviderName = "google" | "github"

const EmailRow = Schema.Struct({ email: Schema.String })
const IdRow = Schema.Struct({ id: Schema.String })
const WorkspaceIdRow = Schema.Struct({ workspace_id: Schema.String })

const hash = (value: string) => Effect.promise(() => sha256Hex(value))

/** Users, linked OAuth identities, sessions and magic links. */
export class AccountsRepo extends Context.Service<
  AccountsRepo,
  {
    findUserByEmail(email: string): Effect.Effect<Option.Option<User>, DbError>
    /** Finds the user for this email, or creates them with a personal workspace they own. */
    findOrCreateUser(email: string, name: string | null): Effect.Effect<User, DbError>
    findUserByOAuth(provider: OAuthProviderName, accountId: string): Effect.Effect<Option.Option<User>, DbError>
    linkOAuth(provider: OAuthProviderName, accountId: string, userId: string): Effect.Effect<void, DbError>
    /** Creates a session and returns the raw session id (only its hash is stored). */
    createSession(userId: string): Effect.Effect<string, DbError>
    findSessionUser(sessionId: string): Effect.Effect<Option.Option<User>, DbError>
    deleteSession(sessionId: string): Effect.Effect<void, DbError>
    /** Creates a single-use magic link token for `email` and returns the raw token. */
    createMagicLink(email: string): Effect.Effect<string, DbError>
    /** Atomically marks the token used; returns its email when it was valid and unused. */
    consumeMagicLink(token: string): Effect.Effect<Option.Option<string>, DbError>
    /** The workspaces `deleteAccount` would delete: those the user is the only owner of. */
    soleOwnedWorkspaces(userId: string): Effect.Effect<ReadonlyArray<string>, DbError>
    /**
     * Deletes the user, every workspace they solely own (devices, tokens and codes cascade) and
     * their memberships elsewhere. Returns the ids of devices that were removed.
     */
    deleteAccount(userId: string): Effect.Effect<ReadonlyArray<string>, DbError>
  }
>()("simline/api/auth/AccountsRepo") {
  static readonly layer = Layer.effect(
    AccountsRepo,
    Effect.gen(function* () {
      const db = yield* Db

      const findUserByEmail = (email: string) =>
        db.first(User, sql("SELECT id, email, name FROM users WHERE email = ?", email.toLowerCase()))

      const findOrCreateUser = Effect.fn("AccountsRepo.findOrCreateUser")(function* (email: string, name: string | null) {
        const normalized = email.toLowerCase()
        const existing = yield* findUserByEmail(normalized)
        if (Option.isSome(existing)) return existing.value
        const now = yield* Clock.currentTimeMillis
        const userId = newId("usr")
        const workspaceId = newId("ws")
        const workspaceName = `${name ?? normalized.split("@")[0] ?? "My"}'s workspace`
        yield* db.batch([
          sql("INSERT INTO users (id, email, name, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(email) DO NOTHING", userId, normalized, name, now),
          sql(
            "INSERT INTO workspaces (id, name, created_at) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM users WHERE id = ?)",
            workspaceId,
            workspaceName,
            now,
            userId
          ),
          sql(
            "INSERT INTO members (workspace_id, user_id, role, created_at) SELECT ?, ?, 'owner', ? WHERE EXISTS (SELECT 1 FROM users WHERE id = ?)",
            workspaceId,
            userId,
            now,
            userId
          )
        ])
        // Re-read: a concurrent sign-in for the same email may have won the insert.
        const created = yield* findUserByEmail(normalized)
        return Option.getOrElse(created, () => ({ id: userId, email: normalized, name }))
      })

      const findUserByOAuth = (provider: OAuthProviderName, accountId: string) =>
        db.first(
          User,
          sql(
            "SELECT u.id, u.email, u.name FROM oauth_accounts o JOIN users u ON u.id = o.user_id WHERE o.provider = ? AND o.provider_account_id = ?",
            provider,
            accountId
          )
        )

      const linkOAuth = Effect.fn("AccountsRepo.linkOAuth")(function* (provider: OAuthProviderName, accountId: string, userId: string) {
        const now = yield* Clock.currentTimeMillis
        yield* db.run(
          sql(
            "INSERT INTO oauth_accounts (provider, provider_account_id, user_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
            provider,
            accountId,
            userId,
            now
          )
        )
      })

      const createSession = Effect.fn("AccountsRepo.createSession")(function* (userId: string) {
        const now = yield* Clock.currentTimeMillis
        const sessionId = randomToken()
        yield* db.batch([
          sql("DELETE FROM sessions WHERE user_id = ? AND expires_at <= ?", userId, now),
          sql(
            "INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
            yield* hash(sessionId),
            userId,
            now,
            now + SESSION_TTL_MS
          )
        ])
        return sessionId
      })

      const findSessionUser = Effect.fn("AccountsRepo.findSessionUser")(function* (sessionId: string) {
        const now = yield* Clock.currentTimeMillis
        return yield* db.first(
          User,
          sql(
            "SELECT u.id, u.email, u.name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?",
            yield* hash(sessionId),
            now
          )
        )
      })

      const deleteSession = Effect.fn("AccountsRepo.deleteSession")(function* (sessionId: string) {
        yield* db.run(sql("DELETE FROM sessions WHERE token_hash = ?", yield* hash(sessionId)))
      })

      const createMagicLink = Effect.fn("AccountsRepo.createMagicLink")(function* (email: string) {
        const now = yield* Clock.currentTimeMillis
        const token = randomToken()
        yield* db.batch([
          sql("DELETE FROM magic_links WHERE expires_at <= ?", now),
          sql(
            "INSERT INTO magic_links (token_hash, email, created_at, expires_at) VALUES (?, ?, ?, ?)",
            yield* hash(token),
            email.toLowerCase(),
            now,
            now + MAGIC_LINK_TTL_MS
          )
        ])
        return token
      })

      const consumeMagicLink = Effect.fn("AccountsRepo.consumeMagicLink")(function* (token: string) {
        const now = yield* Clock.currentTimeMillis
        const row = yield* db.first(
          EmailRow,
          sql(
            "UPDATE magic_links SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING email",
            now,
            yield* hash(token),
            now
          )
        )
        return Option.map(row, (r) => r.email)
      })

      // Workspaces where this user is the only owner. Co-owned workspaces stay with the
      // remaining owners; the user just leaves them.
      const owned = `SELECT m.workspace_id FROM members m WHERE m.user_id = ? AND m.role = 'owner'
          AND NOT EXISTS (SELECT 1 FROM members o WHERE o.workspace_id = m.workspace_id AND o.role = 'owner' AND o.user_id != m.user_id)`

      const soleOwnedWorkspaces = Effect.fn("AccountsRepo.soleOwnedWorkspaces")(function* (userId: string) {
        const rows = yield* db.all(WorkspaceIdRow, sql(owned, userId))
        return rows.map((r) => r.workspace_id)
      })

      const deleteAccount = Effect.fn("AccountsRepo.deleteAccount")(function* (userId: string) {
        const devices = yield* db.all(IdRow, sql(`SELECT id FROM devices WHERE workspace_id IN (${owned})`, userId))
        const user = yield* db.first(EmailRow, sql("SELECT email FROM users WHERE id = ?", userId))
        yield* db.batch([
          // Workspaces the user solely owns go entirely: members, devices, device tokens and
          // pairing codes cascade from the workspace row.
          sql(`DELETE FROM workspaces WHERE id IN (${owned})`, userId),
          // Sessions, memberships elsewhere and OAuth links cascade from the user row.
          sql("DELETE FROM users WHERE id = ?", userId),
          sql("DELETE FROM magic_links WHERE email = ?", Option.match(user, { onNone: () => "", onSome: (u) => u.email }))
        ])
        return devices.map((d) => d.id)
      })

      return AccountsRepo.of({
        findUserByEmail,
        findOrCreateUser,
        findUserByOAuth,
        linkOAuth,
        createSession,
        findSessionUser,
        deleteSession,
        createMagicLink,
        consumeMagicLink,
        soleOwnedWorkspaces,
        deleteAccount
      })
    })
  )
}
