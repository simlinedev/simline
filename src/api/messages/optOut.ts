import { Effect, Option, Schema } from "effect"
import { Db, sql } from "../auth/Db.js"

/**
 * Global STOP handling. An inbound text that is exactly one of the stop words
 * (case-insensitive, surrounding whitespace and punctuation ignored) opts the contact out of
 * the workspace; a start word opts them back in. `assertCanSend` refuses every send to an
 * opted-out contact, whoever the caller is. Table: `contact_opt_outs` (migrations/0006_ai.sql).
 */

export const STOP_WORDS = ["STOP", "STOPALL", "UNSUBSCRIBE", "END", "QUIT", "CANCEL", "ARRET", "ARRÊT", "SAIR", "PARAR", "CANCELAR", "DESCADASTRAR"] as const
export const START_WORDS = ["START", "UNSTOP"] as const

export type OptKeyword = { readonly kind: "stop" | "start"; readonly keyword: string }

/** The opt-out keyword a whole message is, if any. "Stop by tomorrow?" is not one. */
export const classifyOptKeyword = (body: string): OptKeyword | null => {
  const word = body
    .normalize("NFC")
    .trim()
    .replace(/^[\s"'“”‘’.!?¡¿,;:()-]+|[\s"'“”‘’.!?¡¿,;:()-]+$/gu, "")
    .toLocaleUpperCase("fr")
  if ((STOP_WORDS as ReadonlyArray<string>).includes(word)) return { kind: "stop", keyword: word }
  if ((START_WORDS as ReadonlyArray<string>).includes(word)) return { kind: "start", keyword: word }
  return null
}

/**
 * Records an opt-out change from an inbound text. Idempotent and order-safe: only a change
 * newer than the stored one (by receive time) replaces it.
 */
export const recordOptChange = Effect.fn("optOut.record")(function* (input: {
  readonly workspaceId: string
  readonly contact: string
  readonly keyword: OptKeyword
  readonly messageId: string
  readonly at: number
}) {
  yield* (yield* Db).run(
    sql(
      `INSERT INTO contact_opt_outs (workspace_id, contact, opted_out, keyword, message_id, changed_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT(workspace_id, contact) DO UPDATE SET
         opted_out = excluded.opted_out, keyword = excluded.keyword, message_id = excluded.message_id,
         changed_at = excluded.changed_at
       WHERE excluded.changed_at > contact_opt_outs.changed_at
          OR (excluded.changed_at = contact_opt_outs.changed_at AND excluded.message_id > contact_opt_outs.message_id)`,
      input.workspaceId,
      input.contact,
      input.keyword.kind === "stop" ? 1 : 0,
      input.keyword.keyword,
      input.messageId,
      input.at
    )
  )
})

const OptOutRow = Schema.Struct({ keyword: Schema.String, changed_at: Schema.Number })

/** When and how the contact opted out of this workspace; none if they can be texted. */
export const findOptOut = Effect.fn("optOut.find")(function* (workspaceId: string, contact: string) {
  const row = yield* (yield* Db).first(
    OptOutRow,
    sql(
      "SELECT keyword, changed_at FROM contact_opt_outs WHERE workspace_id = ? AND contact = ? AND opted_out = 1",
      workspaceId,
      contact
    )
  )
  return Option.map(row, (r) => ({ keyword: r.keyword, at: new Date(r.changed_at).toISOString() }))
})
