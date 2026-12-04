import type { Conversation } from "../../api/messages"
import type { Device, Sim } from "../../api/schemas"
import { simName, simSlotName } from "../../components/DeviceBits"
import { formatPhoneNumber } from "../../lib/format"

/** The value sent as `from`. */
export const AUTO = "auto"

export interface SenderOption {
  /** `sim_…`, `dev_…` (a phone that hasn't reported SIMs) or "auto". */
  readonly value: string
  /** "Support line" / "Front desk" / "Automatic". */
  readonly name: string
  /** "+1 212 555 0142", "SIM 2 · T-Mobile". */
  readonly detail: string | null
  readonly slot: number | null
  /** Why it can't send, if it can't. */
  readonly disabledReason: string | null
  readonly isDefault: boolean
}

export interface SenderGroup {
  readonly device: Device
  readonly options: ReadonlyArray<SenderOption>
}

export const autoOption: SenderOption = {
  value: AUTO,
  name: "Automatic",
  detail: "An online phone, on its default SIM",
  slot: null,
  disabledReason: null,
  isDefault: false
}

const simOption = (sim: Sim): SenderOption => ({
  value: sim.id,
  name: simName(sim),
  detail: sim.phoneNumber ? formatPhoneNumber(sim.phoneNumber) : `${simSlotName(sim)}${sim.label && sim.carrier ? ` · ${sim.carrier}` : ""}`,
  slot: sim.slot,
  disabledReason: !sim.present ? "Not in the phone" : !sim.sendingEnabled ? "Sending turned off" : null,
  isDefault: sim.isDefaultSender
})

/** The server refuses its app version, so it can't send. */
const outdated = (device: Device) => device.presence === "update_required" || device.updateStatus === "update_required"

/** Phones → SIMs, in slot order. A phone that never reported SIMs is one option (its id). */
export const senderGroups = (devices: ReadonlyArray<Device>): ReadonlyArray<SenderGroup> =>
  devices.map((device) => {
    const sims = [...device.sims].sort((a, b) => Number(b.present) - Number(a.present) || a.slot - b.slot)
    return {
      device,
      options:
        sims.length > 0
          ? sims.map(simOption).map((o) => (outdated(device) ? { ...o, disabledReason: "App update required" } : o))
          : [
              {
                value: device.id,
                name: device.name,
                detail: "Default SIM",
                slot: null,
                disabledReason: outdated(device) ? "App update required" : null,
                isDefault: true
              }
            ]
    }
  })

export const findOption = (groups: ReadonlyArray<SenderGroup>, value: string): { option: SenderOption; device: Device | null } | null => {
  if (value === AUTO) return { option: autoOption, device: null }
  for (const g of groups) {
    const option = g.options.find((o) => o.value === value)
    if (option) return { option, device: g.device }
  }
  return null
}

const usable = (sim: Sim) => sim.present && sim.sendingEnabled

/** The SIM (or phone) a message went through, as a picker value. */
export const senderFor = (devices: ReadonlyArray<Device>, deviceId: string | null, simSlot: number | null): string | null => {
  const device = devices.find((d) => d.id === deviceId)
  if (!device) return null
  if (device.sims.length === 0) return device.id
  const sim =
    simSlot === null
      ? (device.sims.find((s) => s.isDefaultSender && usable(s)) ?? device.sims.find((s) => s.isSystemDefault && usable(s)))
      : device.sims.find((s) => s.slot === simSlot && s.present)
  return sim && usable(sim) ? sim.id : null
}

/**
 * The sender a reply starts on: the SIM the conversation last used, else the workspace's
 * default (the default sender of its only phone), else "auto".
 */
export const defaultSender = (devices: ReadonlyArray<Device>, conversation: Conversation | null): string => {
  if (conversation) {
    const last = senderFor(devices, conversation.lastDeviceId, conversation.lastSimSlot)
    if (last) return last
  }
  if (devices.length === 1) {
    const only = devices[0]
    if (only) {
      if (only.sims.length === 0) return only.id
      const def = only.sims.find((s) => s.isDefaultSender && usable(s))
      if (def) return def.id
    }
  }
  return AUTO
}

/** "Support line" for the conversation list chip; null when there is nothing worth showing. */
export const simLabelFor = (devices: ReadonlyArray<Device>, deviceId: string | null, simSlot: number | null): string | null => {
  const device = devices.find((d) => d.id === deviceId)
  if (!device) return null
  const sim = simSlot === null ? device.sims.find((s) => s.isDefaultSender) : device.sims.find((s) => s.slot === simSlot)
  if (!sim) return devices.length > 1 ? device.name : null
  return sim.label ?? (devices.length > 1 ? `${device.name} · ${simSlotName(sim)}` : simSlotName(sim))
}
