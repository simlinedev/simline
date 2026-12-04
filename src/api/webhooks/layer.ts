import { Effect, Layer } from "effect"
import { emailSenderLayer } from "../auth/index.js"
import { Db } from "../auth/Db.js"
import type { Env } from "../env.js"
import { MessageEvents, type MessageEventType } from "../messages/MessageEvents.js"
import { MessagesRepo } from "../messages/MessagesRepo.js"
import { attemptDelivery, dispatchPending } from "./engine.js"
import { WebhookRuntime } from "./WebhookRuntime.js"

/** Message hook types that have a webhook (`queued` / `dispatched` / `accepted` don't). */
const WEBHOOK_MESSAGE_TYPES: ReadonlySet<MessageEventType> = new Set([
  "message.sent",
  "message.delivered",
  "message.failed",
  "message.received"
])

/**
 * The real `MessageEvents` hook: the fast path that dispatches the workspace's outbox right
 * after a change. The outbox row itself was already written in the change's transaction (D1
 * trigger on `message_events`), so this hook never has to be reliable: if it fails or the
 * Worker dies before it runs, the cron `sweep` dispatches the row within a minute.
 */
export const webhookMessageEvents: Layer.Layer<MessageEvents, never, Db | MessagesRepo | WebhookRuntime> = Layer.effect(
  MessageEvents,
  Effect.gen(function* () {
    const context = yield* Effect.context<Db | MessagesRepo | WebhookRuntime>()
    return MessageEvents.of({
      emit: (event) =>
        WEBHOOK_MESSAGE_TYPES.has(event.type)
          ? dispatchPending(event.workspaceId).pipe(
              Effect.asVoid,
              Effect.catch((e) => Effect.logWarning("webhook dispatch failed; the sweeper will retry", e._tag)),
              Effect.catchDefect((d) => Effect.logError("webhook dispatch defect", d)),
              Effect.provideContext(context)
            )
          : Effect.void
    })
  })
)

/**
 * `MessageEvents` backed by webhooks, plus the `WebhookRuntime` the webhook routes use.
 * `background` (the request's `waitUntil`) lets deliveries run right away when the `WEBHOOKS`
 * queue isn't bound.
 */
export const webhooksLayer = (env: Env, background?: (promise: Promise<unknown>) => void): Layer.Layer<MessageEvents | WebhookRuntime> =>
  webhookMessageEvents.pipe(
    Layer.provideMerge(WebhookRuntime.layer(env, background ? (ids) => background(deliverNow(env, ids)) : undefined)),
    Layer.provide(MessagesRepo.layer),
    Layer.provide(Db.layer(env.DB)),
    Layer.provide(emailSenderLayer(env))
  )

/**
 * One attempt for each delivery, without the Queue (`WEBHOOKS` unbound). A failed attempt
 * stores its `next_attempt_at`; the cron sweep makes the retry. Never throws.
 */
export const deliverNow = (env: Env, deliveryIds: ReadonlyArray<string>): Promise<void> =>
  Effect.runPromise(
    Effect.forEach(deliveryIds, (id) => attemptDelivery(id).pipe(Effect.catch((e) => Effect.logWarning("webhook attempt failed; the sweeper will retry", e))), {
      concurrency: 5,
      discard: true
    }).pipe(
      Effect.catchDefect((d) => Effect.logError("webhook attempt defect", d)),
      Effect.provide(Layer.mergeAll(MessagesRepo.layer.pipe(Layer.provideMerge(Db.layer(env.DB))), webhooksLayer(env)))
    )
  )
