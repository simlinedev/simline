/**
 * Sending one notification email, at most once per event and recipient.
 *
 * 1. The recipient's preferences: an opted-out category is logged as `skipped`, not sent.
 * 2. The log row is claimed by its idempotency key (unique) before anything is sent, so two
 *    workers seeing the same event (queue redelivery, overlapping cron runs) never both email.
 *    A `failed` row can be claimed again, up to {@link MAX_ATTEMPTS}.
 * 3. Every email carries a signed unsubscribe link for its category, the
 *    `List-Unsubscribe` / `List-Unsubscribe-Post` (one-click, RFC 8058) headers and a link to
 *    the preferences page. Nothing is tracked: no pixels, no redirecting links.
 */
import { Clock, Effect, Option, Schema } from "effect"
import { newId } from "../auth/crypto.js"
import { Db, sql } from "../auth/Db.js"
import type { DbError } from "../auth/errors.js"
import { EmailSender } from "../auth/providers/EmailSender.js"
import { NotificationsConfig } from "./config.js"
import { CATEGORY_KEY, type Category, getSettings } from "./preferences.js"
import { type EmailContent, renderEmail } from "./render.js"
import { signUnsubscribeToken } from "./token.js"

export type NotificationKind = "welcome" | "phone_unreachable" | "first_delivered" | "usage_warning" | "weekly_summary"

export const MAX_ATTEMPTS = 3

export interface Recipient {
  readonly id: string
  readonly email: string
  readonly name: string | null
}

export interface Notification {
  /** Unique per event and recipient, e.g. `welcome:usr_…`. */
  readonly key: string
  readonly kind: NotificationKind
  readonly category: Category
  readonly userId: string
  readonly workspaceId: string | null
  /** What it is about (device, message, period), for lookups and the log. */
  readonly ref: string | null
  /** Footer line: why this person gets it. */
  readonly reason: string
  readonly content: (recipient: Recipient) => EmailContent
}

export type Outcome = "sent" | "skipped" | "duplicate" | "failed" | "no_recipient"

const UNSUBSCRIBE_LABEL: Record<Category, string> = {
  onboarding: "Unsubscribe from getting-started emails",
  phone_alerts: "Turn off phone alerts",
  usage: "Turn off usage warnings",
  weekly_summary: "Unsubscribe from the weekly summary"
}

export const preferencesUrl = (appUrl: string) => `${appUrl}/account/notifications`

export const unsubscribeUrl = (apiOrigin: string, token: string) => `${apiOrigin}/v1/notifications/unsubscribe?t=${encodeURIComponent(token)}`

const UserRow = Schema.Struct({ id: Schema.String, email: Schema.String, name: Schema.NullOr(Schema.String) })

export const findRecipient = (userId: string) =>
  Db.use((db) => db.first(UserRow, sql("SELECT id, email, name FROM users WHERE id = ?", userId)))

/** Whether a log row exists for this key (any status). Cheap pre-check before heavier queries. */
export const alreadyLogged = Effect.fn("notifications.alreadyLogged")(function* (key: string) {
  const row = yield* (yield* Db).first(Schema.Struct({ status: Schema.String }), sql("SELECT status FROM notifications WHERE idempotency_key = ?", key))
  return Option.isSome(row) && row.value.status !== "failed"
})

export const notify = Effect.fn("notifications.notify")(function* (n: Notification) {
  const db = yield* Db
  const now = yield* Clock.currentTimeMillis
  const recipient = yield* findRecipient(n.userId)
  if (Option.isNone(recipient)) return "no_recipient" satisfies Outcome

  const { preferences } = yield* getSettings(n.userId)
  if (!preferences[CATEGORY_KEY[n.category]]) {
    const logged = yield* db.run(
      sql(
        `INSERT INTO notifications (id, idempotency_key, kind, category, user_id, workspace_id, ref, status, reason, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'skipped', 'unsubscribed', ?, ?) ON CONFLICT(idempotency_key) DO NOTHING`,
        newId("ntf"),
        n.key,
        n.kind,
        n.category,
        n.userId,
        n.workspaceId,
        n.ref,
        now,
        now
      )
    )
    return (logged.changes === 1 ? "skipped" : "duplicate") satisfies Outcome
  }

  const content = n.content(recipient.value)
  const claimed = yield* db.run(
    sql(
      `INSERT INTO notifications (id, idempotency_key, kind, category, user_id, workspace_id, ref, subject, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
       ON CONFLICT(idempotency_key) DO UPDATE SET status = 'pending', attempts = attempts + 1, reason = NULL, updated_at = excluded.updated_at
       WHERE notifications.status = 'failed' AND notifications.attempts < ?`,
      newId("ntf"),
      n.key,
      n.kind,
      n.category,
      n.userId,
      n.workspaceId,
      n.ref,
      content.subject,
      now,
      now,
      MAX_ATTEMPTS
    )
  )
  if (claimed.changes !== 1) return "duplicate" satisfies Outcome

  const config = yield* NotificationsConfig
  const result = yield* Effect.result(
    Effect.gen(function* () {
      const secret = yield* config.secret
      const token = yield* Effect.promise(() => signUnsubscribeToken(secret, n.userId, n.category))
      const unsubscribe = unsubscribeUrl(config.apiOrigin, token)
      const rendered = renderEmail(content, {
        reason: n.reason,
        unsubscribe: { label: UNSUBSCRIBE_LABEL[n.category], url: unsubscribe },
        preferencesUrl: preferencesUrl(config.appUrl)
      })
      yield* (yield* EmailSender).send({
        to: recipient.value.email,
        ...(config.from ? { from: config.from } : {}),
        subject: rendered.subject,
        text: rendered.text,
        html: rendered.html,
        headers: { "List-Unsubscribe": `<${unsubscribe}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" }
      })
    })
  )
  const done = yield* Clock.currentTimeMillis
  if (result._tag === "Success") {
    yield* db.run(sql("UPDATE notifications SET status = 'sent', sent_at = ?, updated_at = ? WHERE idempotency_key = ?", done, done, n.key))
    return "sent" satisfies Outcome
  }
  const error = result.failure
  const reason = error._tag === "ProviderError" ? `${error.provider}: ${error.reason}` : `missing ${error.name}`
  yield* Effect.logWarning("notification email failed", n.kind, reason)
  yield* db.run(sql("UPDATE notifications SET status = 'failed', reason = ?, updated_at = ? WHERE idempotency_key = ?", reason.slice(0, 500), done, n.key))
  return "failed" satisfies Outcome
})

export type NotifyServices = Db | EmailSender | NotificationsConfig
export type NotifyEffect<A> = Effect.Effect<A, DbError, NotifyServices>
