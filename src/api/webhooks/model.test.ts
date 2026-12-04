import { describe, expect, it } from "vitest"
import { afterFailure, AUTO_DISABLE_AFTER_MS, MAX_ATTEMPTS, matchesFilters, RETRY_DELAYS_SECONDS, shouldAutoDisable } from "./model.js"

describe("retry schedule", () => {
  it("is 8 attempts with exponential-ish backoff over about a day", () => {
    expect(MAX_ATTEMPTS).toBe(8)
    expect(RETRY_DELAYS_SECONDS).toEqual([30, 120, 600, 3600, 10800, 21600, 43200])
    for (let i = 1; i < RETRY_DELAYS_SECONDS.length; i++) expect(RETRY_DELAYS_SECONDS[i]).toBeGreaterThan(RETRY_DELAYS_SECONDS[i - 1]!)
    const total = RETRY_DELAYS_SECONDS.reduce((a, b) => a + b, 0)
    expect(total / 3600).toBeGreaterThan(20)
    expect(total / 3600).toBeLessThan(26)
    // Every delay fits a Queues delayed send (max 12 h).
    expect(Math.max(...RETRY_DELAYS_SECONDS)).toBeLessThanOrEqual(12 * 3600)
  })

  it("retries after attempts 1–7 and dead-letters after the 8th", () => {
    expect([1, 2, 3, 4, 5, 6, 7].map((n) => afterFailure(n, "message.sent"))).toEqual(
      RETRY_DELAYS_SECONDS.map((delaySeconds) => ({ _tag: "Retry", delaySeconds }))
    )
    expect(afterFailure(8, "message.sent")).toEqual({ _tag: "DeadLetter" })
    expect(afterFailure(1, "webhook.test")).toEqual({ _tag: "DeadLetter" })
  })

  it("auto-disables after 3 days of continuous failure", () => {
    const t0 = Date.parse("2026-11-28T00:00:00Z")
    expect(AUTO_DISABLE_AFTER_MS).toBe(3 * 24 * 3600_000)
    expect(shouldAutoDisable(null, t0)).toBe(false)
    expect(shouldAutoDisable(t0, t0 + AUTO_DISABLE_AFTER_MS - 1)).toBe(false)
    expect(shouldAutoDisable(t0, t0 + AUTO_DISABLE_AFTER_MS)).toBe(true)
  })
})

describe("matchesFilters", () => {
  const all = { events: ["message.received", "message.sent", "device.online"], deviceIds: null }
  const onlyA = { events: ["message.received"], deviceIds: ["dev_a"] }

  it("filters by event type", () => {
    expect(matchesFilters(all, { type: "message.sent", deviceId: "dev_a" })).toBe(true)
    expect(matchesFilters(all, { type: "message.failed", deviceId: "dev_a" })).toBe(false)
  })

  it("filters by device", () => {
    expect(matchesFilters(onlyA, { type: "message.received", deviceId: "dev_a" })).toBe(true)
    expect(matchesFilters(onlyA, { type: "message.received", deviceId: "dev_b" })).toBe(false)
    expect(matchesFilters(onlyA, { type: "message.received", deviceId: null })).toBe(false)
  })

  it("always matches test events", () => {
    expect(matchesFilters(onlyA, { type: "webhook.test", deviceId: null })).toBe(true)
  })
})
