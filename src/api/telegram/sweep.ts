/**
 * Telegram background work: the consumer hook (new texts, status edits, phone
 * presence) and the cron sweep (approvals safety net, opt-in alerts, housekeeping).
 */
import { Clock, Effect, Layer, Option } from "effect"
import type { Env } from "../env.js"
import { InboundHook } from "../messages/consumer.js"
import { MessagesRepo } from "../messages/MessagesRepo.js"
import { MessagingConfig } from "../messages/policy.js"
import { broadcast, forwardInbound, refreshSend, syncApprovals } from "./bot.js"
import { backOnlineAlert, offlineAlert, updateRequiredAlert, usageAlert, webhookDisabledAlert } from "./format.js"
import { type TelegramServices, telegramLayer } from "./layer.js"
import * as repo from "./repo.js"

/**
 * A phone counts as offline for alerts after it has been unreachable this long. Now
 * the DO only reports offline once a wake went unanswered for 5 minutes, so this only debounces.
 */
export const OFFLINE_ALERT_AFTER_MS = 10 * 60 * 1000
/** Usage alert threshold (of the daily send limit). */
export const USAGE_ALERT_RATIO = 0.8
const DAY_MS = 24 * 60 * 60 * 1000

const run = (env: Env, what: string, effect: Effect.Effect<void, unknown, TelegramServices>): Promise<void> =>
  Effect.runPromise(
    effect.pipe(
      Effect.catch((e) => Effect.logError(`telegram ${what} failed`, e)),
      Effect.catchDefect((d) => Effect.logError(`telegram ${what} defect`, d)),
      Effect.provide(telegramLayer(env))
    )
  )

/**
 * A phone came back: say so where its offline alert went. A device refused as too old (issue
 * #69, presence `update_required`) is alerted right away, with what to do, instead of the
 * generic offline alert after the debounce.
 */
const onPresence = Effect.fn("telegram.onPresence")(function* (event: {
  readonly deviceId: string
  readonly online: boolean
  readonly presence?: string
  readonly at: string
}) {
  const parsed = Date.parse(event.at)
  const at = Number.isNaN(parsed) ? yield* Clock.currentTimeMillis : parsed
  const { wasAlerted } = yield* repo.recordPresence(event.deviceId, event.online, at)
  const updateRequired = !event.online && event.presence === "update_required"
  if (!updateRequired && (!event.online || !wasAlerted)) return
  const workspaceId = yield* (yield* MessagesRepo).workspaceOfDevice(event.deviceId)
  if (Option.isNone(workspaceId)) return
  const connection = yield* repo.connectionForWorkspace(workspaceId.value)
  if (Option.isNone(connection) || !connection.value.settings.alerts.deviceOffline) return
  const name = (yield* repo.simInfo(event.deviceId, null)).deviceName ?? "Your phone"
  if (updateRequired) {
    if (yield* repo.markPresenceAlerted(event.deviceId, at)) yield* broadcast(connection.value, updateRequiredAlert(name))
    return
  }
  yield* broadcast(connection.value, backOnlineAlert(name))
})

/**
 * The consumer's hook: forwards new texts, edits status messages, tracks presence. All of it
 * runs after the queue message is handled (`waitUntil`), so Telegram never slows the queue.
 */
export const telegramHook = (env: Env, waitUntil: (promise: Promise<unknown>) => void): Layer.Layer<InboundHook> =>
  Layer.succeed(
    InboundHook,
    InboundHook.of({
      onNewInbound: (message) => Effect.sync(() => waitUntil(run(env, "forward", forwardInbound(message)))),
      onStatusChange: (message) =>
        message.message.direction === "outbound" ? Effect.sync(() => waitUntil(run(env, "status edit", refreshSend(message.message.id)))) : Effect.void,
      onPresence: (event) => Effect.sync(() => waitUntil(run(env, "presence", onPresence(event))))
    })
  )

/** After agent / approval requests: post new approvals, update decided ones. */
export const runApprovalSync = (env: Env): Promise<void> => run(env, "approval sync", syncApprovals())

const alerts = Effect.fn("telegram.alerts")(function* () {
  const now = yield* Clock.currentTimeMillis

  // Phones unreachable for 10 minutes.
  for (const row of yield* repo.offlineUnalerted(now - OFFLINE_ALERT_AFTER_MS)) {
    const connection = yield* repo.connectionForWorkspace(row.workspace_id)
    if (Option.isNone(connection) || !connection.value.settings.alerts.deviceOffline) continue
    if (!(yield* repo.markPresenceAlerted(row.device_id, row.changed_at))) continue
    yield* broadcast(connection.value, offlineAlert(row.name))
  }

  // Webhook endpoints turned off after failing for 3 days.
  for (const row of yield* repo.recentlyDisabledEndpoints(now - 60 * 60 * 1000)) {
    const connection = yield* repo.connectionForWorkspace(row.workspace_id)
    if (Option.isNone(connection)) continue
    if (!(yield* repo.claimAlert(connection.value.id, `webhook:${row.id}:${row.updated_at}`, now))) continue
    yield* broadcast(connection.value, webhookDisabledAlert(row.url))
  }

  // 80% of the daily send limit, once per UTC day.
  const { maxSendsPerDay } = yield* MessagingConfig
  if (maxSendsPerDay > 0) {
    const dayStart = now - (now % DAY_MS)
    for (const connection of yield* repo.connectionsWith("alert_usage")) {
      const sent = yield* (yield* MessagesRepo).countOutboundSince(connection.workspaceId, dayStart)
      if (sent < maxSendsPerDay * USAGE_ALERT_RATIO) continue
      if (!(yield* repo.claimAlert(connection.id, `usage:${new Date(dayStart).toISOString().slice(0, 10)}`, now))) continue
      yield* broadcast(connection, usageAlert(sent, maxSendsPerDay))
    }
  }
})

/** The cron sweep (every minute). */
export const telegramSweep = Effect.fn("telegram.sweep")(function* () {
  yield* syncApprovals()
  yield* alerts()
  yield* repo.prune(yield* Clock.currentTimeMillis)
})

export const runTelegramSweep = (env: Env): Promise<void> => run(env, "sweep", telegramSweep())
