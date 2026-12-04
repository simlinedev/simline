import { Battery, type InboundFilters, type SimConfig } from "../../protocol/index.js"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { Presence } from "../device/presence.js"

/** The slice of the DeviceSession `GET /state` snapshot the dashboard shows. */
export const PresenceSnapshot = Schema.Struct({
  connected: Schema.Boolean,
  linkReady: Schema.Boolean,
  disconnectedAt: Schema.NullOr(Schema.String),
  lastHelloAt: Schema.NullOr(Schema.String),
  lastHeartbeatAt: Schema.NullOr(Schema.String),
  battery: Schema.NullOr(Battery),
  /** Optional so a DO still running the previous deploy decodes. */
  presence: Schema.optionalKey(Presence),
  /** Latest frame of any kind from the phone. */
  lastSeenAt: Schema.optionalKey(Schema.NullOr(Schema.String))
})
export type PresenceSnapshot = typeof PresenceSnapshot.Type

const decodeSnapshot = Schema.decodeUnknownEffect(PresenceSnapshot)

/** Calls into a device's `DeviceSession` for presence and SIM settings. Best effort, never fails. */
export class DeviceLink extends Context.Service<
  DeviceLink,
  {
    /** None when the DO could not be reached or answered something unexpected. */
    presence(deviceId: string): Effect.Effect<Option.Option<PresenceSnapshot>>
    /** `PUT /sims`: the DO stores the list and sends `config` to the phone if it is online. */
    pushSims(deviceId: string, sims: ReadonlyArray<SimConfig>): Effect.Effect<void>
    /** `PUT /inbound-filters`: the DO stores them and sends `config` to the phone if it is online. */
    pushInboundFilters(deviceId: string, filters: InboundFilters): Effect.Effect<void>
  }
>()("simline/api/devices/DeviceLink") {
  static readonly layer = (namespace: DurableObjectNamespace) => {
    const stub = (deviceId: string) => namespace.get(namespace.idFromName(deviceId))
    const put = (deviceId: string, path: string, body: unknown) =>
      Effect.tryPromise(() =>
        stub(deviceId).fetch(`https://device${path}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body)
        })
      ).pipe(
        Effect.flatMap((res) => (res.ok ? Effect.void : Effect.sync(() => console.warn(`device ${path} failed`, deviceId, res.status)))),
        Effect.catch((e) => Effect.sync(() => console.warn(`device ${path} failed`, deviceId, String(e))))
      )
    return Layer.succeed(
      DeviceLink,
      DeviceLink.of({
        presence: (deviceId) =>
          Effect.tryPromise(async () => {
            const res = await stub(deviceId).fetch("https://device/state")
            if (!res.ok) throw new Error(`status ${res.status}`)
            return (await res.json()) as unknown
          }).pipe(
            Effect.flatMap(decodeSnapshot),
            Effect.map(Option.some),
            Effect.catch((e) =>
              Effect.sync(() => {
                console.warn("device presence unavailable", deviceId, String(e))
                return Option.none<PresenceSnapshot>()
              })
            )
          ),
        pushSims: (deviceId, sims) => put(deviceId, "/sims", { sims }),
        pushInboundFilters: (deviceId, filters) => put(deviceId, "/inbound-filters", { inboundFilters: filters })
      })
    )
  }

  /** Test double: fixed presence per device, records pushes. */
  static readonly layerMemory = (
    presence: Record<string, PresenceSnapshot>,
    pushes: Array<{ readonly deviceId: string; readonly sims: ReadonlyArray<SimConfig> }>,
    filterPushes: Array<{ readonly deviceId: string; readonly filters: InboundFilters }> = []
  ) =>
    Layer.succeed(
      DeviceLink,
      DeviceLink.of({
        presence: (deviceId) => Effect.succeed(Option.fromNullishOr(presence[deviceId])),
        pushSims: (deviceId, sims) => Effect.sync(() => void pushes.push({ deviceId, sims })),
        pushInboundFilters: (deviceId, filters) => Effect.sync(() => void filterPushes.push({ deviceId, filters }))
      })
    )
}

/** `lastSeenAt` in epoch ms: now while connected, else the latest sign of life. */
export const lastSeenAt = (now: number, snapshot: Option.Option<PresenceSnapshot>, simsLastSeen: ReadonlyArray<number>): number | null => {
  const times = [...simsLastSeen]
  if (Option.isSome(snapshot)) {
    const s = snapshot.value
    if (s.connected) return now
    for (const t of [s.disconnectedAt, s.lastHeartbeatAt, s.lastHelloAt, s.lastSeenAt ?? null]) {
      if (t !== null) {
        const ms = Date.parse(t)
        if (!Number.isNaN(ms)) times.push(ms)
      }
    }
  }
  return times.length === 0 ? null : Math.max(...times)
}

/**
 * The presence the API reports. From the DO when it answers; when it can't be
 * reached, or runs an older deploy without `presence`, `connected` or else `asleep` (the
 * server can't tell, and asleep is the common case).
 */
export const presenceOf = (snapshot: Option.Option<PresenceSnapshot>): Presence => {
  if (Option.isNone(snapshot)) return "asleep"
  return snapshot.value.presence ?? (snapshot.value.connected ? "connected" : "asleep")
}
