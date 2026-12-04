import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { newId, randomToken, sha256Hex } from "../auth/crypto.js"
import { Db, sql } from "../auth/Db.js"
import type { DbError } from "../auth/errors.js"

/** Every API key starts with this, so leaked keys are easy to spot (and to scan for). */
export const API_KEY_PREFIX = "sl_live_"
/** How much of the key is kept in clear for display (`sl_live_AbCd`). */
const DISPLAY_PREFIX_LENGTH = API_KEY_PREFIX.length + 4
/** `last_used_at` is written at most this often per key. */
const LAST_USED_RESOLUTION_MS = 60_000

export const Scope = Schema.Literals(["send", "read"])
export type Scope = typeof Scope.Type
export const ALL_SCOPES: ReadonlyArray<Scope> = ["send", "read"]

export const ApiKey = Schema.Struct({
  id: Schema.String,
  workspaceId: Schema.String,
  name: Schema.String,
  prefix: Schema.String,
  scopes: Schema.Array(Scope),
  createdBy: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  lastUsedAt: Schema.NullOr(Schema.String)
})
export type ApiKey = typeof ApiKey.Type

/** The workspace and scopes behind a valid `Bearer sl_live_…` key. */
export interface ApiKeyPrincipal {
  readonly id: string
  readonly workspaceId: string
  readonly scopes: ReadonlyArray<Scope>
}

const KeyRow = Schema.Struct({
  id: Schema.String,
  workspace_id: Schema.String,
  name: Schema.String,
  prefix: Schema.String,
  scopes: Schema.String,
  created_by: Schema.NullOr(Schema.String),
  created_at: Schema.Number,
  last_used_at: Schema.NullOr(Schema.Number)
})
type KeyRow = typeof KeyRow.Type

const KEY_COLUMNS = "id, workspace_id, name, prefix, scopes, created_by, created_at, last_used_at"

const parseScopes = (value: string): ReadonlyArray<Scope> =>
  ALL_SCOPES.filter((scope) => value.split(" ").includes(scope))

const iso = (ms: number) => new Date(ms).toISOString()

const toApiKey = (row: KeyRow): ApiKey => ({
  id: row.id,
  workspaceId: row.workspace_id,
  name: row.name,
  prefix: row.prefix,
  scopes: parseScopes(row.scopes),
  createdBy: row.created_by,
  createdAt: iso(row.created_at),
  lastUsedAt: row.last_used_at === null ? null : iso(row.last_used_at)
})

/** API keys: created once (the raw key is returned only then), listed, revoked. */
export class ApiKeysRepo extends Context.Service<
  ApiKeysRepo,
  {
    /** Creates a key and returns it with the raw secret; only its SHA-256 is stored. */
    create(input: {
      readonly workspaceId: string
      readonly name: string
      readonly scopes: ReadonlyArray<Scope>
      readonly createdBy: string
    }): Effect.Effect<ApiKey & { readonly key: string }, DbError>
    listForWorkspace(workspaceId: string): Effect.Effect<ReadonlyArray<ApiKey>, DbError>
    /** A live (unrevoked) key by id. */
    find(id: string): Effect.Effect<Option.Option<ApiKey>, DbError>
    revoke(id: string): Effect.Effect<void, DbError>
    /** Resolves a raw key and records its use (throttled to once a minute). */
    authenticate(key: string): Effect.Effect<Option.Option<ApiKeyPrincipal>, DbError>
  }
>()("simline/api/keys/ApiKeysRepo") {
  static readonly layer = Layer.effect(
    ApiKeysRepo,
    Effect.gen(function* () {
      const db = yield* Db

      const create = Effect.fn("ApiKeysRepo.create")(function* (input: {
        readonly workspaceId: string
        readonly name: string
        readonly scopes: ReadonlyArray<Scope>
        readonly createdBy: string
      }) {
        const now = yield* Clock.currentTimeMillis
        const id = newId("key")
        const key = `${API_KEY_PREFIX}${randomToken(32)}`
        const prefix = key.slice(0, DISPLAY_PREFIX_LENGTH)
        const scopes = ALL_SCOPES.filter((s) => input.scopes.includes(s))
        yield* db.run(
          sql(
            `INSERT INTO api_keys (id, workspace_id, name, prefix, token_hash, scopes, created_by, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            id,
            input.workspaceId,
            input.name,
            prefix,
            yield* Effect.promise(() => sha256Hex(key)),
            scopes.join(" "),
            input.createdBy,
            now
          )
        )
        return {
          id,
          workspaceId: input.workspaceId,
          name: input.name,
          prefix,
          scopes,
          createdBy: input.createdBy,
          createdAt: iso(now),
          lastUsedAt: null,
          key
        }
      })

      const listForWorkspace = (workspaceId: string) =>
        db
          .all(
            KeyRow,
            sql(
              `SELECT ${KEY_COLUMNS} FROM api_keys WHERE workspace_id = ? AND revoked_at IS NULL ORDER BY created_at DESC, id DESC`,
              workspaceId
            )
          )
          .pipe(Effect.map((rows) => rows.map(toApiKey)))

      const find = (id: string) =>
        db
          .first(KeyRow, sql(`SELECT ${KEY_COLUMNS} FROM api_keys WHERE id = ? AND revoked_at IS NULL`, id))
          .pipe(Effect.map(Option.map(toApiKey)))

      const revoke = Effect.fn("ApiKeysRepo.revoke")(function* (id: string) {
        const now = yield* Clock.currentTimeMillis
        yield* db.run(sql("UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", now, id))
      })

      const authenticate = Effect.fn("ApiKeysRepo.authenticate")(function* (key: string) {
        if (!key.startsWith(API_KEY_PREFIX)) return Option.none<ApiKeyPrincipal>()
        const row = yield* db.first(
          KeyRow,
          sql(
            `SELECT ${KEY_COLUMNS} FROM api_keys WHERE token_hash = ? AND revoked_at IS NULL`,
            yield* Effect.promise(() => sha256Hex(key))
          )
        )
        if (Option.isNone(row)) return Option.none<ApiKeyPrincipal>()
        const now = yield* Clock.currentTimeMillis
        if (row.value.last_used_at === null || row.value.last_used_at <= now - LAST_USED_RESOLUTION_MS) {
          yield* db.run(sql("UPDATE api_keys SET last_used_at = ? WHERE id = ?", now, row.value.id))
        }
        return Option.some<ApiKeyPrincipal>({
          id: row.value.id,
          workspaceId: row.value.workspace_id,
          scopes: parseScopes(row.value.scopes)
        })
      })

      return ApiKeysRepo.of({ create, listForWorkspace, find, revoke, authenticate })
    })
  )
}
