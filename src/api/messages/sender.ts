import { type DeviceCapabilities, SendChannel, updateStatusOf } from "../../protocol/index.js"
import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { DEV_DEVICE_ID } from "../auth/dev.js"
import { Db, sql } from "../auth/Db.js"
import { type Device, DevicesRepo } from "../auth/DevicesRepo.js"
import { BadRequest, type DbError } from "../auth/errors.js"
import { DeviceUpdateRequired, NoDevice } from "../http/errors.js"
import { DeviceGateway, type DeviceLiveState } from "./DeviceGateway.js"
import { MessagingConfig } from "./policy.js"

/**
 * `from` on `POST /v1/messages`: which phone and SIM sends.
 *
 * - `"auto"` (default): the least-busy usable device, on its default SIM.
 * - `"dev_…"`: that device, on its default SIM.
 * - `{ deviceId, simSlot }`: that device and slot.
 * - `"sim_…"` or an E.164 number: resolved by {@link SenderDirectory} (multi-SIM).
 */
export const SimSlot = Schema.Number.pipe(Schema.check(Schema.isInt(), Schema.isBetween({ minimum: 0, maximum: 7 })))
export const From = Schema.Union([
  Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(100))),
  Schema.Struct({ deviceId: Schema.String, simSlot: SimSlot })
])
export type From = typeof From.Type

export interface Sender {
  readonly deviceId: string
  /** `null`: the phone's default SMS SIM, whichever that is. */
  readonly simSlot: number | null
}

/** `channel` on `POST /v1/messages` (docs/protocol.md "Device platforms"). Default `sms`. */
export const Channel = SendChannel
export type Channel = SendChannel

/** The sender chosen for a message, with what its device can do. */
export interface SelectedSender extends Sender {
  /** What goes in the `send` frame: the requested channel narrowed to what the device can do. */
  readonly channel: Channel
  /** False for Simline for Mac: `sent` is the message's final status. */
  readonly deliveryReports: boolean
}

/**
 * The channel a device will use for `requested`, or null when it can't do it. `sms_or_imessage`
 * narrows to the one channel a device has (so Android phones always get plain SMS).
 */
export const channelFor = (requested: Channel, capabilities: DeviceCapabilities): Channel | null => {
  const sms = capabilities.channels.includes("sms")
  const imessage = capabilities.channels.includes("imessage")
  switch (requested) {
    case "sms":
      return sms ? "sms" : null
    case "imessage":
      return imessage ? "imessage" : null
    case "sms_or_imessage":
      return sms && imessage ? "sms_or_imessage" : sms ? "sms" : imessage ? "imessage" : null
  }
}

const CHANNEL_NAMES: Record<Channel, string> = { sms: "SMS", imessage: "iMessage", sms_or_imessage: "SMS or iMessage" }

const channelRefused = (device: Device, requested: Channel) =>
  new BadRequest({
    reason:
      requested === "imessage"
        ? `channel: ${device.name} can't send iMessage. iMessage needs an iPhone connected through Simline for Mac.`
        : `channel: ${device.name} can't send ${CHANNEL_NAMES[requested]}.`
  })

/**
 * The SIM inventory (`device_sims`). The real layer is `deviceSimsSenderDirectory` in
 * `src/devices`; `layerUnavailable` (no inventory) keeps tests and old behaviour working.
 */
export class SenderDirectory extends Context.Service<
  SenderDirectory,
  {
    /**
     * A SIM id (`sim_…`) or the number typed for a SIM → device and slot. None: no such SIM in
     * the workspace. BadRequest: the SIM has sending turned off or is out of its phone.
     */
    resolveSender(workspaceId: string, ref: string): Effect.Effect<Option.Option<Sender>, DbError | BadRequest>
    /**
     * The SIM a device sends from: `simSlot` if given, else its default sender (skipping SIMs
     * with sending off). None: the phone has not reported its SIMs, so the caller decides.
     * BadRequest: that slot, or every SIM of the phone, has sending turned off.
     */
    deviceSender(
      workspaceId: string,
      deviceId: string,
      simSlot: number | null
    ): Effect.Effect<Option.Option<Sender>, DbError | BadRequest>
  }
>()("simline/api/messages/SenderDirectory") {
  static readonly layerUnavailable = Layer.succeed(
    SenderDirectory,
    SenderDirectory.of({
      resolveSender: () => Effect.succeed(Option.none()),
      deviceSender: () => Effect.succeed(Option.none())
    })
  )
}

/**
 * Development only: the dev phone (DEVABC / `dev_local`) has no `devices` row, so it joins
 * the first workspace that sends through it. It then behaves like any paired device.
 */
const adoptDevDevice = Effect.fn("adoptDevDevice")(function* (workspaceId: string) {
  const now = yield* Clock.currentTimeMillis
  yield* (yield* Db).run(
    sql(
      `INSERT INTO devices (id, workspace_id, name, model, manufacturer, android_version, app_version, app_version_code, created_at)
       VALUES (?, ?, 'Dev phone', 'Dev phone', 'Simline', 'dev', 'dev', 1, ?) ON CONFLICT(id) DO NOTHING`,
      DEV_DEVICE_ID,
      workspaceId,
      now
    )
  )
})

const pending = (s: DeviceLiveState) => s.messages.queued + s.messages.dispatched + s.messages.accepted
const defaultSlot = (s: DeviceLiveState | null) => s?.sims.find((sim) => sim.isDefault)?.slot ?? null

/** A live device state, or null when its DO can't be reached (treated as offline). */
const liveState = (deviceId: string) =>
  DeviceGateway.use((gateway) => gateway.state(deviceId)).pipe(
    Effect.catchTag("DeviceUnavailable", (e) =>
      Effect.as(Effect.logWarning("device state unavailable", deviceId, e.detail), null)
    )
  )

/** Ranking for `auto`: link ready (socket + hello), then connected, then fewest pending. */
const score = (s: DeviceLiveState | null): [number, number] =>
  s === null ? [3, Number.MAX_SAFE_INTEGER] : [s.linkReady ? 0 : s.connected ? 1 : 2, pending(s)]

/**
 * Picks the device and SIM for a message (see {@link From}) and checks the device can send on
 * `channel` (400 otherwise). `auto` only considers devices that can (409 `no_device` if none).
 */
export const selectSender = Effect.fn("selectSender")(function* (workspaceId: string, from: From, channel: Channel = "sms") {
  if ((yield* MessagingConfig).isDevelopment) yield* adoptDevDevice(workspaceId)
  const devices = yield* DevicesRepo

  const { versionPolicy } = yield* MessagingConfig
  /** The app is below the minimum version (from its last hello), so it gets no sends. */
  const updateRequired = (device: Device, state?: DeviceLiveState | null) =>
    state?.presence === "update_required" ||
    (versionPolicy !== undefined && updateStatusOf(versionPolicy[device.platform], device.appVersionCode) === "update_required")

  const ownDevice = Effect.fn("ownDevice")(function* (deviceId: string) {
    const device = yield* devices.find(deviceId)
    if (Option.isNone(device) || device.value.workspaceId !== workspaceId || device.value.revokedAt !== null) {
      return yield* new BadRequest({ reason: `from: device ${deviceId} is not paired in this workspace` })
    }
    const effective = channelFor(channel, device.value.capabilities)
    if (effective === null) return yield* channelRefused(device.value, channel)
    if (updateRequired(device.value)) {
      const policy = versionPolicy?.[device.value.platform]
      return yield* new DeviceUpdateRequired({
        deviceId,
        deviceName: device.value.name,
        appVersionCode: device.value.appVersionCode,
        minVersionCode: policy?.minSupportedVersionCode ?? device.value.appVersionCode + 1,
        updateUrl: policy?.updateUrl ?? "https://simline.dev"
      })
    }
    return { device: device.value, channel: effective }
  })

  const selected = (sender: Sender, device: { readonly device: Device; readonly channel: Channel }): SelectedSender => ({
    ...sender,
    channel: device.channel,
    deliveryReports: device.device.capabilities.deliveryReports
  })

  const directory = yield* SenderDirectory

  if (typeof from === "object") {
    const device = yield* ownDevice(from.deviceId)
    const state = yield* liveState(from.deviceId)
    if (state !== null && state.sims.length > 0 && !state.sims.some((sim) => sim.slot === from.simSlot)) {
      return yield* new BadRequest({ reason: `from: device ${from.deviceId} has no SIM in slot ${from.simSlot}` })
    }
    // Refuses a slot whose sending is turned off in the dashboard.
    yield* directory.deviceSender(workspaceId, from.deviceId, from.simSlot)
    return selected({ deviceId: from.deviceId, simSlot: from.simSlot }, device)
  }

  if (from === "auto") {
    const paired = yield* devices.listForWorkspace(workspaceId)
    if (paired.length === 0) {
      return yield* new NoDevice({ reason: "No phone is paired with this workspace. Pair one in the Simline app first." })
    }
    const candidates = paired.flatMap((device) => {
      const effective = channelFor(channel, device.capabilities)
      return effective === null ? [] : [{ device, channel: effective }]
    })
    if (candidates.length === 0) {
      return yield* new NoDevice({
        reason:
          channel === "imessage"
            ? "No device in this workspace can send iMessage. Connect an iPhone through Simline for Mac first."
            : `No device in this workspace can send ${CHANNEL_NAMES[channel]}.`
      })
    }
    const states = yield* Effect.forEach(candidates, (c) => liveState(c.device.id), { concurrency: "unbounded" })
    const usable = candidates
      .map((candidate, i) => ({ candidate, state: states[i] ?? null }))
      .filter(({ candidate, state }) => !updateRequired(candidate.device, state))
    if (usable.length === 0) {
      return yield* new NoDevice({
        reason:
          "Every phone that could send this needs a Simline app update: its version is no longer supported. Update the app on the phone (Devices shows which)."
      })
    }
    const ranked = usable
      .sort((a, b) => {
        const [a1, a2] = score(a.state)
        const [b1, b2] = score(b.state)
        return a1 - b1 || a2 - b2
      })
    // Best device first; a phone whose SIMs all have sending turned off is skipped.
    for (const { candidate, state } of ranked) {
      const sim = yield* directory.deviceSender(workspaceId, candidate.device.id, null).pipe(
        Effect.map(Option.some),
        Effect.catchTag("BadRequest", () => Effect.succeed(Option.none<Option.Option<Sender>>()))
      )
      if (Option.isNone(sim)) continue
      return selected(
        Option.getOrElse(sim.value, () => ({ deviceId: candidate.device.id, simSlot: defaultSlot(state) }) satisfies Sender),
        candidate
      )
    }
    return yield* new NoDevice({ reason: "Sending is turned off for every SIM in this workspace. Turn one on in Devices." })
  }

  if (from.startsWith("dev_")) {
    const device = yield* ownDevice(from)
    const sim = yield* directory.deviceSender(workspaceId, from, null)
    if (Option.isSome(sim)) return selected(sim.value, device)
    return selected({ deviceId: from, simSlot: defaultSlot(yield* liveState(from)) }, device)
  }

  if (from.startsWith("sim_") || from.startsWith("+")) {
    const resolved = yield* directory.resolveSender(workspaceId, from)
    if (Option.isNone(resolved)) return yield* new BadRequest({ reason: `from: unknown SIM ${from}` })
    return selected(resolved.value, yield* ownDevice(resolved.value.deviceId))
  }

  return yield* new BadRequest({
    reason: `from must be "auto", a device id (dev_…), a SIM id (sim_…), a phone number, or { deviceId, simSlot }`
  })
})
