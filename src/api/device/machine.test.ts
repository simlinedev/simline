import { beforeEach, describe, expect, it } from "vitest"
import type { DeviceEvent } from "./events.js"
import {
  checkinIntervalMs,
  DeviceMachine,
  EXPIRED,
  IN_FLIGHT_WINDOW,
  MIN_WAKE_INTERVAL_MS,
  RECONNECT_GRACE_MS,
  WAKE_BACKOFF_BASE_MS,
  WAKE_BACKOFF_MAX_MS
} from "./machine.js"
import { openMemorySql } from "./testing.js"

const T0 = Date.parse("2026-11-27T10:00:00Z")
const HOUR = 3_600_000
const iso = (ms: number) => new Date(ms).toISOString()

const hello = {
  type: "hello" as const,
  protocolVersion: 1 as const,
  appVersionCode: 3,
  sims: [{ slot: 0, carrier: "Ethio Telecom", isDefault: true }],
  battery: { level: 54, charging: false },
  network: "lte" as const
}

const msg = (n: number, extra: { attempt?: number; expiresAt?: string } = {}) => ({
  id: `msg_${n}`,
  to: "+251911234567",
  body: `hello ${n}`,
  expiresAt: extra.expiresAt ?? iso(T0 + HOUR),
  ...(extra.attempt === undefined ? {} : { attempt: extra.attempt })
})

const status = (id: string, state: "sent" | "delivered" | "failed", attempt = 1, extra: { errorCode?: string } = {}) => ({
  type: "status" as const,
  id,
  attempt,
  state,
  parts: 1,
  at: iso(T0 + 1000),
  ...extra
})

let m: DeviceMachine

const events = (): Array<DeviceEvent> => m.pendingEvents(1000).map((e) => e.event)
const statusEvents = (id: string) =>
  events().filter((e) => e.type === "message.status" && e.id === id).map((e) => (e.type === "message.status" ? e.state : null))

beforeEach(async () => {
  m = new DeviceMachine(await openMemorySql(), "dev_test")
  m.migrate()
})

describe("enqueue", () => {
  it("is idempotent by id + attempt", () => {
    expect(m.enqueue(msg(1), T0).outcome).toBe("queued")
    expect(m.enqueue(msg(1), T0).outcome).toBe("duplicate")
    expect(m.enqueue(msg(1, { attempt: 1 }), T0).outcome).toBe("duplicate")
    expect(m.enqueue(msg(1, { attempt: 2 }), T0).outcome).toBe("busy")
    expect(m.state(false, false, T0).messages.queued).toBe(1)
  })

  it("stores an already-expired message as failed/EXPIRED", () => {
    const r = m.enqueue(msg(1, { expiresAt: iso(T0 - 1) }), T0)
    expect(r).toMatchObject({ outcome: "expired", state: "failed", errorCode: EXPIRED })
    expect(statusEvents("msg_1")).toEqual(["failed"])
  })

  it("re-running migrations is harmless", () => {
    m.enqueue(msg(1), T0)
    m.migrate()
    expect(m.message("msg_1")?.state).toBe("queued")
  })
})

describe("ordered dispatch", () => {
  it("dispatches oldest first within the in-flight window", () => {
    for (let i = 1; i <= IN_FLIGHT_WINDOW + 2; i++) m.enqueue(msg(i), T0)
    const first = m.pump(T0)
    expect(first.map((f) => (f.type === "send" ? f.id : ""))).toEqual(
      Array.from({ length: IN_FLIGHT_WINDOW }, (_, i) => `msg_${i + 1}`)
    )
    expect(m.pump(T0)).toEqual([])

    m.onAck({ type: "ack", id: "msg_1" }, T0)
    expect(m.pump(T0).map((f) => (f.type === "send" ? f.id : ""))).toEqual([`msg_${IN_FLIGHT_WINDOW + 1}`])
  })

  it("writes complete send frames", () => {
    m.enqueue({ ...msg(1), simSlot: 1 }, T0)
    expect(m.pump(T0)).toEqual([
      { type: "send", id: "msg_1", to: "+251911234567", body: "hello 1", simSlot: 1, attempt: 1, expiresAt: iso(T0 + HOUR) }
    ])
  })

  it("carries an iMessage channel in send frames (also when re-sent after hello); SMS stays implicit", () => {
    m.enqueue({ ...msg(1), channel: "imessage" }, T0)
    m.enqueue({ ...msg(2), channel: "sms_or_imessage" }, T0)
    m.enqueue({ ...msg(3), channel: "sms" }, T0)
    const frames = m.pump(T0)
    expect(frames.map((f) => (f.type === "send" ? (f.channel ?? "(none)") : ""))).toEqual(["imessage", "sms_or_imessage", "(none)"])
    expect(m.onHello(hello, T0 + 1).map((f) => (f.type === "send" ? (f.channel ?? "(none)") : ""))).toEqual([
      "imessage",
      "sms_or_imessage",
      "(none)"
    ])
  })
})

describe("storage upgrades", () => {
  it("adds the channel column to a database created before it (schema version 1)", async () => {
    const sql = await openMemorySql()
    // A DO from an older version: the original tables, no schemaVersion.
    sql.exec(`CREATE TABLE messages (
      id TEXT PRIMARY KEY, seq INTEGER NOT NULL, to_number TEXT NOT NULL, body TEXT NOT NULL, sim_slot INTEGER,
      attempt INTEGER NOT NULL, state TEXT NOT NULL, expires_at INTEGER NOT NULL, parts INTEGER, error_code TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, dispatched_at INTEGER, accepted_at INTEGER,
      sent_at INTEGER, delivered_at INTEGER, failed_at INTEGER)`)
    sql.exec(`INSERT INTO messages (id, seq, to_number, body, attempt, state, expires_at, created_at, updated_at)
      VALUES ('msg_old', 1, '+251911234567', 'old', 1, 'queued', ?, ?, ?)`, T0 + HOUR, T0, T0)
    const old = new DeviceMachine(sql, "dev_old")
    old.migrate()
    old.migrate()
    old.enqueue({ ...msg(2), channel: "imessage" }, T0)
    expect(old.pump(T0).map((f) => (f.type === "send" ? [f.id, f.channel] : null))).toEqual([
      ["msg_old", undefined],
      ["msg_2", "imessage"]
    ])
  })
})

describe("status handling", () => {
  beforeEach(() => {
    m.enqueue(msg(1), T0)
    m.pump(T0)
  })

  it("ignores duplicate ack and status frames", () => {
    m.onAck({ type: "ack", id: "msg_1" }, T0)
    m.onAck({ type: "ack", id: "msg_1" }, T0)
    m.onStatus(status("msg_1", "sent"), T0)
    m.onStatus(status("msg_1", "sent"), T0)
    m.onStatus(status("msg_1", "delivered"), T0)
    m.onStatus(status("msg_1", "delivered"), T0)
    expect(statusEvents("msg_1")).toEqual(["accepted", "sent", "delivered"])
    expect(m.message("msg_1")?.state).toBe("delivered")
  })

  it("handles out-of-order frames: delivered before sent, status before ack", () => {
    m.onStatus(status("msg_1", "delivered"), T0) // ack and sent were lost / reordered
    m.onStatus(status("msg_1", "sent"), T0) // late
    m.onAck({ type: "ack", id: "msg_1" }, T0) // late
    expect(m.message("msg_1")?.state).toBe("delivered")
    expect(statusEvents("msg_1")).toEqual(["delivered"])
  })

  it("a terminal state is final for the attempt", () => {
    m.onStatus(status("msg_1", "failed", 1, { errorCode: "RESULT_ERROR_GENERIC_FAILURE" }), T0)
    m.onStatus(status("msg_1", "delivered"), T0)
    expect(m.message("msg_1")).toMatchObject({ state: "failed", errorCode: "RESULT_ERROR_GENERIC_FAILURE" })
  })

  it("ignores status for unknown ids and other attempts", () => {
    m.onStatus(status("msg_404", "sent"), T0)
    m.onStatus(status("msg_1", "sent", 2), T0)
    expect(m.message("msg_1")?.state).toBe("dispatched")
    expect(events()).toEqual([])
  })

  it("a retry is a new attempt on the same message and can end delivered", () => {
    m.onStatus(status("msg_1", "failed", 1, { errorCode: "RESULT_ERROR_NO_SERVICE" }), T0)
    expect(m.enqueue(msg(1, { attempt: 2 }), T0)).toMatchObject({ outcome: "retry", attempt: 2, state: "queued" })
    const [frame] = m.pump(T0)
    expect(frame).toMatchObject({ type: "send", id: "msg_1", attempt: 2 })
    m.onStatus(status("msg_1", "failed", 1), T0) // stale attempt-1 duplicate
    m.onStatus(status("msg_1", "delivered", 2), T0)
    expect(m.message("msg_1")).toMatchObject({ state: "delivered", attempt: 2, errorCode: null })
  })
})

describe("reconnect mid-flight", () => {
  it("re-sends unacked sends in order after hello, but not accepted ones", () => {
    for (let i = 1; i <= 3; i++) m.enqueue(msg(i), T0)
    m.onHello(hello, T0)
    m.onAck({ type: "ack", id: "msg_2" }, T0)
    m.onDisconnect(T0)
    m.enqueue(msg(4), T0)

    const frames = m.onHello(hello, T0 + 5000)
    expect(frames.map((f) => (f.type === "send" ? f.id : f.type))).toEqual(["msg_1", "msg_3", "msg_4"])
    expect(m.message("msg_2")?.state).toBe("accepted")
  })
})

describe("expiry", () => {
  it("fails queued and dispatched messages past expiresAt and cancels dispatched ones", () => {
    m.enqueue(msg(1, { expiresAt: iso(T0 + 1000) }), T0)
    m.enqueue(msg(2, { expiresAt: iso(T0 + 1000) }), T0)
    m.enqueue(msg(3, { expiresAt: iso(T0 + 1000) }), T0)
    m.pump(T0) // all three dispatched
    m.onAck({ type: "ack", id: "msg_3" }, T0) // accepted: no longer subject to TTL
    m.enqueue(msg(4, { expiresAt: iso(T0 + 2000) }), T0)
    m.onDisconnect(T0)

    expect(m.nextAlarmAt(T0, false)).toBe(T0 + 1000)
    expect(m.expire(T0 + 999)).toEqual([])
    expect(m.expire(T0 + 1000)).toEqual([
      { type: "cancel", id: "msg_1" },
      { type: "cancel", id: "msg_2" }
    ])
    expect(m.message("msg_1")).toMatchObject({ state: "failed", errorCode: EXPIRED })
    expect(m.message("msg_3")?.state).toBe("accepted")
    expect(m.message("msg_4")?.state).toBe("queued")
    m.expire(T0 + 2000)
    expect(m.message("msg_4")).toMatchObject({ state: "failed", errorCode: EXPIRED })
  })

  it("cancels on a late ack, and lets the device's real outcome override the expiry", () => {
    m.enqueue(msg(1, { expiresAt: iso(T0 + 1000) }), T0)
    m.pump(T0)
    m.expire(T0 + 1000)
    expect(m.onAck({ type: "ack", id: "msg_1" }, T0 + 1500)).toEqual([{ type: "cancel", id: "msg_1" }])
    m.onStatus(status("msg_1", "sent"), T0 + 1600)
    expect(m.message("msg_1")).toMatchObject({ state: "sent", errorCode: null })
    m.onStatus(status("msg_1", "delivered"), T0 + 1700)
    expect(statusEvents("msg_1")).toEqual(["failed", "sent", "delivered"])
  })

  it("does not dispatch an expired-but-not-yet-swept message", () => {
    m.enqueue(msg(1, { expiresAt: iso(T0 + 1000) }), T0)
    expect(m.pump(T0 + 1000)).toEqual([])
  })
})

describe("inbound", () => {
  const inbound = { type: "inbound" as const, localId: "in_1", from: "MyBank", body: "Code 1234", receivedAt: iso(T0) }

  it("persists once, emits one event, acks every time", () => {
    expect(m.onInbound(inbound, T0)).toEqual([{ type: "inboundAck", localId: "in_1" }])
    expect(m.onInbound(inbound, T0)).toEqual([{ type: "inboundAck", localId: "in_1" }])
    expect(events()).toEqual([
      { type: "message.inbound", deviceId: "dev_test", localId: "in_1", from: "MyBank", body: "Code 1234", receivedAt: iso(T0) }
    ])
  })

  it("outbox drains by sequence", () => {
    m.onInbound(inbound, T0)
    m.onInbound({ ...inbound, localId: "in_2" }, T0)
    const [first] = m.pendingEvents(1)
    m.deleteEvents(first!.seq)
    expect(m.pendingEvents().map((e) => (e.event.type === "message.inbound" ? e.event.localId : ""))).toEqual(["in_2"])
    expect(m.nextAlarmAt(T0, true)).toBe(T0 + 10_000)
  })
})

describe("FCM wake bookkeeping", () => {
  it("wakes only when offline with pending work, debounced on enqueue, backed off on alarm", () => {
    expect(m.wakeDue(T0, false, "enqueue")).toBe(false) // nothing pending
    m.enqueue(msg(1), T0)
    expect(m.wakeDue(T0, true, "enqueue")).toBe(false) // online
    expect(m.wakeDue(T0, false, "enqueue")).toBe(true)

    m.recordWake(T0, { _tag: "Sent" })
    expect(m.wakeDue(T0 + MIN_WAKE_INTERVAL_MS - 1, false, "enqueue")).toBe(false)
    expect(m.wakeDue(T0 + MIN_WAKE_INTERVAL_MS, false, "enqueue")).toBe(true)
    expect(m.wakeDue(T0 + WAKE_BACKOFF_BASE_MS - 1, false, "alarm")).toBe(false)
    expect(m.wakeDue(T0 + WAKE_BACKOFF_BASE_MS, false, "alarm")).toBe(true)
    expect(m.nextAlarmAt(T0, false)).toBe(T0 + WAKE_BACKOFF_BASE_MS)

    m.recordWake(T0 + WAKE_BACKOFF_BASE_MS, { _tag: "Sent" })
    expect(m.wake().nextAt).toBe(T0 + 3 * WAKE_BACKOFF_BASE_MS)
  })

  it("never gives up on a token, even after UNREGISTERED", () => {
    m.setFcmToken("tok")
    m.enqueue(msg(1), T0)
    let now = T0
    for (let i = 0; i < 20; i++) {
      m.recordWake(now, { _tag: "Failed", reason: "unregistered" })
      now = m.wake().nextAt!
    }
    expect(m.fcmToken()).toBe("tok")
    expect(m.wake().nextAt! - m.wake().lastAt!).toBe(WAKE_BACKOFF_MAX_MS)
    expect(m.wake().lastResult).toBe("failed:unregistered")
  })

  it("hello resets the backoff; disconnect with pending work schedules a wake after a grace period", () => {
    m.enqueue(msg(1), T0)
    m.recordWake(T0, { _tag: "Sent" })
    m.onHello(hello, T0 + 1000)
    expect(m.wake()).toMatchObject({ attempts: 0, nextAt: null })
    m.onDisconnect(T0 + 2000) // msg_1 still dispatched, not acked
    expect(m.wake().nextAt).toBe(T0 + 2000 + RECONNECT_GRACE_MS)
  })
})

describe("presence", () => {
  it("reports hello, heartbeat, battery and message counts", () => {
    m.onConnect(T0)
    m.onHello(hello, T0)
    m.onHeartbeat({ type: "heartbeat", battery: { level: 50, charging: true }, queueDepth: 2, signal: 3 }, T0 + 60_000)
    m.enqueue(msg(1), T0)
    m.setFcmToken("tok")
    expect(m.state(true, true, T0 + 60_000)).toMatchObject({
      deviceId: "dev_test",
      connected: true,
      linkReady: true,
      connectedAt: iso(T0),
      lastHelloAt: iso(T0),
      lastHeartbeatAt: iso(T0 + 60_000),
      appVersionCode: 3,
      network: "lte",
      battery: { level: 50, charging: true },
      sims: hello.sims,
      queueDepth: 2,
      signal: 3,
      fcmRegistered: true,
      presence: "connected",
      lastSeenAt: iso(T0 + 60_000),
      checkinsSupported: false,
      messages: { queued: 1, dispatched: 0 }
    })
    m.onFrame(T0 + 90_000)
    m.onDisconnect(T0 + 100_000)
    expect(m.state(false, false, T0 + 200_000)).toMatchObject({ presence: "asleep", lastSeenAt: iso(T0 + 90_000) })
  })

  it("reads CHECKIN_INTERVAL_MINUTES", () => {
    expect(checkinIntervalMs(undefined)).toBeUndefined()
    expect(checkinIntervalMs("")).toBeUndefined()
    expect(checkinIntervalMs("abc")).toBeUndefined()
    expect(checkinIntervalMs("-5")).toBeUndefined()
    expect(checkinIntervalMs("30")).toBe(30 * 60_000)
    expect(checkinIntervalMs("0")).toBe(0)
  })
})
