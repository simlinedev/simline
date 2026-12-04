import { InboundFrame, StatusFrame } from "../../protocol/index.js"
import { Schema } from "effect"
import { Presence } from "./presence.js"

/**
 * Events a `DeviceSession` emits to the events Queue (binding `DEVICE_EVENTS`). The consumer
 * (webhooks, conversations) belongs to the REST API issue. Internal contract, not part of the
 * device protocol.
 */
export const MessageLifecycleState = Schema.Literals(["queued", "dispatched", "accepted", "sent", "delivered", "failed"])
export type MessageLifecycleState = typeof MessageLifecycleState.Type

export const MessageStatusEvent = Schema.Struct({
  type: Schema.Literal("message.status"),
  deviceId: Schema.String,
  id: StatusFrame.fields.id,
  attempt: StatusFrame.fields.attempt,
  state: MessageLifecycleState,
  parts: Schema.optionalKey(StatusFrame.fields.parts),
  errorCode: Schema.optionalKey(Schema.String),
  /** When the state changed (device clock for device-reported states). */
  at: StatusFrame.fields.at
})
export type MessageStatusEvent = typeof MessageStatusEvent.Type

export const InboundMessageEvent = Schema.Struct({
  type: Schema.Literal("message.inbound"),
  deviceId: Schema.String,
  localId: InboundFrame.fields.localId,
  from: InboundFrame.fields.from,
  body: InboundFrame.fields.body,
  simSlot: InboundFrame.fields.simSlot,
  channel: InboundFrame.fields.channel,
  receivedAt: InboundFrame.fields.receivedAt
})
export type InboundMessageEvent = typeof InboundMessageEvent.Type

/**
 * The phone came online (`hello` on first connect, or after it was reported offline) or went
 * offline: it turned `unreachable` (a wake went unanswered, see `presence.ts`) or was unpaired.
 * A phone that merely sleeps (socket closed, still wakeable) emits nothing. Emitted
 * only on a change. Feeds the `device.online` / `device.offline` webhooks and Telegram
 * offline alerts.
 */
export const DevicePresenceEvent = Schema.Struct({
  type: Schema.Literal("device.presence"),
  deviceId: Schema.String,
  online: Schema.Boolean,
  /** `connected` with online, `unreachable` / `unpaired` with offline. Absent in older events. */
  presence: Schema.optionalKey(Presence),
  /** ISO time of the change (server clock). */
  at: Schema.String
})
export type DevicePresenceEvent = typeof DevicePresenceEvent.Type

export const DeviceEvent = Schema.Union([MessageStatusEvent, InboundMessageEvent, DevicePresenceEvent])
export type DeviceEvent = typeof DeviceEvent.Type
