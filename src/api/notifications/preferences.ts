/**
 * Per-user email preferences and the checklist's dismissal (`user_preferences`). A user
 * without a row has the defaults: everything on except the weekly summary.
 */
import { Clock, Effect, Option, Schema } from "effect"
import { Db, sql } from "../auth/Db.js"

/** Email categories a person can turn off. Each notification belongs to one. */
export const CATEGORIES = ["onboarding", "phone_alerts", "usage", "weekly_summary"] as const
export type Category = (typeof CATEGORIES)[number]

/** The API's (camelCase) view of the preferences. */
export const Preferences = Schema.Struct({
  onboarding: Schema.Boolean,
  phoneAlerts: Schema.Boolean,
  usage: Schema.Boolean,
  weeklySummary: Schema.Boolean
})
export type Preferences = typeof Preferences.Type

export const PreferencesPatch = Schema.Struct({
  onboarding: Schema.optionalKey(Schema.Boolean),
  phoneAlerts: Schema.optionalKey(Schema.Boolean),
  usage: Schema.optionalKey(Schema.Boolean),
  weeklySummary: Schema.optionalKey(Schema.Boolean)
})
export type PreferencesPatch = typeof PreferencesPatch.Type

export const DEFAULT_PREFERENCES: Preferences = { onboarding: true, phoneAlerts: true, usage: true, weeklySummary: false }

/** Category → preferences key. */
export const CATEGORY_KEY: Record<Category, keyof Preferences> = {
  onboarding: "onboarding",
  phone_alerts: "phoneAlerts",
  usage: "usage",
  weekly_summary: "weeklySummary"
}

const COLUMN: Record<keyof Preferences, string> = {
  onboarding: "email_onboarding",
  phoneAlerts: "email_phone_alerts",
  usage: "email_usage",
  weeklySummary: "email_weekly_summary"
}

const Row = Schema.Struct({
  email_onboarding: Schema.Number,
  email_phone_alerts: Schema.Number,
  email_usage: Schema.Number,
  email_weekly_summary: Schema.Number,
  onboarding_dismissed_at: Schema.NullOr(Schema.Number)
})

export interface UserSettings {
  readonly preferences: Preferences
  readonly onboardingDismissedAt: number | null
}

export const getSettings = Effect.fn("notifications.getSettings")(function* (userId: string) {
  const row = yield* (yield* Db).first(
    Row,
    sql(
      "SELECT email_onboarding, email_phone_alerts, email_usage, email_weekly_summary, onboarding_dismissed_at FROM user_preferences WHERE user_id = ?",
      userId
    )
  )
  return Option.match(row, {
    onNone: (): UserSettings => ({ preferences: DEFAULT_PREFERENCES, onboardingDismissedAt: null }),
    onSome: (r): UserSettings => ({
      preferences: {
        onboarding: r.email_onboarding === 1,
        phoneAlerts: r.email_phone_alerts === 1,
        usage: r.email_usage === 1,
        weeklySummary: r.email_weekly_summary === 1
      },
      onboardingDismissedAt: r.onboarding_dismissed_at
    })
  })
})

const ensureRow = (userId: string, now: number) =>
  sql("INSERT INTO user_preferences (user_id, updated_at) VALUES (?, ?) ON CONFLICT(user_id) DO NOTHING", userId, now)

/** Applies the given keys; the rest keep their value. Returns the result. */
export const updatePreferences = Effect.fn("notifications.updatePreferences")(function* (userId: string, patch: PreferencesPatch) {
  const db = yield* Db
  const now = yield* Clock.currentTimeMillis
  const entries = (Object.keys(COLUMN) as Array<keyof Preferences>).flatMap((key) => {
    const value = patch[key]
    return value === undefined ? [] : [[COLUMN[key], value ? 1 : 0] as const]
  })
  yield* db.batch([
    ensureRow(userId, now),
    ...(entries.length === 0
      ? []
      : [sql(`UPDATE user_preferences SET ${entries.map(([c]) => `${c} = ?`).join(", ")}, updated_at = ? WHERE user_id = ?`, ...entries.map(([, v]) => v), now, userId)])
  ])
  return (yield* getSettings(userId)).preferences
})

/** Unsubscribe link: one category off, or every category. */
export const unsubscribe = (userId: string, scope: Category | "all") =>
  updatePreferences(
    userId,
    scope === "all" ? { onboarding: false, phoneAlerts: false, usage: false, weeklySummary: false } : { [CATEGORY_KEY[scope]]: false }
  )

/** Hides (`dismissed`) or shows again the dashboard's "Get started" checklist. */
export const setOnboardingDismissed = Effect.fn("notifications.setOnboardingDismissed")(function* (userId: string, dismissed: boolean) {
  const db = yield* Db
  const now = yield* Clock.currentTimeMillis
  yield* db.batch([
    ensureRow(userId, now),
    sql("UPDATE user_preferences SET onboarding_dismissed_at = ?, updated_at = ? WHERE user_id = ?", dismissed ? now : null, now, userId)
  ])
})
