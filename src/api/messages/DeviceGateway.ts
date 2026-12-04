import { Context, Data, Effect, Layer, Schema } from "effect"
import { MessageLifecycleState } from "../device/events.js"
import type { EnqueueRequest } from "../device/machine.js"

/** What sender selection needs from a device's live `GET /state`. */
export const DeviceLiveState = Schema.Struct({
  connected: Schema.Boolean,
  linkReady: Schema.Boolean,
  /** Optional so a DO on the previous deploy still decodes. */
  presence: Schema.optionalKey(Schema.String),
  sims: Schema.Array(Schema.Struct({ slot: Schema.Number, isDefault: Schema.Boolean })),
  messages: Schema.Struct({ queued: Schema.Number, dispatched: Schema.Number, accepted: Schema.Number })
})
export type DeviceLiveState = typeof DeviceLiveState.Type

/** The DO's answer to `POST /dispatch` (see `Session.dispatch`). */
const DispatchResult = Schema.Struct({
  id: Schema.String,
  attempt: Schema.Number,
  state: MessageLifecycleState,
  errorCode: Schema.NullOr(Schema.String),
  outcome: Schema.String
})
export type DispatchResult = typeof DispatchResult.Type

export class DeviceUnavailable extends Data.TaggedError("DeviceUnavailable")<{ readonly detail: string }> {}

/** Calls into a device's `DeviceSession` (internal `https://device/*` routes). */
export class DeviceGateway extends Context.Service<
  DeviceGateway,
  {
    state(deviceId: string): Effect.Effect<DeviceLiveState, DeviceUnavailable>
    dispatch(deviceId: string, request: EnqueueRequest): Effect.Effect<DispatchResult, DeviceUnavailable>
  }
>()("simline/api/messages/DeviceGateway") {
  static readonly layer = (namespace: DurableObjectNamespace) => {
    const call = <A>(deviceId: string, path: string, init: RequestInit, schema: Schema.Decoder<A>) =>
      Effect.tryPromise({
        try: async () => {
          const res = await namespace.get(namespace.idFromName(deviceId)).fetch(`https://device${path}`, init)
          const text = await res.text()
          // 409 = a newer attempt is busy; its body still describes the message.
          if (!res.ok && res.status !== 409) throw new Error(`${path} ${res.status}: ${text.slice(0, 200)}`)
          return JSON.parse(text) as unknown
        },
        catch: (e) => new DeviceUnavailable({ detail: String(e) })
      }).pipe(
        Effect.flatMap((body) =>
          Schema.decodeUnknownEffect(schema)(body).pipe(Effect.mapError((e) => new DeviceUnavailable({ detail: e.message })))
        )
      )
    return Layer.succeed(
      DeviceGateway,
      DeviceGateway.of({
        state: (deviceId) => call(deviceId, "/state", { method: "GET" }, DeviceLiveState),
        dispatch: (deviceId, request) =>
          call(
            deviceId,
            "/dispatch",
            { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request) },
            DispatchResult
          )
      })
    )
  }
}
