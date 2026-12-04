import { Clock, Context, Effect, Layer } from "effect"
import type { Message } from "./model.js"

/**
 * Internal hook fired after a message's stored state actually changes: created (`queued`),
 * each forward status move, and each new inbound text (`received`). Never fired for repeats
 * or stale events, so a subscriber sees each (message, attempt, status) once. The hook runs
 * after the D1 write, so if the Worker dies in between it is not fired again: a subscriber
 * that needs guaranteed delivery must not depend on it alone.
 *
 * Webhooks (`src/webhooks/layer.ts`, wired in `http/layer.ts`) use it only as a fast
 * path: their outbox row is written by a D1 trigger in the same transaction as the change, and
 * a cron sweep dispatches anything the hook missed.
 */
export type MessageEventType =
  | "message.queued"
  | "message.dispatched"
  | "message.accepted"
  | "message.sent"
  | "message.delivered"
  | "message.failed"
  | "message.received"

export interface MessageEvent {
  readonly type: MessageEventType
  readonly workspaceId: string
  /** The message after the change. */
  readonly message: Message
  /** ISO time the hook fired. */
  readonly at: string
}

export class MessageEvents extends Context.Service<
  MessageEvents,
  { readonly emit: (event: MessageEvent) => Effect.Effect<void> }
>()("simline/api/messages/MessageEvents") {
  static readonly layerNoop = Layer.succeed(MessageEvents, MessageEvents.of({ emit: () => Effect.void }))

  /** Records events in memory. For tests. */
  static readonly layerMemory = (events: Array<MessageEvent>) =>
    Layer.succeed(MessageEvents, MessageEvents.of({ emit: (event) => Effect.sync(() => void events.push(event)) }))
}

/** Fires the hook for `message` in its current state. */
export const emitMessageEvent = Effect.fn("emitMessageEvent")(function* (workspaceId: string, message: Message) {
  const now = yield* Clock.currentTimeMillis
  yield* (yield* MessageEvents).emit({
    type: `message.${message.status}`,
    workspaceId,
    message,
    at: new Date(now).toISOString()
  })
})
