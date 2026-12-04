import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import { DEFAULT_POLICY, evaluatePolicy, inQuietHours, Policy, type PolicyRules, type SendFacts } from "./policy.js"

const rules = (overrides: Partial<PolicyRules> = {}): PolicyRules => ({
  contacts: "anyone",
  allowedContacts: [],
  maxPerHour: null,
  senders: [],
  quietHours: null,
  ...overrides
})

// 2026-11-28 12:00 UTC = 15:00 in Addis Ababa (UTC+3).
const NOON_UTC = Date.UTC(2026, 10, 28, 12, 0)

const facts = (overrides: Partial<SendFacts> = {}): SendFacts => ({
  to: "+251911234567",
  from: undefined,
  now: NOON_UTC,
  sentLastHour: 0,
  contactTextedFirst: false,
  ...overrides
})

describe("evaluatePolicy", () => {
  it("always: every text waits, even inside the rules", () => {
    expect(evaluatePolicy({ approval: "always", rules: rules() }, facts())).toEqual({ _tag: "approval", from: undefined, reasons: [] })
  })

  it("rules: sends inside the rules, asks outside them with the reasons", () => {
    const policy = { approval: "rules" as const, rules: rules({ maxPerHour: 5 }) }
    expect(evaluatePolicy(policy, facts({ sentLastHour: 4 }))).toEqual({ _tag: "send", from: undefined })
    const decision = evaluatePolicy(policy, facts({ sentLastHour: 5 }))
    expect(decision._tag).toBe("approval")
    expect(decision._tag === "approval" && decision.reasons).toEqual(["this agent already sent 5 texts in the last hour (limit 5)"])
  })

  it("never: sends inside the rules, refuses outside them", () => {
    const policy = { approval: "never" as const, rules: rules({ contacts: "list", allowedContacts: ["+251911000001"] }) }
    expect(evaluatePolicy(policy, facts({ to: "+251911000001" }))._tag).toBe("send")
    const decision = evaluatePolicy(policy, facts({ to: "+251911000002" }))
    expect(decision).toEqual({ _tag: "deny", reasons: ["+251911000002 is not on this agent's contact list"] })
  })

  it("texted_first: only people who texted the workspace", () => {
    const policy = { approval: "never" as const, rules: rules({ contacts: "texted_first" }) }
    expect(evaluatePolicy(policy, facts({ contactTextedFirst: true }))._tag).toBe("send")
    const decision = evaluatePolicy(policy, facts({ contactTextedFirst: false }))
    expect(decision._tag).toBe("deny")
    expect(decision._tag === "deny" && decision.reasons[0]).toMatch(/has never texted you/)
  })

  it("quiet hours in the agent's time zone", () => {
    const quiet = { start: "14:00", end: "16:00", timezone: "Africa/Addis_Ababa" }
    const policy = { approval: "rules" as const, rules: rules({ quietHours: quiet }) }
    const decision = evaluatePolicy(policy, facts())
    expect(decision._tag === "approval" && decision.reasons).toEqual(["it is quiet hours (14:00–16:00 Africa/Addis_Ababa)"])
    // Same instant is 12:00 in London: outside.
    expect(evaluatePolicy({ approval: "rules", rules: rules({ quietHours: { ...quiet, timezone: "Europe/London" } }) }, facts())._tag).toBe("send")
  })

  it("lists every broken rule", () => {
    const policy = {
      approval: "rules" as const,
      rules: rules({ contacts: "texted_first", maxPerHour: 1, quietHours: { start: "00:00", end: "23:59", timezone: "UTC" } })
    }
    const decision = evaluatePolicy(policy, facts({ sentLastHour: 3 }))
    expect(decision._tag === "approval" && decision.reasons).toHaveLength(3)
  })

  describe("allowed senders", () => {
    const policy = (approval: "always" | "rules" | "never") => ({
      approval,
      rules: rules({ senders: [{ deviceId: "dev_a", simSlot: 1 }, { deviceId: "dev_b", simSlot: null }] })
    })

    it("fills in the first allowed sender when from is omitted or auto", () => {
      expect(evaluatePolicy(policy("never"), facts())).toEqual({ _tag: "send", from: { deviceId: "dev_a", simSlot: 1 } })
      expect(evaluatePolicy(policy("never"), facts({ from: "auto" }))).toEqual({ _tag: "send", from: { deviceId: "dev_a", simSlot: 1 } })
    })

    it("accepts allowed devices and SIMs", () => {
      expect(evaluatePolicy(policy("never"), facts({ from: "dev_b" }))).toEqual({ _tag: "send", from: "dev_b" })
      expect(evaluatePolicy(policy("never"), facts({ from: "dev_a" }))).toEqual({ _tag: "send", from: { deviceId: "dev_a", simSlot: 1 } })
      expect(evaluatePolicy(policy("never"), facts({ from: { deviceId: "dev_b", simSlot: 0 } }))._tag).toBe("send")
    })

    it("refuses other senders in every mode, without asking", () => {
      for (const mode of ["always", "rules", "never"] as const) {
        expect(evaluatePolicy(policy(mode), facts({ from: { deviceId: "dev_a", simSlot: 0 } }))._tag).toBe("deny")
        expect(evaluatePolicy(policy(mode), facts({ from: "dev_c" }))._tag).toBe("deny")
        expect(evaluatePolicy(policy(mode), facts({ from: "sim_1" }))._tag).toBe("deny")
      }
    })
  })
})

describe("inQuietHours", () => {
  const at = (h: number, m = 0) => Date.UTC(2026, 10, 28, h, m)
  it("wraps past midnight; start inclusive, end exclusive", () => {
    const quiet = { start: "22:00", end: "07:00", timezone: "UTC" }
    expect(inQuietHours(quiet, at(21, 59))).toBe(false)
    expect(inQuietHours(quiet, at(22))).toBe(true)
    expect(inQuietHours(quiet, at(3))).toBe(true)
    expect(inQuietHours(quiet, at(7))).toBe(false)
  })
  it("equal start and end means no quiet hours", () => {
    expect(inQuietHours({ start: "09:00", end: "09:00", timezone: "UTC" }, at(9))).toBe(false)
  })
})

describe("Policy schema", () => {
  const decode = Schema.decodeUnknownResult(Policy)
  it("accepts the default", () => {
    expect(decode(DEFAULT_POLICY)._tag).toBe("Success")
  })
  it("rejects unknown time zones, bad times and non-E.164 contacts", () => {
    const bad = (r: Partial<PolicyRules>) => decode({ approval: "rules", rules: { ...DEFAULT_POLICY.rules, ...r } })._tag
    expect(bad({ quietHours: { start: "22:00", end: "07:00", timezone: "Mars/Olympus" } })).toBe("Failure")
    expect(bad({ quietHours: { start: "24:00", end: "07:00", timezone: "UTC" } })).toBe("Failure")
    expect(bad({ allowedContacts: ["0911234567"] })).toBe("Failure")
    expect(bad({ maxPerHour: 0 })).toBe("Failure")
  })
})
