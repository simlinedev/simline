import { Context, Effect, Layer, Schema } from "effect"
import { Presence } from "../device/presence.js"

/** The parts of a device's live `GET /state` that `list_devices` shows a model. */
export const DevicePresenceState = Schema.Struct({
  connected: Schema.Boolean,
  linkReady: Schema.Boolean,
  sims: Schema.Array(Schema.Struct({ slot: Schema.Number, carrier: Schema.String, isDefault: Schema.Boolean })),
  battery: Schema.NullOr(Schema.Struct({ level: Schema.Number, charging: Schema.Boolean })),
  /** Absent from a DO on an older deploy. */
  presence: Schema.optionalKey(Presence)
})
export type DevicePresenceState = typeof DevicePresenceState.Type

/** Live presence + SIMs of a device from its DeviceSession; null when the DO can't answer. */
export class DevicePresence extends Context.Service<
  DevicePresence,
  { state(deviceId: string): Effect.Effect<DevicePresenceState | null> }
>()("simline/api/mcp/DevicePresence") {
  static readonly layer = (namespace: DurableObjectNamespace) =>
    Layer.succeed(
      DevicePresence,
      DevicePresence.of({
        state: (deviceId) =>
          Effect.tryPromise(async () => {
            const res = await namespace.get(namespace.idFromName(deviceId)).fetch("https://device/state")
            if (!res.ok) throw new Error(`state ${res.status}`)
            return (await res.json()) as unknown
          }).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(DevicePresenceState)),
            Effect.catch((e) => Effect.as(Effect.logWarning("device presence unavailable", deviceId, String(e)), null))
          )
      })
    )
}
