/**
 * Test helpers (Node only): a `Db` over node:sqlite with the real D1 migrations applied (so the
 * outbox trigger runs exactly as in D1), a settable clock and a scripted `WebhookRuntime`.
 * Node modules are loaded dynamically because the package type-checks against workers-types.
 */
import { Clock, Effect, Layer, Option, Schema } from "effect"
import { Db, type Statement } from "../auth/Db.js"
import { DbError } from "../auth/errors.js"
import { MessagesRepo } from "../messages/MessagesRepo.js"
import { validateWebhookUrl } from "./url.js"
import { type HttpOutcome, WebhookQueueError, WebhookRuntime } from "./WebhookRuntime.js"

type SqlValue = string | number | null | bigint | Uint8Array
interface NodeStatement {
  all(...params: Array<SqlValue>): Array<Record<string, SqlValue>>
  run(...params: Array<SqlValue>): { changes: number | bigint }
}
interface NodeDatabase {
  prepare(sql: string): NodeStatement
  exec(sql: string): void
}

const SQLITE_MODULE = "node:sqlite"
const FS_MODULE = "node:fs"

export const openMemoryDb = async (): Promise<{ readonly db: Db["Service"]; readonly raw: NodeDatabase }> => {
  const { DatabaseSync } = (await import(/* @vite-ignore */ SQLITE_MODULE)) as { DatabaseSync: new (path: string) => NodeDatabase }
  const fs = (await import(/* @vite-ignore */ FS_MODULE)) as {
    readdirSync(path: URL): Array<string>
    readFileSync(path: URL, encoding: "utf8"): string
  }
  const raw = new DatabaseSync(":memory:")
  raw.exec("PRAGMA foreign_keys = ON")
  const dir = new URL("../../../migrations/", import.meta.url)
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    raw.exec(fs.readFileSync(new URL(file, dir), "utf8"))
  }
  const rows = (s: Statement) => raw.prepare(s.sql).all(...s.params).map((r) => ({ ...r }))
  const attempt = <A>(f: () => A) => Effect.try({ try: f, catch: (cause) => new DbError({ cause }) })
  const decode = <T>(schema: Schema.Decoder<T>, values: ReadonlyArray<unknown>) =>
    Schema.decodeUnknownEffect(Schema.Array(schema))(values).pipe(Effect.mapError((cause) => new DbError({ cause })))
  const db: Db["Service"] = {
    all: (schema, s) => attempt(() => rows(s)).pipe(Effect.flatMap((r) => decode(schema, r))),
    first: (schema, s) =>
      attempt(() => rows(s).slice(0, 1)).pipe(
        Effect.flatMap((r) => decode(schema, r)),
        Effect.map((r) => Option.fromNullishOr(r[0]))
      ),
    run: (s) => attempt(() => ({ changes: Number(raw.prepare(s.sql).run(...s.params).changes) })),
    batch: (statements) =>
      attempt(() => {
        raw.exec("BEGIN")
        try {
          for (const s of statements) raw.prepare(s.sql).run(...s.params)
          raw.exec("COMMIT")
        } catch (e) {
          raw.exec("ROLLBACK")
          throw e
        }
      })
  }
  return { db, raw }
}

/** A Clock whose time is whatever `now()` returns. */
export const settableClock = (now: () => number): Clock.Clock => ({
  currentTimeMillisUnsafe: now,
  currentTimeMillis: Effect.sync(now),
  currentTimeNanosUnsafe: () => BigInt(now()) * 1_000_000n,
  currentTimeNanos: Effect.sync(() => BigInt(now()) * 1_000_000n),
  monotonicTimeNanosUnsafe: () => BigInt(now()) * 1_000_000n,
  monotonicTimeNanos: Effect.sync(() => BigInt(now()) * 1_000_000n),
  sleep: () => Effect.void
})

export interface Posted {
  readonly url: string
  readonly headers: Record<string, string>
  readonly body: string
}

/** A WebhookRuntime that records everything and answers POSTs with `respond`. */
export class FakeRuntime {
  readonly posted: Array<Posted> = []
  readonly enqueued: Array<{ readonly deliveryId: string; readonly delaySeconds?: number }> = []
  readonly emails: Array<{ readonly to: string; readonly subject: string; readonly text: string }> = []
  respond: (post: Posted) => HttpOutcome = () => ({ ok: true, statusCode: 200, error: null, snippet: "ok", latencyMs: 5 })
  queueDown = false

  readonly layer = Layer.succeed(
    WebhookRuntime,
    WebhookRuntime.of({
      enqueue: (jobs) =>
        Effect.suspend(() => {
          if (this.queueDown) return Effect.fail(new WebhookQueueError({ detail: "queue down" }))
          this.enqueued.push(...jobs)
          return Effect.void
        }),
      post: (url, headers, body) =>
        Effect.sync(() => {
          const post = { url, headers, body }
          this.posted.push(post)
          return this.respond(post)
        }),
      checkUrl: (raw) => Effect.succeed(validateWebhookUrl(raw, { allowLoopbackHttp: true, blockedHosts: ["api.simline.dev"] })),
      notify: (to, subject, text) => Effect.sync(() => void this.emails.push({ to, subject, text })),
      appUrl: "https://app.simline.test"
    })
  )
}

/** Db + MessagesRepo + the fake runtime + the settable clock, for running engine effects. */
export const engineTestLayer = (db: Db["Service"], runtime: FakeRuntime) =>
  Layer.mergeAll(MessagesRepo.layer.pipe(Layer.provideMerge(Layer.succeed(Db, db))), runtime.layer)
