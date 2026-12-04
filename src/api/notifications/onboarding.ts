/**
 * The dashboard's "Get started" checklist, derived from real data every time (nothing is
 * ticked by hand):
 *
 * 1. `app`: installed the app. We only know once it has paired, so it follows `phone`.
 * 2. `phone`: the workspace has a paired device.
 * 3. `testText`: an outbound text reached a final, successful status (`delivered`, or `sent`
 *    from a device without delivery reports).
 * 4. Optional: `apiKey` (a live key), `agent` (an MCP agent you connected),
 *    `telegram` (a connected bot), `teammate` (someone else in the workspace).
 *
 * `complete` = the three required steps. `dismissedAt` is the user's choice to hide it.
 */
import { Effect, Schema } from "effect"
import { Db, sql } from "../auth/Db.js"
import { getSettings } from "./preferences.js"

export const OnboardingState = Schema.Struct({
  workspaceId: Schema.String,
  steps: Schema.Struct({
    app: Schema.Boolean,
    phone: Schema.Boolean,
    testText: Schema.Boolean,
    apiKey: Schema.Boolean,
    agent: Schema.Boolean,
    telegram: Schema.Boolean,
    teammate: Schema.Boolean
  }),
  complete: Schema.Boolean,
  dismissedAt: Schema.NullOr(Schema.String)
})
export type OnboardingState = typeof OnboardingState.Type

const Row = Schema.Struct({
  phone: Schema.Number,
  test_text: Schema.Number,
  api_key: Schema.Number,
  agent: Schema.Number,
  telegram: Schema.Number,
  members: Schema.Number
})

export const onboardingState = Effect.fn("notifications.onboardingState")(function* (userId: string, workspaceId: string) {
  const rows = yield* (yield* Db).all(
    Row,
    sql(
      `SELECT
         EXISTS (SELECT 1 FROM devices WHERE workspace_id = ?1 AND revoked_at IS NULL) AS phone,
         EXISTS (SELECT 1 FROM messages WHERE workspace_id = ?1 AND direction = 'outbound'
                   AND (status = 'delivered' OR (status = 'sent' AND delivery_reports = 0))) AS test_text,
         EXISTS (SELECT 1 FROM api_keys WHERE workspace_id = ?1 AND revoked_at IS NULL) AS api_key,
         EXISTS (SELECT 1 FROM agents WHERE workspace_id = ?1 AND kind = 'mcp') AS agent,
         EXISTS (SELECT 1 FROM telegram_connections WHERE workspace_id = ?1) AS telegram,
         (SELECT COUNT(*) FROM members WHERE workspace_id = ?1) AS members`,
      workspaceId
    )
  )
  const r = rows[0] ?? { phone: 0, test_text: 0, api_key: 0, agent: 0, telegram: 0, members: 1 }
  const settings = yield* getSettings(userId)
  const phone = r.phone === 1
  const testText = r.test_text === 1
  return {
    workspaceId,
    steps: {
      app: phone,
      phone,
      testText,
      apiKey: r.api_key === 1,
      agent: r.agent === 1,
      telegram: r.telegram === 1,
      teammate: r.members > 1
    },
    complete: phone && testText,
    dismissedAt: settings.onboardingDismissedAt === null ? null : new Date(settings.onboardingDismissedAt).toISOString()
  } satisfies OnboardingState
})
