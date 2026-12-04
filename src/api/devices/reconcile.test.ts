import { describe, expect, it } from "vitest"
import { type HelloSim, type KnownSim, planSync } from "./reconcile.js"

const ids = () => {
  let n = 0
  return () => `sim_new${++n}`
}

const known = (over: Partial<KnownSim> & Pick<KnownSim, "id" | "slot">): KnownSim => ({
  subscriptionId: null,
  carrier: "Safaricom",
  present: true,
  isDefaultSender: false,
  ...over
})

const sim = (over: Partial<HelloSim> & Pick<HelloSim, "slot">): HelloSim => ({ carrier: "Safaricom", isDefault: false, ...over })

describe("planSync", () => {
  it("creates every SIM of a new phone and makes the phone's default SMS SIM the default sender", () => {
    const plan = planSync([], [sim({ slot: 0, subscriptionId: 1 }), sim({ slot: 1, carrier: "Ethio Telecom", isDefault: true, subscriptionId: 2 })], ids())
    expect(plan.created.map((c) => [c.id, c.sim.slot])).toEqual([
      ["sim_new1", 0],
      ["sim_new2", 1]
    ])
    expect(plan.defaultSender).toBe("sim_new2")
    expect(plan.seen).toEqual([])
    expect(plan.absent).toEqual([])
  })

  it("falls back to the first SIM as default sender when the phone has no default", () => {
    expect(planSync([], [sim({ slot: 1 }), sim({ slot: 0 })], ids()).defaultSender).toBe("sim_new1")
  })

  it("keeps an existing default sender, even an absent one", () => {
    const plan = planSync([known({ id: "sim_a", slot: 0, present: false, isDefaultSender: true })], [sim({ slot: 1, isDefault: true })], ids())
    expect(plan.defaultSender).toBeNull()
  })

  it("matches by subscription id, even when the SIM moved to another slot", () => {
    const plan = planSync(
      [known({ id: "sim_a", slot: 0, subscriptionId: 7 }), known({ id: "sim_b", slot: 1, subscriptionId: 8 })],
      [sim({ slot: 0, subscriptionId: 8 }), sim({ slot: 1, subscriptionId: 7 })],
      ids()
    )
    expect(plan.seen.map((s) => [s.id, s.sim.slot])).toEqual([
      ["sim_b", 0],
      ["sim_a", 1]
    ])
    expect(plan.created).toEqual([])
    expect(plan.absent).toEqual([])
  })

  it("marks a removed SIM absent and creates the new card in its slot, never reusing the label", () => {
    const plan = planSync([known({ id: "sim_a", slot: 0, subscriptionId: 7 })], [sim({ slot: 0, subscriptionId: 9 })], ids())
    expect(plan.absent).toEqual(["sim_a"])
    expect(plan.created.map((c) => c.id)).toEqual(["sim_new1"])
  })

  it("brings an absent SIM back (with its row, so label and settings survive the swap)", () => {
    const plan = planSync(
      [known({ id: "sim_a", slot: 0, subscriptionId: 7, present: false }), known({ id: "sim_b", slot: 0, subscriptionId: 9 })],
      [sim({ slot: 0, subscriptionId: 7 })],
      ids()
    )
    expect(plan.seen.map((s) => s.id)).toEqual(["sim_a"])
    expect(plan.absent).toEqual(["sim_b"])
    expect(plan.created).toEqual([])
  })

  it("does not mark an already absent SIM absent again", () => {
    const plan = planSync([known({ id: "sim_a", slot: 0, present: false })], [], ids())
    expect(plan.absent).toEqual([])
  })

  it("without subscription ids (Android 8–9) matches slot + carrier", () => {
    const rows = [known({ id: "sim_a", slot: 0, carrier: "Safaricom" })]
    expect(planSync(rows, [sim({ slot: 0, carrier: "Safaricom" })], ids()).seen.map((s) => s.id)).toEqual(["sim_a"])
    const swapped = planSync(rows, [sim({ slot: 0, carrier: "Airtel" })], ids())
    expect(swapped.absent).toEqual(["sim_a"])
    expect(swapped.created).toHaveLength(1)
  })

  it("adopts a row stored without a subscription id when the app starts sending one", () => {
    const plan = planSync([known({ id: "sim_a", slot: 1, carrier: "Safaricom" })], [sim({ slot: 1, carrier: "Safaricom", subscriptionId: 4 })], ids())
    expect(plan.seen.map((s) => s.id)).toEqual(["sim_a"])
  })

  it("never matches one row twice (two identical carriers)", () => {
    const plan = planSync([known({ id: "sim_a", slot: 0 })], [sim({ slot: 0 }), sim({ slot: 1 })], ids())
    expect(plan.seen.map((s) => s.id)).toEqual(["sim_a"])
    expect(plan.created.map((c) => c.sim.slot)).toEqual([1])
  })

  it("an exact subscription match wins over a slot + carrier fallback", () => {
    const plan = planSync(
      [known({ id: "sim_old", slot: 0, subscriptionId: null }), known({ id: "sim_exact", slot: 1, subscriptionId: 5 })],
      [sim({ slot: 0, subscriptionId: 6 }), sim({ slot: 1, subscriptionId: 5 })],
      ids()
    )
    expect(Object.fromEntries(plan.seen.map((s) => [s.sim.slot, s.id]))).toEqual({ 0: "sim_old", 1: "sim_exact" })
  })
})
