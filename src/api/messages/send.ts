import { MAX_BODY_LENGTH, PhoneNumber } from "../../protocol/index.js"
import { Clock, Effect, Option, Schema } from "effect"
import { DispatchFailed } from "../http/errors.js"
import type { Caller } from "../http/caller.js"
import { DeviceGateway } from "./DeviceGateway.js"
import { emitMessageEvent } from "./MessageEvents.js"
import { MessagesRepo, type StateChange } from "./MessagesRepo.js"
import { type Message, newMessageId } from "./model.js"
import { WorkspacePolicy } from "../policy/WorkspacePolicy.js"
import { assertCanSend, IDEMPOTENCY_WINDOW_MS, MESSAGE_TTL_MS } from "./policy.js"
import { Channel, From, selectSender } from "./sender.js"

/** `DISPATCH_FAILED`: stored, but the device's session could not take it. */
export const DISPATCH_FAILED = "DISPATCH_FAILED"

export const IdempotencyKey = Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(255)))

/** `POST /v1/messages` body. Validated before anything is stored. */
export const SendMessageBody = Schema.Struct({
  to: PhoneNumber,
  body: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_BODY_LENGTH))),
  from: Schema.optionalKey(From),
  idempotencyKey: Schema.optionalKey(IdempotencyKey),
  /** Default `sms`. `imessage` / `sms_or_imessage` need an iPhone through Simline for Mac. */
  channel: Schema.optionalKey(Channel)
})
export type SendMessageBody = typeof SendMessageBody.Type

/**
 * Sends one SMS: idempotency check → `assertCanSend` → pick the sender → store `queued` →
 * hand it to the device's DeviceSession (`POST /dispatch`). Status after that arrives through
 * the DEVICE_EVENTS consumer. `replayed` is true when an idempotency key matched.
 */
export const sendMessage = Effect.fn("sendMessage")(function* (caller: Caller, input: SendMessageBody) {
  const repo = yield* MessagesRepo
  const now = yield* Clock.currentTimeMillis
  const idempotencyKey = input.idempotencyKey ?? null
  const since = now - IDEMPOTENCY_WINDOW_MS

  if (idempotencyKey !== null) {
    const existing = yield* repo.findByIdempotencyKey(caller.workspaceId, idempotencyKey, since)
    if (Option.isSome(existing)) return { message: existing.value, replayed: true }
  }

  yield* assertCanSend({ workspaceId: caller.workspaceId, to: input.to, body: input.body })
  const sender = yield* selectSender(caller.workspaceId, input.from ?? "auto", input.channel ?? "sms")

  const id = newMessageId()
  const inserted = yield* repo.insertOutbound(
    {
      id,
      workspaceId: caller.workspaceId,
      deviceId: sender.deviceId,
      simSlot: sender.simSlot,
      to: input.to,
      body: input.body,
      apiKeyId: caller.apiKeyId,
      userId: caller.apiKeyId === null && (caller.agentId ?? null) === null ? caller.userId : null,
      agentId: caller.agentId ?? null,
      idempotencyKey,
      channel: sender.channel,
      deliveryReports: sender.deliveryReports
    },
    since
  )
  if (!inserted && idempotencyKey !== null) {
    // A concurrent request with the same key won the insert.
    const winner = yield* repo.findByIdempotencyKey(caller.workspaceId, idempotencyKey, since)
    if (Option.isSome(winner)) return { message: winner.value, replayed: true }
  }
  const queued = yield* repo.find(caller.workspaceId, id)
  if (Option.isNone(queued)) return yield* Effect.die(new Error(`message ${id} missing after insert`))
  yield* emitMessageEvent(caller.workspaceId, queued.value)
  // The workspace policy's after-send step; never fails the send.
  yield* (yield* WorkspacePolicy).afterSend({ workspaceId: caller.workspaceId, messageId: id, to: input.to, body: input.body })

  const record = (change: StateChange) =>
    repo.recordState(change).pipe(
      Effect.tap(Option.match({ onNone: () => Effect.void, onSome: (s) => emitMessageEvent(s.workspaceId, s.message) }))
    )

  const dispatched = yield* (yield* DeviceGateway)
    .dispatch(sender.deviceId, {
      id,
      to: input.to,
      body: input.body,
      attempt: 1,
      expiresAt: new Date(now + MESSAGE_TTL_MS).toISOString(),
      ...(sender.simSlot === null ? {} : { simSlot: sender.simSlot }),
      ...(sender.channel === "sms" ? {} : { channel: sender.channel })
    })
    .pipe(Effect.result)

  if (dispatched._tag === "Failure") {
    const at = yield* Clock.currentTimeMillis
    yield* record({ id, attempt: 1, state: "failed", at, errorCode: DISPATCH_FAILED, deviceId: sender.deviceId })
    return yield* new DispatchFailed({ messageId: id, detail: dispatched.failure.detail })
  }
  const result = dispatched.success
  yield* record({
    id,
    attempt: result.attempt,
    state: result.state,
    at: yield* Clock.currentTimeMillis,
    errorCode: result.errorCode ?? undefined,
    deviceId: sender.deviceId
  })
  const current = yield* repo.find(caller.workspaceId, id)
  return { message: Option.getOrElse(current, () => queued.value) satisfies Message, replayed: false }
})
