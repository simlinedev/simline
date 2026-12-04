import { describe, expect, it } from "vitest"
import { derivePresence, NO_PUSH_UNREACHABLE_MS, type Presence, type PresenceInput, unreachableAt, WAKE_ANSWER_MS } from "./presence.js"

const NOW = Date.parse("2026-11-28T12:00:00Z")
const MIN = 60_000

/** An asleep phone: disconnected 20 minutes ago, FCM registered, nothing unanswered. */
const base: PresenceInput = {
  now: NOW,
  unpaired: false,
  updateRequired: false,
  connected: false,
  fcmRegistered: true,
  disconnectedAt: NOW - 20 * MIN,
  wakeUnansweredSince: null,
  checkinFailures: 0
}

const table: ReadonlyArray<readonly [name: string, input: Partial<PresenceInput>, expected: Presence]> = [
  ["connected", { connected: true }, "connected"],
  ["update required wins over connected and unreachable", { updateRequired: true, connected: true, wakeUnansweredSince: NOW - HOURS(1) }, "update_required"],
  ["unpaired wins over update required", { updateRequired: true, unpaired: true }, "unpaired"],
  ["connected wins over an unanswered wake (the socket is the answer)", { connected: true, wakeUnansweredSince: NOW - HOURS(1) }, "connected"],
  ["unpaired wins over everything", { unpaired: true, connected: true }, "unpaired"],
  ["disconnected with a token: asleep", {}, "asleep"],
  ["disconnected for days with a token, never had to wake: asleep", { disconnectedAt: NOW - HOURS(72) }, "asleep"],
  ["never connected but has a token: asleep", { disconnectedAt: null }, "asleep"],
  ["wake sent 4:59 ago, no hello yet: still asleep", { wakeUnansweredSince: NOW - WAKE_ANSWER_MS + 1000 }, "asleep"],
  ["wake sent exactly 5 min ago, no hello: unreachable", { wakeUnansweredSince: NOW - WAKE_ANSWER_MS }, "unreachable"],
  ["wake sent an hour ago, no hello: unreachable", { wakeUnansweredSince: NOW - HOURS(1) }, "unreachable"],
  ["one missed check-in: still asleep (normal priority may wait for Doze)", { checkinFailures: 1 }, "asleep"],
  ["two missed check-ins in a row: unreachable", { checkinFailures: 2 }, "unreachable"],
  ["no token, disconnected 9 min: asleep", { fcmRegistered: false, disconnectedAt: NOW - 9 * MIN }, "asleep"],
  ["no token, disconnected 10 min: unreachable", { fcmRegistered: false, disconnectedAt: NOW - NO_PUSH_UNREACHABLE_MS }, "unreachable"],
  ["no token, never connected: unreachable", { fcmRegistered: false, disconnectedAt: null }, "unreachable"],
  ["no token but connected: connected", { fcmRegistered: false, connected: true }, "connected"]
]

function HOURS(n: number) {
  return n * 60 * MIN
}

describe("derivePresence", () => {
  it.each(table)("%s", (_name, input, expected) => {
    expect(derivePresence({ ...base, ...input })).toBe(expected)
  })
})

describe("unreachableAt", () => {
  it("is the end of the wake's answer window, or 10 minutes after a token-less disconnect", () => {
    expect(unreachableAt(base)).toBeNull()
    expect(unreachableAt({ ...base, connected: true, wakeUnansweredSince: NOW })).toBeNull()
    expect(unreachableAt({ ...base, wakeUnansweredSince: NOW })).toBe(NOW + WAKE_ANSWER_MS)
    expect(unreachableAt({ ...base, fcmRegistered: false, disconnectedAt: NOW })).toBe(NOW + NO_PUSH_UNREACHABLE_MS)
    expect(unreachableAt({ ...base, fcmRegistered: false, disconnectedAt: NOW, wakeUnansweredSince: NOW - MIN })).toBe(
      NOW - MIN + WAKE_ANSWER_MS
    )
  })
})
