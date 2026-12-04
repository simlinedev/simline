import { Effect, Layer, Schema } from "effect"
import { Db } from "../auth/Db.js"
import type { Env } from "../env.js"
import { MessagesRepo } from "../messages/MessagesRepo.js"
import { attemptDelivery, sweep } from "./engine.js"
import { webhooksLayer } from "./layer.js"
import { WebhookRuntime } from "./WebhookRuntime.js"

/** The Queue the delivery consumer is bound to (wrangler.jsonc). */
export const WEBHOOKS_QUEUE = "simline-webhooks"

const Job = Schema.Struct({ deliveryId: Schema.String })
const decodeJob = Schema.decodeUnknownEffect(Job)

const engineLayer = (env: Env): Layer.Layer<Db | MessagesRepo | WebhookRuntime> =>
  Layer.mergeAll(MessagesRepo.layer.pipe(Layer.provideMerge(Db.layer(env.DB))), webhooksLayer(env))

/** D1 or another unexpected failure: try the job again shortly (the delivery itself is unchanged). */
const RETRY_JOB_DELAY_SECONDS = 15

const handleJob = (message: Message<unknown>) =>
  Effect.gen(function* () {
    const job = yield* decodeJob(message.body).pipe(Effect.option)
    if (job._tag === "None") return message.ack()
    const result = yield* attemptDelivery(job.value.deliveryId)
    const delaySeconds = result.retryInSeconds
    if (delaySeconds === null) return message.ack()
    const runtime = yield* WebhookRuntime
    const scheduled = yield* runtime.enqueue([{ deliveryId: job.value.deliveryId, delaySeconds }]).pipe(Effect.isSuccess)
    if (scheduled) message.ack()
    else message.retry({ delaySeconds })
  }).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        console.error("webhook job failed; will retry", error)
        message.retry({ delaySeconds: RETRY_JOB_DELAY_SECONDS })
      })
    ),
    Effect.catchDefect((defect) =>
      Effect.sync(() => {
        console.error("webhook job defect; will retry", defect)
        message.retry({ delaySeconds: RETRY_JOB_DELAY_SECONDS })
      })
    )
  )

/**
 * Consumer for `simline-webhooks`: one delivery attempt per message. The next attempt (after a
 * failure) is scheduled as a new delayed message; if that send fails, this message is retried
 * with the same delay instead. Jobs for deliveries that are done, not due or already in flight
 * are acked and dropped.
 */
export const handleWebhookJobs = (batch: MessageBatch<unknown>, env: Env): Promise<void> =>
  Effect.runPromise(
    Effect.forEach(batch.messages, handleJob, { concurrency: 10, discard: true }).pipe(Effect.provide(engineLayer(env)))
  )

/**
 * The Worker's `scheduled` handler (cron, every minute): `sweep`. Without the `WEBHOOKS` queue
 * the sweep makes the due attempts itself and waits for them.
 */
export const runWebhookSweep = async (env: Env): Promise<void> => {
  const attempts: Array<Promise<unknown>> = []
  await Effect.runPromise(
    sweep().pipe(
      Effect.asVoid,
      Effect.catch((e) => Effect.logError("webhook sweep failed", e)),
      Effect.catchDefect((d) => Effect.logError("webhook sweep defect", d)),
      Effect.provide(
        Layer.mergeAll(MessagesRepo.layer.pipe(Layer.provideMerge(Db.layer(env.DB))), webhooksLayer(env, (p) => void attempts.push(p)))
      )
    )
  )
  await Promise.all(attempts)
}
