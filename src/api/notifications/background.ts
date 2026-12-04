/**
 * Notification work outside requests: the device-events consumer hook (phone unreachable,
 * first text delivered) and the hourly cron (weekly summaries, log pruning).
 * Failures are logged, never retried by the queue: every trigger is idempotent and the next
 * occurrence (or run) picks up what's left.
 */
import { Clock, Effect, Layer } from "effect"
import { Db } from "../auth/Db.js"
import { emailSenderLayer } from "../auth/index.js"
import type { Env } from "../env.js"
import { InboundHook } from "../messages/consumer.js"
import { NotificationsConfig } from "./config.js"
import type { NotifyServices } from "./notify.js"
import { policyLayer } from "../policy/layer.js"
import type { WorkspacePolicy } from "../policy/WorkspacePolicy.js"
import { type PresenceChange, pruneLog, sendFirstDelivered, sendPhoneUnreachable, sendWeeklySummaries } from "./triggers.js"

/** The UTC hour old log rows are pruned in. */
const PRUNE_HOUR_UTC = 4

export const notifyLayer = (env: Env): Layer.Layer<NotifyServices | WorkspacePolicy> =>
  Layer.mergeAll(emailSenderLayer(env), NotificationsConfig.layer(env), policyLayer(env)).pipe(Layer.provideMerge(Db.layer(env.DB)))

/** Runs notification work with the Worker's services; failures are logged, never thrown. */
export const runNotifications = (env: Env, what: string, effect: Effect.Effect<unknown, unknown, NotifyServices | WorkspacePolicy>): Promise<void> =>
  Effect.runPromise(
    effect.pipe(
      Effect.asVoid,
      Effect.catch((e) => Effect.logError(`notifications ${what} failed`, e)),
      Effect.catchDefect((d) => Effect.logError(`notifications ${what} defect`, d)),
      Effect.provide(notifyLayer(env))
    )
  )

/** The consumer's hook. Runs after the queue message is handled (`waitUntil`). */
export const notificationsHook = (env: Env, waitUntil: (promise: Promise<unknown>) => void): Layer.Layer<InboundHook> =>
  Layer.succeed(
    InboundHook,
    InboundHook.of({
      onNewInbound: () => Effect.void,
      onStatusChange: (message) =>
        message.message.direction === "outbound" && message.message.finalStatus && message.message.status !== "failed"
          ? Effect.sync(() => waitUntil(runNotifications(env, "first delivered", sendFirstDelivered(message))))
          : Effect.void,
      onPresence: (event: PresenceChange) =>
        event.online ? Effect.void : Effect.sync(() => waitUntil(runNotifications(env, "phone unreachable", sendPhoneUnreachable(event))))
    })
  )

/** One hourly run. */
export const notificationsCron = Effect.fn("notifications.cron")(function* () {
  const now = yield* Clock.currentTimeMillis
  const weekly = yield* sendWeeklySummaries()
  const pruned = new Date(now).getUTCHours() === PRUNE_HOUR_UTC ? yield* pruneLog() : 0
  if (weekly > 0 || pruned > 0) yield* Effect.logInfo("notifications cron", { weekly, pruned })
})

export const runNotificationsCron = (env: Env): Promise<void> => runNotifications(env, "cron", notificationsCron())
