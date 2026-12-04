import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { newId } from "../auth/crypto.js"
import { Db, sql } from "../auth/Db.js"
import type { DbError } from "../auth/errors.js"

/** Diagnostics uploads are capped per device per day. */
export const DIAGNOSTICS_PER_DAY = 10
/** Uploaded diagnostics are deleted after this long. */
export const DIAGNOSTICS_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
/** Largest upload accepted (the app sends the newest part of its log, up to this). */
export const MAX_DIAGNOSTICS_LENGTH = 1_000_000

/** `POST /v1/devices/{id}/diagnostics` (the app, "Send to Simline support"). */
export const DiagnosticsUpload = Schema.Struct({
  text: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_DIAGNOSTICS_LENGTH)))
})

/**
 * `device_diagnostics` (migration 0017): logs a user chose to send to support. The
 * app masks numbers and leaves out message text and tokens.
 */
export class DiagnosticsRepo extends Context.Service<
  DiagnosticsRepo,
  {
    /** Stores an upload; None when the device already sent {@link DIAGNOSTICS_PER_DAY} today. */
    add(
      deviceId: string,
      workspaceId: string,
      content: string
    ): Effect.Effect<Option.Option<{ readonly id: string; readonly createdAt: number }>, DbError>
    /** Deletes uploads older than {@link DIAGNOSTICS_RETENTION_MS}; returns how many. */
    prune(): Effect.Effect<number, DbError>
  }
>()("simline/api/devices/DiagnosticsRepo") {
  static readonly layer = Layer.effect(
    DiagnosticsRepo,
    Effect.gen(function* () {
      const db = yield* Db

      const add = Effect.fn("DiagnosticsRepo.add")(function* (deviceId: string, workspaceId: string, content: string) {
        const now = yield* Clock.currentTimeMillis
        const recent = yield* db.first(
          Schema.Struct({ n: Schema.Number }),
          sql("SELECT COUNT(*) AS n FROM device_diagnostics WHERE device_id = ? AND created_at > ?", deviceId, now - 24 * 60 * 60 * 1000)
        )
        if (Option.isSome(recent) && recent.value.n >= DIAGNOSTICS_PER_DAY) return Option.none()
        const id = newId("diag")
        yield* db.batch([
          sql("DELETE FROM device_diagnostics WHERE created_at < ?", now - DIAGNOSTICS_RETENTION_MS),
          sql(
            "INSERT INTO device_diagnostics (id, device_id, workspace_id, size_bytes, content, created_at) VALUES (?, ?, ?, ?, ?, ?)",
            id,
            deviceId,
            workspaceId,
            new TextEncoder().encode(content).length,
            content,
            now
          )
        ])
        return Option.some({ id, createdAt: now })
      })

      const prune = Effect.fn("DiagnosticsRepo.prune")(function* () {
        const now = yield* Clock.currentTimeMillis
        return (yield* db.run(sql("DELETE FROM device_diagnostics WHERE created_at < ?", now - DIAGNOSTICS_RETENTION_MS))).changes
      })

      return DiagnosticsRepo.of({ add, prune })
    })
  )
}
