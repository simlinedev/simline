import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import type { MessageLifecycleState } from "../device/events.js"
import { decodeCursor, encodeCursor, inboundMessageId, isForward, newMessageId } from "./model.js"

const at = (status: MessageLifecycleState, attempt = 1, errorCode: string | null = null) => ({ status, attempt, errorCode })

describe("isForward (status monotonicity)", () => {
  it("moves forward along the lifecycle", () => {
    expect(isForward(at("queued"), { state: "accepted", attempt: 1 })).toBe(true)
    expect(isForward(at("sent"), { state: "delivered", attempt: 1 })).toBe(true)
    expect(isForward(at("sent"), { state: "failed", attempt: 1 })).toBe(true)
  })

  it("never moves backwards, repeats, or between final states", () => {
    expect(isForward(at("delivered"), { state: "sent", attempt: 1 })).toBe(false)
    expect(isForward(at("delivered"), { state: "delivered", attempt: 1 })).toBe(false)
    expect(isForward(at("delivered"), { state: "failed", attempt: 1 })).toBe(false)
    expect(isForward(at("failed", 1, "RADIO_OFF"), { state: "delivered", attempt: 1 })).toBe(false)
  })

  it("lets the phone override a server expiry", () => {
    expect(isForward(at("failed", 1, "EXPIRED"), { state: "sent", attempt: 1 })).toBe(true)
    expect(isForward(at("failed", 1, "EXPIRED"), { state: "accepted", attempt: 1 })).toBe(false)
  })

  it("orders attempts first", () => {
    expect(isForward(at("failed", 1, "X"), { state: "queued", attempt: 2 })).toBe(true)
    expect(isForward(at("accepted", 2), { state: "delivered", attempt: 1 })).toBe(false)
  })
})

describe("cursors", () => {
  it("round-trips, including non-ASCII keys", async () => {
    const cursor = { at: 1_732_700_000_000, key: "Bank ✓" }
    expect(await Effect.runPromise(decodeCursor(encodeCursor(cursor)))).toEqual(cursor)
    expect(await Effect.runPromise(decodeCursor(null))).toBeNull()
  })

  it("rejects garbage", async () => {
    for (const bad of ["!!!", "bm90LWpzb24", encodeCursor({ at: 1, key: "x" }).slice(0, -3)]) {
      const exit = await Effect.runPromiseExit(decodeCursor(bad))
      expect(exit._tag).toBe("Failure")
    }
  })
})

describe("message ids", () => {
  it("are alphanumeric, as the device protocol requires", () => {
    expect(newMessageId()).toMatch(/^msg_[0-9a-f]{32}$/)
  })

  it("are deterministic for inbound texts", async () => {
    const a = await inboundMessageId("dev_1", "in_1")
    expect(a).toMatch(/^msg_[0-9a-f]{32}$/)
    expect(await inboundMessageId("dev_1", "in_1")).toBe(a)
    expect(await inboundMessageId("dev_2", "in_1")).not.toBe(a)
  })
})
