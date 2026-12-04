import { describe, expect, it } from "vitest"
import { backOffice, conversation, device, frontDesk, message, sim } from "./fixtures"
import { AUTO, defaultSender, senderGroups } from "./sender"

const reply = (over: { deviceId: string | null; simSlot: number | null }) =>
  conversation(message({ contact: "+12125550101", body: "hi", direction: "inbound", status: "received", ...over }))

describe("defaultSender", () => {
  it("uses the SIM the conversation last used", () => {
    expect(defaultSender([frontDesk, backOffice], reply({ deviceId: "dev_back", simSlot: 0 }))).toBe("sim_back")
    expect(defaultSender([frontDesk, backOffice], reply({ deviceId: "dev_front", simSlot: 0 }))).toBe("sim_support")
  })

  it("uses the phone's default sender when the last message had no slot", () => {
    expect(defaultSender([frontDesk, backOffice], reply({ deviceId: "dev_front", simSlot: null }))).toBe("sim_support")
  })

  it("skips the last SIM when its sending is off, falling back to the workspace default", () => {
    expect(defaultSender([frontDesk], reply({ deviceId: "dev_front", simSlot: 1 }))).toBe("sim_support")
  })

  it("falls back to auto with several phones and no usable last SIM", () => {
    expect(defaultSender([frontDesk, backOffice], reply({ deviceId: "dev_front", simSlot: 1 }))).toBe(AUTO)
    expect(defaultSender([frontDesk, backOffice], reply({ deviceId: "dev_gone", simSlot: 0 }))).toBe(AUTO)
    expect(defaultSender([frontDesk, backOffice], null)).toBe(AUTO)
  })

  it("uses the only phone's default sender for a new conversation", () => {
    expect(defaultSender([frontDesk], null)).toBe("sim_support")
    expect(defaultSender([backOffice], null)).toBe("sim_back")
  })

  it("uses a phone that never reported SIMs by its id", () => {
    const old = device({ id: "dev_old", name: "Old phone", sims: [] })
    expect(defaultSender([old], null)).toBe("dev_old")
    expect(defaultSender([old, frontDesk], reply({ deviceId: "dev_old", simSlot: null }))).toBe("dev_old")
  })

  it("never picks a SIM that is out of the phone", () => {
    const swapped = device({
      id: "dev_s",
      name: "Swapped",
      sims: [sim({ id: "sim_gone", deviceId: "dev_s", slot: 0, present: false, isDefaultSender: true })]
    })
    expect(defaultSender([swapped], reply({ deviceId: "dev_s", simSlot: 0 }))).toBe(AUTO)
  })
})

describe("senderGroups", () => {
  it("lists phones with their SIMs and why a SIM can't send", () => {
    const groups = senderGroups([frontDesk, backOffice])
    expect(groups.map((g) => g.device.name)).toEqual(["Front desk", "Back office"])
    expect(groups[0]?.options.map((o) => [o.name, o.detail, o.disabledReason])).toEqual([
      ["Support line", "+1 212 555 0142", null],
      ["Sales line", "+1 212 555 0177", "Sending turned off"]
    ])
    expect(groups[1]?.options.map((o) => [o.name, o.detail])).toEqual([["AT&T", "SIM 1"]])
  })

  it("greys out every SIM of a phone whose app must be updated", () => {
    const groups = senderGroups([{ ...backOffice, presence: "update_required", updateStatus: "update_required" }])
    expect(groups[0]?.options.map((o) => o.disabledReason)).toEqual(["App update required"])
  })
})
