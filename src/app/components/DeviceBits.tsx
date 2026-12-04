import { BatteryCharging, BatteryMedium, MonitorSmartphone, Smartphone } from "lucide-react"
import type { Device, DevicePresence, Sim } from "../api/schemas"
import { ANDROID_APP_SOURCE, macUpdateCommand } from "../lib/config"
import { deviceModel, formatAgo, formatPhoneNumber } from "../lib/format"

/** An iPhone connected through Simline for Mac (the device record is the Mac). */
export const isIphoneViaMac = (device: Pick<Device, "platform">) => device.platform === "macos"

/** Shown wherever an iPhone's message status is explained. */
export const IPHONE_DELIVERY_NOTE = "iPhones don't receive delivery reports, so Sent is the final status."

/** "iPhone via Mac · MacBook Air", or "Google Pixel 8 · Android 15". */
export const deviceKindLabel = (device: Pick<Device, "platform" | "manufacturer" | "model" | "androidVersion">) =>
  isIphoneViaMac(device)
    ? `iPhone via Mac · ${device.model}`
    : `${deviceModel(device.manufacturer, device.model)}${device.androidVersion ? ` · Android ${device.androidVersion}` : ""}`

/** Phone for Android, Mac + phone for an iPhone through Simline for Mac. */
export const DeviceIcon = ({ device, size = 18 }: { readonly device: Pick<Device, "platform">; readonly size?: number }) =>
  isIphoneViaMac(device) ? <MonitorSmartphone size={size} aria-hidden /> : <Smartphone size={size} aria-hidden />

/** "SIM 1", counting slots from one like the phone's settings do. */
export const simSlotName = (sim: Pick<Sim, "slot">) => `SIM ${sim.slot + 1}`

/** The SIM's label, else its carrier, else its slot. */
export const simName = (sim: Sim) => sim.label ?? (sim.carrier.trim() || simSlotName(sim))

/**
 * Connected / asleep / unreachable. An API without `presence` (older deploy) only
 * knew online / offline; offline then reads as unreachable, as it did before.
 */
export const presenceOf = (device: Pick<Device, "presence" | "connected" | "updateStatus">): DevicePresence =>
  device.presence === undefined && device.updateStatus === "update_required"
    ? "update_required"
    : (device.presence ?? (device.connected ? "connected" : "unreachable"))

export const PRESENCE_LABEL: Record<DevicePresence, string> = {
  connected: "Connected",
  asleep: "Asleep",
  unreachable: "Unreachable",
  update_required: "Update required",
  unpaired: "Unpaired"
}

/** 203 → "0.2.3" (both apps' version codes are major·10000 + minor·100 + patch). */
export const versionNameOf = (code: number) => `${Math.floor(code / 10_000)}.${Math.floor(code / 100) % 100}.${code % 100}`

/** The device must be updated before it sends or receives again. */
export const updateRequired = (device: Pick<Device, "presence" | "updateStatus">) =>
  device.presence === "update_required" || device.updateStatus === "update_required"

/** How to update: the app's download page for Android, a Terminal command for Simline for Mac. */
export const updateHelp = (device: Pick<Device, "platform" | "latestVersionCode">) =>
  isIphoneViaMac(device)
    ? `On the Mac, run ${macUpdateCommand(device.latestVersionCode ? versionNameOf(device.latestVersionCode) : undefined)}`
    : `Update Simline on the phone from ${ANDROID_APP_SOURCE}.`

/**
 * "Update available · 0.2.3" (link to the store) for a device below the recommended version, or
 * nothing. Required updates are shown by {@link DeviceStatus} instead.
 */
export const UpdateNote = ({ device }: { readonly device: Device }) =>
  device.updateStatus === "update_available" && !updateRequired(device) ? (
    <span className="update-note">
      {device.updateUrl ? (
        <a href={device.updateUrl} target="_blank" rel="noreferrer">
          Update available{device.latestVersionCode ? ` · ${versionNameOf(device.latestVersionCode)}` : ""}
        </a>
      ) : (
        <>Update available{device.latestVersionCode ? ` · ${versionNameOf(device.latestVersionCode)}` : ""}</>
      )}
    </span>
  ) : null

/** Why an asleep phone is fine. */
export const ASLEEP_NOTE = "Wakes when a text arrives"

/** What to do about an unreachable phone. */
export const UNREACHABLE_HELP = "Open Simline on the phone and set its battery use to Unrestricted."

const seenLabel = (device: Pick<Device, "lastSeenAt">) =>
  device.lastSeenAt !== null ? `Seen ${formatAgo(device.lastSeenAt)}` : "Never connected"

/**
 * Presence dot and label, with what it means underneath: battery while connected, "wakes when
 * a text arrives" and last seen while asleep, last seen and what to do when unreachable.
 */
export const DeviceStatus = ({
  device,
  compact = false,
  help = true
}: {
  readonly device: Device
  readonly compact?: boolean
  /** Show what to do when unreachable (the detail page says it in a note instead). */
  readonly help?: boolean
}) => {
  const presence = presenceOf(device)
  const details: ReadonlyArray<string> =
    presence === "connected"
      ? device.battery
        ? [`Battery ${device.battery.level}%`]
        : []
      : presence === "asleep"
        ? [ASLEEP_NOTE, seenLabel(device)]
        : presence === "update_required"
          ? [`App ${device.appVersion} no longer sends or receives`]
          : [seenLabel(device)]
  return (
    <span className="status" data-online={presence === "connected"} data-presence={presence}>
      <span className="status-line">
        <span className="status-dot" aria-hidden />
        {PRESENCE_LABEL[presence]}
        {compact && details.length > 0 ? <span className="status-detail"> · {details.join(" · ")}</span> : null}
      </span>
      {!compact
        ? details.map((d) => (
            <span key={d} className="status-detail">
              {d}
            </span>
          ))
        : null}
      {!compact && help && presence === "unreachable" ? <span className="status-help">{UNREACHABLE_HELP}</span> : null}
      {!compact && help && presence === "update_required" ? (
        <span className="status-help">
          {updateHelp(device)}
          {device.updateUrl ? (
            <>
              {" "}
              <a href={device.updateUrl} target="_blank" rel="noreferrer">
                Get the update
              </a>
            </>
          ) : null}
        </span>
      ) : null}
      {!compact ? <UpdateNote device={device} /> : null}
    </span>
  )
}

export const BatteryLabel = ({ battery }: { readonly battery: Device["battery"] }) =>
  battery ? (
    <span className="inline-icon">
      {battery.charging ? <BatteryCharging size={16} aria-hidden /> : <BatteryMedium size={16} aria-hidden />}
      {battery.level}%{battery.charging ? " · charging" : ""}
    </span>
  ) : (
    <span className="faint">Unknown</span>
  )

/** Compact SIM summary for the device list. */
export const SimChip = ({ sim, iphone = false }: { readonly sim: Sim; readonly iphone?: boolean }) => (
  <span className="sim-chip" data-off={!sim.sendingEnabled} title={iphone ? "The iPhone's number" : `${simSlotName(sim)} · ${sim.carrier}`}>
    {iphone ? null : <span className="sim-chip-slot">{sim.slot + 1}</span>}
    <span className="sim-chip-name">{iphone ? (sim.label ?? "iPhone") : simName(sim)}</span>
    {sim.phoneNumber ? <span className="sim-chip-number">{formatPhoneNumber(sim.phoneNumber)}</span> : null}
    {sim.isDefaultSender ? <span className="sim-chip-tag">Default</span> : null}
    {sim.sendingEnabled ? null : <span className="sim-chip-tag">Off</span>}
  </span>
)
