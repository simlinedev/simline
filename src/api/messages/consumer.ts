import { Context, Effect, Layer, Option, Schema } from "effect"
import { Db } from "../auth/Db.js"
import type { DbError } from "../auth/errors.js"
import { DeviceEvent, type InboundMessageEvent, type MessageStatusEvent } from "../device/events.js"
import type { Presence } from "../device/presence.js"
import type { Env } from "../env.js"
import { hooksLayer } from "../http/layer.js"
import { recordDevicePresence } from "../webhooks/engine.js"
import type { WebhookRuntime } from "../webhooks/WebhookRuntime.js"
import { emitMessageEvent, type MessageEvents } from "./MessageEvents.js"
import { MessagesRepo, type StoredMessage } from "./MessagesRepo.js"
import { inboundMessageId } from "./model.js"
import { classifyOptKeyword, recordOptChange } from "./optOut.js"

/**
 * Runs after a new inbound text is stored (not for redeliveries). Slow work belongs in
 * `ctx.waitUntil`, so it never holds up the events behind it. Must not fail.
 *
 * Optional: `onStatusChange` after a device event moved a message forward, `onPresence` for
 * each `device.presence` event (Telegram status edits and alerts). Same rules.
 */
export interface InboundHookService {
  readonly onNewInbound: (message: StoredMessage) => Effect.Effect<void>
  readonly onStatusChange?: (message: StoredMessage) => Effect.Effect<void>
  readonly onPresence?: (event: {
    readonly deviceId: string
    readonly online: boolean
    /** `connected`, `unreachable`, `update_required` or `unpaired`; absent in older events. */
    readonly presence?: Presence
    readonly at: string
  }) => Effect.Effect<void>
}

export class InboundHook extends Context.Service<InboundHook, InboundHookService>()("simline/api/messages/InboundHook") {
  static readonly layerNoop = Layer.succeed(InboundHook, InboundHook.of({ onNewInbound: () => Effect.void }))
}

/** Runs several hooks (in order) as one. */
export const mergeInboundHooks = (...layers: ReadonlyArray<Layer.Layer<InboundHook>>): Layer.Layer<InboundHook> =>
  Layer.effect(
    InboundHook,
    Effect.forEach(layers, (layer) => Effect.provide(Effect.service(InboundHook), layer)).pipe(
      Effect.map((hooks) =>
        InboundHook.of({
          onNewInbound: (message) => Effect.forEach(hooks, (h) => h.onNewInbound(message), { discard: true }),
          onStatusChange: (message) => Effect.forEach(hooks, (h) => h.onStatusChange?.(message) ?? Effect.void, { discard: true }),
          onPresence: (event) => Effect.forEach(hooks, (h) => h.onPresence?.(event) ?? Effect.void, { discard: true })
        })
      )
    )
  )

/**
 * Consumer for the `simline-device-events` Queue (`DEVICE_EVENTS`), which every
 * `DeviceSession` feeds from its transactional outbox (`src/device/events.ts`).
 *
 * Delivery is at-least-once and, across devices and retries, unordered. Both handlers are
 * idempotent and monotonic:
 * - `message.status`: appended to `message_events` once per (message, attempt, state); the
 *   message only moves forward (`MessagesRepo.recordState`), so `delivered` → `sent` or a
 *   redelivered `accepted` changes nothing. Unknown ids (e.g. `/v1/dev/send`) are dropped.
 * - `message.inbound`: stored under an id derived from (deviceId, localId); the device's
 *   workspace comes from `devices`. Unknown devices are dropped.
 *
 * Only D1 failures are retried (with backoff); malformed events are acked and logged.
 */

const decodeEvent = Schema.decodeUnknownEffect(DeviceEvent)

const onStatus = Effect.fn("consumer.status")(function* (event: MessageStatusEvent) {
  const at = Date.parse(event.at)
  const changed = yield* (yield* MessagesRepo).recordState({
    id: event.id,
    attempt: event.attempt,
    state: event.state,
    at: Number.isNaN(at) ? Date.now() : at,
    errorCode: event.errorCode,
    parts: event.parts,
    deviceId: event.deviceId
  })
  if (Option.isSome(changed)) {
    yield* emitMessageEvent(changed.value.workspaceId, changed.value.message)
    const hook = yield* InboundHook
    if (hook.onStatusChange) yield* hook.onStatusChange(changed.value)
  }
})

const onInbound = Effect.fn("consumer.inbound")(function* (event: InboundMessageEvent) {
  const repo = yield* MessagesRepo
  const workspaceId = yield* repo.workspaceOfDevice(event.deviceId)
  if (Option.isNone(workspaceId)) {
    return yield* Effect.logWarning("inbound text from an unknown device; dropped", event.deviceId)
  }
  const receivedAt = Date.parse(event.receivedAt)
  const { message, created } = yield* repo.insertInbound({
    id: yield* Effect.promise(() => inboundMessageId(event.deviceId, event.localId)),
    workspaceId: workspaceId.value,
    deviceId: event.deviceId,
    localId: event.localId,
    simSlot: event.simSlot ?? null,
    from: event.from,
    body: event.body,
    receivedAt: Number.isNaN(receivedAt) ? Date.now() : receivedAt,
    channel: event.channel ?? "sms"
  })
  if (!created) return
  // STOP / START: recorded before anything can reply, in the same consumer step.
  const keyword = classifyOptKeyword(event.body)
  if (keyword !== null) {
    yield* recordOptChange({
      workspaceId: message.workspaceId,
      contact: event.from,
      keyword,
      messageId: message.message.id,
      at: Number.isNaN(receivedAt) ? Date.now() : receivedAt
    })
  }
  yield* emitMessageEvent(message.workspaceId, message.message)
  // Hooks schedule slow work after the event is acked (ctx.waitUntil), never in line.
  yield* (yield* InboundHook).onNewInbound(message)
})

/** Handles one queue message body. Fails only with `DbError` (worth a retry). */
export const handleDeviceEvent = (body: unknown) =>
  decodeEvent(body).pipe(
    Effect.matchEffect({
      onFailure: (e) => Effect.logWarning("malformed device event; dropped", e.message),
      onSuccess: (event): Effect.Effect<void, DbError, Db | MessagesRepo | MessageEvents | WebhookRuntime | InboundHook> => {
        switch (event.type) {
          case "message.status":
            return onStatus(event)
          case "message.inbound":
            return onInbound(event)
          case "device.presence":
            // device.online / device.offline webhooks; Telegram offline alerts.
            return recordDevicePresence(event).pipe(
              Effect.andThen(InboundHook.use((hook) => hook.onPresence?.(event) ?? Effect.void))
            )
        }
      }
    })
  )

const consumerLayer = (
  env: Env,
  inboundHook: Layer.Layer<InboundHook>,
  background?: (promise: Promise<unknown>) => void
): Layer.Layer<Db | MessagesRepo | MessageEvents | WebhookRuntime | InboundHook> =>
  Layer.mergeAll(MessagesRepo.layer.pipe(Layer.provideMerge(Db.layer(env.DB))), hooksLayer(env, background), inboundHook)

/**
 * Without the `DEVICE_EVENTS` queue: a DeviceSession hands its outbox events straight to this,
 * in order. Stops at the first failure and rejects, so the DeviceSession keeps that event and
 * the ones after it in its outbox and tries again later. Webhook attempts and the hooks' work
 * run in `background` (the DeviceSession's `waitUntil`).
 */
export const handleDeviceEventsNow = (
  events: ReadonlyArray<unknown>,
  env: Env,
  inboundHook: Layer.Layer<InboundHook>,
  background: (promise: Promise<unknown>) => void
): Promise<void> =>
  Effect.runPromise(
    Effect.forEach(events, (event) => handleDeviceEvent(event), { discard: true }).pipe(
      Effect.mapError((e) => new Error(`device event failed: ${String(e.cause)}`)),
      Effect.provide(consumerLayer(env, inboundHook, background))
    )
  )

/** Exponential backoff for D1 failures: 2, 4, 8 … s, capped at 5 minutes. */
const retryDelaySeconds = (attempts: number) => Math.min(2 ** attempts, 300)

/**
 * The Worker's `queue` handler. Messages are processed in batch order, one at a time.
 * `inboundHook` runs for each new inbound text.
 */
export const handleDeviceEvents = (
  batch: MessageBatch<unknown>,
  env: Env,
  inboundHook: Layer.Layer<InboundHook> = InboundHook.layerNoop
): Promise<void> =>
  Effect.runPromise(
    Effect.forEach(
      batch.messages,
      (message) =>
        handleDeviceEvent(message.body).pipe(
          Effect.matchEffect({
            onSuccess: () => Effect.sync(() => message.ack()),
            onFailure: (error) =>
              Effect.sync(() => {
                console.error("device event failed; will retry", error.cause)
                message.retry({ delaySeconds: retryDelaySeconds(message.attempts) })
              })
          }),
          Effect.catchDefect((defect) =>
            Effect.sync(() => {
              console.error("device event defect; will retry", defect)
              message.retry({ delaySeconds: retryDelaySeconds(message.attempts) })
            })
          )
        ),
      { discard: true }
    ).pipe(Effect.provide(consumerLayer(env, inboundHook)))
  )
