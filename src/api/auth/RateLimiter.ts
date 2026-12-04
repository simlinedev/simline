import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { Db, sql } from "./Db.js"
import { type DbError, RateLimited } from "./errors.js"

export interface RateLimit {
  /** Bucket name, e.g. "pairing-claim". */
  readonly name: string
  readonly limit: number
  readonly windowMs: number
}

/** 10 claim attempts per IP per 10 minutes: plenty for a person, useless for guessing codes. */
export const PAIRING_CLAIM_LIMIT: RateLimit = { name: "pairing-claim", limit: 10, windowMs: 10 * 60 * 1000 }
/** Magic-link emails per IP. */
export const EMAIL_SIGN_IN_LIMIT: RateLimit = { name: "email-sign-in", limit: 5, windowMs: 10 * 60 * 1000 }

const CountRow = Schema.Struct({ count: Schema.Number })

/**
 * Exact fixed-window counters in D1. Chosen over the Workers rate-limiting binding because
 * that one is per-colo and approximate, and pairing codes are a small keyspace.
 */
export class RateLimiter extends Context.Service<
  RateLimiter,
  { hit(limit: RateLimit, subject: string): Effect.Effect<void, DbError | RateLimited> }
>()("simline/api/auth/RateLimiter") {
  static readonly layer = Layer.effect(
    RateLimiter,
    Effect.gen(function* () {
      const db = yield* Db
      const hit = Effect.fn("RateLimiter.hit")(function* (limit: RateLimit, subject: string) {
        const now = yield* Clock.currentTimeMillis
        const windowStart = now - (now % limit.windowMs)
        const key = `${limit.name}:${subject}`
        yield* db.run(sql("DELETE FROM rate_limits WHERE key = ? AND window_start < ?", key, windowStart))
        const row = yield* db.first(
          CountRow,
          sql(
            "INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1) ON CONFLICT(key, window_start) DO UPDATE SET count = count + 1 RETURNING count",
            key,
            windowStart
          )
        )
        const count = Option.match(row, { onNone: () => 0, onSome: (r) => r.count })
        if (count > limit.limit) {
          return yield* new RateLimited({ retryAfterSeconds: Math.ceil((windowStart + limit.windowMs - now) / 1000) })
        }
      })
      return RateLimiter.of({ hit })
    })
  )

  /** Never limits. For unit tests of handlers that don't care about limits. */
  static readonly layerNoop = Layer.succeed(RateLimiter, RateLimiter.of({ hit: () => Effect.void }))
}
