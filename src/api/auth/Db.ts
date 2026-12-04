import { Context, Effect, Layer, Option, Schema } from "effect"
import { DbError } from "./errors.js"

export type SqlParam = string | number | null

/** A statement to run inside `Db.batch` (one D1 transaction). */
export interface Statement {
  readonly sql: string
  readonly params: ReadonlyArray<SqlParam>
}

export const sql = (text: string, ...params: ReadonlyArray<SqlParam>): Statement => ({ sql: text, params })

/**
 * Effect wrapper around the `DB` D1 binding. Every row read is decoded with a Schema, so a
 * schema drift fails loudly as a `DbError` instead of leaking `unknown` into handlers.
 */
export class Db extends Context.Service<
  Db,
  {
    all<T>(schema: Schema.Decoder<T>, statement: Statement): Effect.Effect<ReadonlyArray<T>, DbError>
    first<T>(schema: Schema.Decoder<T>, statement: Statement): Effect.Effect<Option.Option<T>, DbError>
    run(statement: Statement): Effect.Effect<{ readonly changes: number }, DbError>
    /** Runs all statements atomically (D1 batches are transactions). */
    batch(statements: ReadonlyArray<Statement>): Effect.Effect<void, DbError>
  }
>()("simline/api/auth/Db") {
  static readonly layer = (d1: D1Database): Layer.Layer<Db> =>
    Layer.succeed(Db, Db.of(make(d1)))
}

const make = (d1: D1Database): Db["Service"] => {
  const prepare = (s: Statement) => d1.prepare(s.sql).bind(...s.params)
  const attempt = <A>(f: () => Promise<A>) => Effect.tryPromise({ try: f, catch: (cause) => new DbError({ cause }) })
  const decodeAll = <T>(schema: Schema.Decoder<T>, rows: ReadonlyArray<unknown>) =>
    Schema.decodeUnknownEffect(Schema.Array(schema))(rows).pipe(Effect.mapError((cause) => new DbError({ cause })))

  return {
    all: (schema, statement) =>
      attempt(() => prepare(statement).all()).pipe(Effect.flatMap((result) => decodeAll(schema, result.results))),
    first: (schema, statement) =>
      attempt(() => prepare(statement).all()).pipe(
        Effect.flatMap((result) => decodeAll(schema, result.results.slice(0, 1))),
        Effect.map((rows) => Option.fromNullishOr(rows[0]))
      ),
    run: (statement) => attempt(() => prepare(statement).run()).pipe(Effect.map((r) => ({ changes: r.meta.changes }))),
    batch: (statements) =>
      statements.length === 0 ? Effect.void : attempt(() => d1.batch(statements.map(prepare))).pipe(Effect.asVoid)
  }
}
