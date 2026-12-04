import type { AppVersionPolicy, InboundFilters, SimConfig } from "../../protocol/index.js"
import { Effect, Option } from "effect"
import { beforeEach, describe, expect, it } from "vitest"
import { DEFAULT_APP_VERSION_POLICY } from "../appVersions/policy.js"
import type { DeviceEvent } from "./events.js"
import { Fcm, FcmError, type FcmErrorReason } from "./fcm.js"
import {
  ACK_TIMEOUT_MS,
  CHECKIN_INTERVAL_MS,
  CHECKIN_MAX_INTERVAL_MS,
  DeviceMachine,
  EXPIRED,
  MIN_WAKE_INTERVAL_MS,
  RECONNECT_GRACE_MS,
  WAKE_BACKOFF_BASE_MS
} from "./machine.js"
import { NO_PUSH_UNREACHABLE_MS, WAKE_ANSWER_MS } from "./presence.js"
import { EventSink, EventSinkError, Session, SimDirectory, SimDirectoryError } from "./session.js"
import type { Sql } from "./sql.js"
import { FakeHost, type FakeSocket, openMemorySql } from "./testing.js"

const iso = (ms: number) => new Date(ms).toISOString()

let host: FakeHost
let session: Session
let wakes: Array<string>
let checkins: Array<string>
let fcmFailure: FcmErrorReason | null
let published: Array<DeviceEvent>
let sinkDown: boolean
let synced: Array<Array<number>>
let simDirectoryDown: boolean
let simSettings: Array<SimConfig>
let storedFilters: InboundFilters | null
let filtersDown: boolean
let recordedVersions: Array<number>

const run = <A>(program: Effect.Effect<A, never, Fcm | EventSink | SimDirectory>) =>
  Effect.runPromise(
    program.pipe(
      Effect.provideService(Fcm, {
        wake: (token, options) =>
          Effect.suspend(() => {
            if ((options?.kind ?? "wake") === "wake") wakes.push(token)
            else checkins.push(token)
            return fcmFailure ? Effect.fail(new FcmError({ reason: fcmFailure, detail: "mock" })) : Effect.void
          })
      }),
      Effect.provideService(SimDirectory, {
        sync: (_deviceId, sims) =>
          Effect.suspend(() => {
            synced.push(sims.map((s) => s.slot))
            return simDirectoryDown ? Effect.fail(new SimDirectoryError({ detail: "d1 down" })) : Effect.succeed(simSettings)
          }),
        inboundFilters: () =>
          Effect.suspend(() =>
            filtersDown ? Effect.fail(new SimDirectoryError({ detail: "d1 down" })) : Effect.succeed(Option.fromNullishOr(storedFilters))
          ),
        recordAppVersion: (_deviceId, code) => Effect.sync(() => void recordedVersions.push(code))
      }),
      Effect.provideService(EventSink, {
        send: (events) =>
          Effect.suspend(() => {
            if (sinkDown) return Effect.fail(new EventSinkError({ detail: "queue down" }))
            published.push(...events)
            return Effect.void
          })
      })
    )
  )

const frame = (ws: FakeSocket, value: unknown) => run(session.onMessage(ws, JSON.stringify(value)))
const hello = (ws: FakeSocket) =>
  frame(ws, {
    type: "hello",
    protocolVersion: 1,
    appVersionCode: 1,
    sims: [{ slot: 0, carrier: "Safaricom", isDefault: true }],
    battery: { level: 80, charging: true },
    network: "wifi"
  })
const dispatch = (n: number, ttlMs = 3_600_000) =>
  run(session.dispatch({ type: "send", id: `msg_${n}`, to: "+251911234567", body: `hi ${n}`, attempt: 1, expiresAt: iso(host.time + ttlMs) }))
const status = (ws: FakeSocket, id: string, state: string, attempt = 1) =>
  frame(ws, { type: "status", id, attempt, state, parts: 1, at: iso(host.time) })
const sentIds = (ws: FakeSocket) => ws.frames("send").map((f) => f.id)
const statusesOf = (id: string) =>
  published.filter((e) => e.type === "message.status" && e.id === id).map((e) => (e.type === "message.status" ? e.state : ""))

beforeEach(async () => {
  host = new FakeHost()
  const machine = new DeviceMachine(await openMemorySql(), "dev_test")
  machine.migrate()
  session = new Session(machine, host)
  wakes = []
  checkins = []
  fcmFailure = null
  published = []
  sinkDown = false
  synced = []
  recordedVersions = []
  simDirectoryDown = false
  simSettings = []
  storedFilters = null
  filtersDown = false
})

describe("online flow", () => {
  it("connect → config, hello → dispatch, ack + status → events on the queue", async () => {
    const ws = host.connect()
    await run(session.onConnect(ws))
    expect(ws.drain()).toEqual([{ type: "config", sendRatePerMinute: 20, heartbeatSeconds: 60 }])

    // Not dispatched before hello.
    const before = await dispatch(1)
    expect(before.body).toMatchObject({ outcome: "queued", state: "queued", deviceOnline: false })
    expect(ws.sent).toEqual([])

    await hello(ws)
    expect(sentIds(ws)).toEqual(["msg_1"])

    const second = await dispatch(2)
    expect(second).toMatchObject({ status: 202, body: { id: "msg_2", state: "dispatched", deviceOnline: true } })
    expect(sentIds(ws)).toEqual(["msg_1", "msg_2"])

    await frame(ws, { type: "ack", id: "msg_1" })
    await status(ws, "msg_1", "sent")
    await status(ws, "msg_1", "delivered")
    expect(statusesOf("msg_1")).toEqual(["accepted", "sent", "delivered"])
    expect(published[0]).toMatchObject({ type: "device.presence", deviceId: "dev_test", online: true })
    expect(published[1]).toMatchObject({ type: "message.status", deviceId: "dev_test", id: "msg_1", attempt: 1 })
    expect(wakes).toEqual([])
  })

  it("emits device.presence online on the first hello, and nothing when the phone merely goes to sleep", async () => {
    const presence = () => published.flatMap((e) => (e.type === "device.presence" ? [e.online] : []))
    const a = host.connect()
    await run(session.onConnect(a))
    expect(presence()).toEqual([]) // connected but no hello yet
    await hello(a)
    await hello(a) // a repeated hello is not a change
    expect(presence()).toEqual([true])
    // A replacing connection: the old socket closes while the new one is open.
    const b = host.connect()
    await run(session.onConnect(b))
    a.close()
    await run(session.onClose(a))
    await hello(b)
    expect(presence()).toEqual([true])
    b.close()
    host.disconnect(b)
    await run(session.onClose(b))
    // Asleep is not offline: no device.offline for an ordinary disconnect.
    expect(presence()).toEqual([true])
    await run(session.setFcmToken({ fcmToken: "tok" }))
    host.advance(24 * 3_600_000)
    await run(session.onAlarm())
    expect(presence()).toEqual([true])
    expect((await run(session.state())).presence).toBe("asleep")
  })

  it("closes a socket that talks without a hello (4000) so the app reconnects; a hello'd socket stays open", async () => {
    const stuck = host.connect()
    await run(session.onConnect(stuck))
    // e.g. its hello was rejected, or it predates a deploy: heartbeats keep coming.
    await frame(stuck, { type: "heartbeat", battery: { level: 90, charging: false }, queueDepth: 0, signal: 4 })
    expect(stuck.closedWith).toEqual({ code: 4000, reason: "hello required" })

    const ok = host.connect()
    await run(session.onConnect(ok))
    await hello(ok)
    await frame(ok, { type: "heartbeat", battery: { level: 90, charging: false }, queueDepth: 0, signal: 4 })
    expect(ok.closedWith).toBeNull()
  })

  it("accepts a hello without protocolVersion (Android up to 0.2.1) and dispatches", async () => {
    const ws = host.connect()
    await run(session.onConnect(ws))
    await dispatch(1)
    await frame(ws, { type: "hello", appVersionCode: 201, sims: [{ slot: 0, carrier: "Carrier", isDefault: true }], battery: { level: 94, charging: false }, network: "wifi" })
    expect(sentIds(ws)).toEqual(["msg_1"])
    expect(ws.closedWith).toBeNull()
  })

  it("rejects an invalid dispatch body and ignores invalid frames", async () => {
    expect((await run(session.dispatch({ id: "nope" }))).status).toBe(400)
    const ws = host.connect()
    await run(session.onMessage(ws, "{not json"))
    await run(session.onMessage(ws, JSON.stringify({ type: "status", id: "msg_1", attempt: 1, state: "bogus" })))
    expect(ws.sent).toEqual([])
  })

  it("409 when a new attempt is requested while the current one is in flight", async () => {
    await dispatch(1)
    const r = await run(
      session.dispatch({ id: "msg_1", to: "+251911234567", body: "x", attempt: 2, expiresAt: iso(host.time + 60_000) })
    )
    expect(r.status).toBe(409)
  })
})

describe("duplicate and out-of-order frames over the socket", () => {
  it("ignores duplicates and late frames", async () => {
    const ws = host.connect()
    await run(session.onConnect(ws))
    await hello(ws)
    await dispatch(1)
    await status(ws, "msg_1", "delivered")
    await status(ws, "msg_1", "delivered")
    await status(ws, "msg_1", "sent")
    await frame(ws, { type: "ack", id: "msg_1" })
    expect(statusesOf("msg_1")).toEqual(["delivered"])
    expect((await run(session.state())).messages.delivered).toBe(1)
  })
})

describe("reconnect mid-flight", () => {
  it("re-sends unacked sends on the new socket, in order, and nothing on the old one", async () => {
    const a = host.connect()
    await run(session.onConnect(a))
    await hello(a)
    await dispatch(1)
    await dispatch(2)
    await dispatch(3)
    await frame(a, { type: "ack", id: "msg_1" })
    // Socket drops; msg_2 and msg_3 were written but never acked.
    host.disconnect(a)
    await run(session.onClose(a))
    await dispatch(4)

    const b = host.connect()
    await run(session.onConnect(b))
    b.drain()
    await hello(b)
    expect(b.sent.map((f) => [f.type, f.id])).toEqual([
      ["config", undefined], // SIM settings first
      ["send", "msg_2"],
      ["send", "msg_3"],
      ["send", "msg_4"]
    ])
    await frame(b, { type: "ack", id: "msg_2" })
    await frame(b, { type: "ack", id: "msg_2" }) // duplicate after resend
    expect(statusesOf("msg_2")).toEqual(["accepted"])
  })

  it("a replaced socket closing does not mark the device offline", async () => {
    const a = host.connect()
    await run(session.onConnect(a))
    await hello(a)
    const b = host.connect()
    await run(session.onConnect(b))
    await hello(b)
    host.disconnect(a)
    await run(session.onClose(a))
    await dispatch(1)
    expect(sentIds(b)).toEqual(["msg_1"])
    expect(wakes).toEqual([])
  })
})

describe("expiry via alarm", () => {
  it("fails unaccepted messages at expiresAt and cancels the dispatched ones", async () => {
    const ws = host.connect()
    await run(session.onConnect(ws))
    await hello(ws)
    await dispatch(1, 5_000)
    expect(host.alarm).toBe(host.time + 5_000)

    host.advance(5_000)
    await run(session.onAlarm())
    expect(ws.frames("cancel")).toEqual([{ type: "cancel", id: "msg_1" }])
    expect(statusesOf("msg_1")).toEqual(["failed"])
    expect(published.at(-1)).toMatchObject({ errorCode: EXPIRED })
    expect(host.alarm).toBeNull()
  })
})

describe("offline → FCM wake (FCM mocked)", () => {
  beforeEach(async () => {
    await run(session.setFcmToken({ fcmToken: "fcm-token-1" }))
  })

  it("drops a silent socket whose send isn't acked, wakes the phone, re-sends after hello", async () => {
    // The app connects and says hello, then the OS freezes it: the socket still looks open.
    const ws = host.connect()
    await run(session.onConnect(ws))
    await hello(ws)
    await dispatch(1)
    expect(sentIds(ws)).toEqual(["msg_1"])
    expect(wakes).toEqual([]) // online, so no wake yet
    expect(host.alarm).toBe(host.time + ACK_TIMEOUT_MS)

    host.advance(ACK_TIMEOUT_MS)
    await run(session.onAlarm())
    expect(ws.closedWith).toEqual({ code: 4000, reason: "no ack" })
    expect(wakes).toEqual(["fcm-token-1"])
    expect((await run(session.state())).connected).toBe(false)

    // Woken by the push, the app reconnects and the unacked send goes out again.
    const ws2 = host.connect()
    await run(session.onConnect(ws2))
    await hello(ws2)
    expect(sentIds(ws2)).toEqual(["msg_1"])
  })

  it("keeps a socket that is slow to ack but still talking", async () => {
    const ws = host.connect()
    await run(session.onConnect(ws))
    await hello(ws)
    await dispatch(1)
    host.advance(ACK_TIMEOUT_MS - 1_000)
    await frame(ws, { type: "heartbeat", battery: { level: 80, charging: true }, queueDepth: 1, signal: 3 })
    host.advance(2_000)
    await run(session.onAlarm())
    expect(ws.closedWith).toBeNull()
    expect(wakes).toEqual([])
  })

  it("wakes on enqueue, debounces, retries from the alarm with backoff, stops after hello", async () => {
    await dispatch(1)
    expect(wakes).toEqual(["fcm-token-1"])
    expect(host.alarm).toBe(host.time + WAKE_BACKOFF_BASE_MS)

    host.advance(MIN_WAKE_INTERVAL_MS - 1)
    await dispatch(2)
    expect(wakes).toHaveLength(1) // debounced

    host.advance(WAKE_BACKOFF_BASE_MS - MIN_WAKE_INTERVAL_MS + 1)
    await run(session.onAlarm())
    expect(wakes).toHaveLength(2)
    expect(host.alarm).toBe(host.time + 2 * WAKE_BACKOFF_BASE_MS)

    // The phone wakes up and connects: everything is dispatched, no more wakes.
    const ws = host.connect()
    await run(session.onConnect(ws))
    await hello(ws)
    expect(sentIds(ws)).toEqual(["msg_1", "msg_2"])
    await frame(ws, { type: "ack", id: "msg_1" })
    await frame(ws, { type: "ack", id: "msg_2" })
    expect((await run(session.state())).wake).toMatchObject({ attempts: 0, nextAt: null, lastResult: "sent" })
    host.advance(10 * WAKE_BACKOFF_BASE_MS)
    await run(session.onAlarm())
    expect(wakes).toHaveLength(2)
  })

  it("keeps the token and keeps retrying when FCM says UNREGISTERED", async () => {
    fcmFailure = "unregistered"
    await dispatch(1)
    for (let i = 0; i < 5; i++) {
      host.time = host.alarm!
      await run(session.onAlarm())
    }
    expect(wakes).toHaveLength(6)
    const state = await run(session.state())
    expect(state.fcmRegistered).toBe(true)
    expect(state.wake).toMatchObject({ attempts: 6, lastResult: "failed:unregistered" })
  })

  it("wakes after the reconnect grace period when the socket drops with work in flight", async () => {
    const ws = host.connect()
    await run(session.onConnect(ws))
    await hello(ws)
    await dispatch(1)
    host.disconnect(ws)
    await run(session.onClose(ws))
    expect(wakes).toEqual([])
    expect(host.alarm).toBe(host.time + RECONNECT_GRACE_MS)
    host.advance(RECONNECT_GRACE_MS)
    await run(session.onAlarm())
    expect(wakes).toEqual(["fcm-token-1"])
  })

  it("records a skipped wake when no token is registered", async () => {
    await run(session.setFcmToken({ fcmToken: null }))
    await dispatch(1)
    expect(wakes).toEqual([])
    expect((await run(session.state())).wake.lastResult).toBe("skipped:no_token")
  })
})

describe("inbound", () => {
  const inbound = { type: "inbound", localId: "in_1", from: "+251911000000", body: "Hi", receivedAt: "2026-11-27T10:00:00Z" }

  it("publishes once and acks every delivery", async () => {
    const ws = host.connect()
    await hello(ws)
    await frame(ws, inbound)
    await frame(ws, inbound)
    expect(ws.frames("inboundAck")).toHaveLength(2)
    expect(published.filter((e) => e.type === "message.inbound")).toHaveLength(1)
  })

  it("acks after persisting even if the queue is down, and flushes the outbox later", async () => {
    sinkDown = true
    const ws = host.connect()
    await frame(ws, inbound)
    expect(ws.frames("inboundAck")).toEqual([{ type: "inboundAck", localId: "in_1" }])
    expect(published).toEqual([])
    expect((await run(session.state())).outboxPending).toBe(1)
    expect(host.alarm).not.toBeNull()

    sinkDown = false
    host.time = host.alarm!
    await run(session.onAlarm())
    expect(published).toMatchObject([{ type: "message.inbound", localId: "in_1", deviceId: "dev_test" }])
    expect((await run(session.state())).outboxPending).toBe(0)
  })
})

describe("PUT /fcm-token body", () => {
  it("accepts { fcmToken: string } and { fcmToken: null }, rejects anything else", async () => {
    expect((await run(session.setFcmToken({ fcmToken: "tok" }))).status).toBe(204)
    expect((await run(session.state())).fcmRegistered).toBe(true)
    expect((await run(session.setFcmToken({ fcmToken: null }))).status).toBe(204)
    expect((await run(session.state())).fcmRegistered).toBe(false)
    for (const bad of [{}, { fcmToken: 1 }, null, "tok"]) {
      expect((await run(session.setFcmToken(bad))).status).toBe(400)
    }
  })
})

describe("POST /disconnect (unpaired)", () => {
  it("fails unfinished messages, keeps history, clears the token, stops wakes, closes with 4001", async () => {
    await run(session.setFcmToken({ fcmToken: "fcm-token-1" }))
    const ws = host.connect()
    await run(session.onConnect(ws))
    await hello(ws)
    await dispatch(1)
    await dispatch(2)
    await dispatch(3)
    await frame(ws, { type: "ack", id: "msg_1" })
    await status(ws, "msg_1", "delivered")
    await frame(ws, { type: "ack", id: "msg_2" }) // accepted, never finishes
    host.disconnect(ws)
    await run(session.onClose(ws)) // msg_3 in flight → wake retry scheduled
    await dispatch(4) // queued while offline → wake
    expect(wakes).toHaveLength(1)

    const ws2 = host.connect()
    await run(session.onConnect(ws2))
    const result = await run(session.disconnect())
    expect(result.status).toBe(204)
    expect(ws2.closedWith).toEqual({ code: 4001, reason: "unpaired" })

    for (const id of ["msg_2", "msg_3", "msg_4"]) {
      expect(session.machine.message(id)).toMatchObject({ state: "failed", errorCode: "DEVICE_UNPAIRED" })
      expect(published.filter((e) => e.type === "message.status" && e.id === id).at(-1)).toMatchObject({
        state: "failed",
        errorCode: "DEVICE_UNPAIRED"
      })
    }
    expect(session.machine.message("msg_1")?.state).toBe("delivered") // history kept

    const state = await run(session.state())
    expect(state).toMatchObject({ fcmRegistered: false, messages: { delivered: 1, failed: 3 } })
    expect(state.wake).toMatchObject({ nextAt: null, lastResult: "unpaired" })
    expect(host.alarm).toBeNull()

    // The socket close that follows does not schedule any wake.
    host.disconnect(ws2)
    await run(session.onClose(ws2))
    host.advance(3_600_000)
    await run(session.onAlarm())
    expect(wakes).toHaveLength(1)
    expect(host.alarm).toBeNull()
  })
})

describe("SIM settings", () => {
  const support: SimConfig = { slot: 0, label: "Support line", phoneNumber: "+12125550142", sendingEnabled: true, isDefaultSender: true }

  it("syncs the SIMs on hello and sends config.sims before any send", async () => {
    simSettings = [support]
    const ws = host.connect()
    await run(session.onConnect(ws))
    await dispatch(1)
    ws.drain()
    await hello(ws)
    expect(synced).toEqual([[0]])
    expect(ws.sent.map((f) => f.type)).toEqual(["config", "send"])
    expect(ws.sent[0]).toEqual({ type: "config", sendRatePerMinute: 20, heartbeatSeconds: 60, sims: [support] })
  })

  it("re-sends the cached settings when D1 is unreachable, and nothing before the first sync", async () => {
    const ws = host.connect()
    await run(session.onConnect(ws))
    simDirectoryDown = true
    ws.drain()
    await hello(ws)
    expect(ws.frames("config")).toEqual([])

    simDirectoryDown = false
    simSettings = [support]
    await hello(ws)
    simDirectoryDown = true
    ws.drain()
    await hello(ws)
    expect(ws.frames("config")).toEqual([{ type: "config", sendRatePerMinute: 20, heartbeatSeconds: 60, sims: [support] }])
  })

  it("PUT /sims stores the settings and pushes them to an online phone only", async () => {
    const disabled: SimConfig = { ...support, sendingEnabled: false }
    // Offline: stored, nothing written.
    expect((await run(session.setSims({ sims: [disabled] }))).status).toBe(204)
    expect((await run(session.state())).simConfig).toEqual([disabled])

    const ws = host.connect()
    await run(session.onConnect(ws))
    // The config on connect already carries the cached settings.
    expect(ws.drain()).toEqual([{ type: "config", sendRatePerMinute: 20, heartbeatSeconds: 60, sims: [disabled] }])
    simSettings = [disabled]
    await hello(ws)
    ws.drain()
    await run(session.setSims({ sims: [support] }))
    expect(ws.drain()).toEqual([{ type: "config", sendRatePerMinute: 20, heartbeatSeconds: 60, sims: [support] }])
  })

  it("PUT /sims rejects malformed settings", async () => {
    expect((await run(session.setSims({ sims: [{ slot: 9, sendingEnabled: true }] }))).status).toBe(400)
  })
})

// ── Inbound filters ───────────────────────────────────────────────

describe("inbound filters (config.inboundFilters)", () => {
  const filters: InboundFilters = {
    simSlots: [0],
    blockOneTimeCodes: true,
    rules: [{ id: "r1", action: "block", match: "sender", value: "MyBank" }],
    updatedAt: 1_790_000_000_000
  }
  const base = { type: "config", sendRatePerMinute: 20, heartbeatSeconds: 60 }
  // After a hello the config also carries the (here empty) SIM settings.
  const synced = { ...base, sims: [] }

  it("sends nothing about filters until they are set", async () => {
    const ws = host.connect()
    await run(session.onConnect(ws))
    await hello(ws)
    expect(ws.frames("config")).toEqual([base, synced])
  })

  it("sends the filters from D1 right after hello, before any send", async () => {
    storedFilters = filters
    await dispatch(1)
    const ws = host.connect()
    await run(session.onConnect(ws))
    ws.drain()
    await hello(ws)
    const frames = ws.drain()
    expect(frames[0]).toEqual({ ...synced, inboundFilters: filters })
    expect(frames[1]).toMatchObject({ type: "send", id: "msg_1" })
  })

  it("keeps the cached filters when D1 is unreachable", async () => {
    storedFilters = filters
    const ws = host.connect()
    await run(session.onConnect(ws))
    await hello(ws)
    filtersDown = true
    ws.drain()
    await hello(ws)
    expect(ws.frames("config")).toEqual([{ ...synced, inboundFilters: filters }])
  })

  it("PUT /inbound-filters stores them and pushes a config to an online phone", async () => {
    expect((await run(session.setInboundFilters({ inboundFilters: filters }))).status).toBe(204)
    const ws = host.connect()
    await run(session.onConnect(ws))
    expect(ws.drain()).toEqual([{ ...base, inboundFilters: filters }])
    storedFilters = filters
    await hello(ws)
    ws.drain()
    const cleared: InboundFilters = { blockOneTimeCodes: false, rules: [], updatedAt: 1_790_000_100_000 }
    await run(session.setInboundFilters({ inboundFilters: cleared }))
    expect(ws.drain()).toEqual([{ ...synced, inboundFilters: cleared }])
  })

  it("PUT /inbound-filters rejects malformed filters", async () => {
    const bad = { ...filters, rules: [{ id: "r", action: "block", match: "regex", value: ".*" }] }
    expect((await run(session.setInboundFilters({ inboundFilters: bad }))).status).toBe(400)
  })
})

// ── Presence and periodic check-ins ───────────────────────────────

const presenceEvents = () => published.flatMap((e) => (e.type === "device.presence" ? [[e.online, e.presence]] : []))
const presenceNow = async () => (await run(session.state())).presence
/** Runs every alarm up to (not including) `until`. */
const runAlarmsUntil = async (until: number) => {
  while (host.alarm !== null && host.alarm < until) {
    host.time = host.alarm
    await run(session.onAlarm())
  }
}
/** A 0.2.2+ app: says it answers check-ins. */
const helloCheckins = (ws: FakeSocket) =>
  frame(ws, {
    type: "hello",
    protocolVersion: 1,
    appVersionCode: 202,
    sims: [{ slot: 0, carrier: "Safaricom", isDefault: true }],
    battery: { level: 80, charging: false },
    network: "wifi",
    checkins: true
  })
const connectAndSleep = async (sayHello: (ws: FakeSocket) => Promise<void> = helloCheckins) => {
  const ws = host.connect()
  await run(session.onConnect(ws))
  await sayHello(ws)
  host.disconnect(ws)
  await run(session.onClose(ws))
  return ws
}

describe("presence: asleep vs unreachable", () => {
  beforeEach(async () => {
    await run(session.setFcmToken({ fcmToken: "fcm-token-1" }))
  })

  it("an unanswered wake makes the phone unreachable after 5 minutes; its next hello brings it back", async () => {
    await connectAndSleep(hello)
    expect(await presenceNow()).toBe("asleep")
    expect(presenceEvents()).toEqual([[true, "connected"]])

    await dispatch(1)
    const firstWake = host.time
    expect(wakes).toHaveLength(1)
    // Wake retries back off (30 s, 60 s, 120 s…) but the 5 minutes count from the first one.
    await runAlarmsUntil(firstWake + WAKE_ANSWER_MS)
    expect(wakes.length).toBeGreaterThan(1)
    expect(await presenceNow()).toBe("asleep")
    expect(host.alarm).toBe(firstWake + WAKE_ANSWER_MS)

    host.time = host.alarm!
    await run(session.onAlarm())
    expect(await presenceNow()).toBe("unreachable")
    expect(presenceEvents()).toEqual([[true, "connected"], [false, "unreachable"]])
    expect((await run(session.state())).wake.unansweredSince).toBe(iso(firstWake))

    // Reported once.
    await runAlarmsUntil(host.time + 3_600_000)
    expect(presenceEvents()).toHaveLength(2)

    const ws = host.connect()
    await run(session.onConnect(ws))
    await hello(ws)
    expect(await presenceNow()).toBe("connected")
    expect(presenceEvents()).toEqual([[true, "connected"], [false, "unreachable"], [true, "connected"]])
    expect((await run(session.state())).wake.unansweredSince).toBeNull()
  })

  it("a wake answered within 5 minutes keeps the phone asleep, never offline", async () => {
    await connectAndSleep(hello)
    await dispatch(1)
    host.advance(WAKE_ANSWER_MS - 1_000)
    const ws = host.connect()
    await run(session.onConnect(ws))
    await hello(ws)
    host.disconnect(ws)
    await run(session.onClose(ws))
    host.advance(WAKE_ANSWER_MS)
    await run(session.onAlarm())
    expect(await presenceNow()).toBe("asleep")
    expect(presenceEvents()).toEqual([[true, "connected"]])
  })

  it("a phone without an FCM token is unreachable 10 minutes after it disconnects", async () => {
    await run(session.setFcmToken({ fcmToken: null }))
    const disconnected = host.time
    await connectAndSleep(hello)
    expect(await presenceNow()).toBe("asleep")
    expect(host.alarm).toBe(disconnected + NO_PUSH_UNREACHABLE_MS)
    host.time = host.alarm!
    await run(session.onAlarm())
    expect(await presenceNow()).toBe("unreachable")
    expect(presenceEvents()).toEqual([[true, "connected"], [false, "unreachable"]])
  })

  it("unpairing a phone that was online reports it offline as unpaired", async () => {
    const ws = host.connect()
    await run(session.onConnect(ws))
    await hello(ws)
    await run(session.disconnect())
    expect(presenceEvents()).toEqual([[true, "connected"], [false, "unpaired"]])
    expect(await presenceNow()).toBe("unpaired")
  })
})

describe("periodic check-ins", () => {
  beforeEach(async () => {
    await run(session.setFcmToken({ fcmToken: "fcm-token-1" }))
  })

  it("sends a normal-priority check-in after 30 minutes disconnected; an answer resets the clock", async () => {
    await connectAndSleep()
    const disconnected = host.time
    expect(host.alarm).toBe(disconnected + CHECKIN_INTERVAL_MS)
    expect((await run(session.state())).wake.nextCheckinAt).toBe(iso(disconnected + CHECKIN_INTERVAL_MS))

    host.time = host.alarm!
    await run(session.onAlarm())
    expect(checkins).toEqual(["fcm-token-1"])
    expect(wakes).toEqual([]) // a check-in is never a high-priority wake
    expect((await run(session.state())).wake).toMatchObject({ lastCheckinAt: iso(host.time), lastCheckinResult: "sent" })
    expect(host.alarm).toBe(host.time + WAKE_ANSWER_MS)

    // The app connects, says hello, flushes and closes again ~20 s later.
    host.advance(40_000)
    const ws = await connectAndSleep()
    expect(ws.closedWith).toBeNull()
    const state = await run(session.state())
    expect(state.wake).toMatchObject({ lastCheckinResult: "answered", checkinFailures: 0 })
    expect(state.presence).toBe("asleep")
    expect(presenceEvents()).toEqual([[true, "connected"]]) // nothing for the short sleep-wake cycle
    expect(host.alarm).toBe(host.time + CHECKIN_INTERVAL_MS)
  })

  it("backs off after unanswered check-ins up to 2 hours; two misses make it unreachable", async () => {
    await connectAndSleep()
    const sentAt: Array<number> = []
    for (let i = 0; i < 4; i++) {
      host.time = host.alarm!
      await run(session.onAlarm())
      sentAt.push(host.time)
      expect(checkins).toHaveLength(i + 1)
      // Answer window passes without a hello.
      expect(host.alarm).toBe(host.time + WAKE_ANSWER_MS)
      host.time = host.alarm!
      await run(session.onAlarm())
      expect((await run(session.state())).wake).toMatchObject({ lastCheckinResult: "no_answer", checkinFailures: i + 1 })
      expect(await presenceNow()).toBe(i + 1 >= 2 ? "unreachable" : "asleep")
    }
    const gaps = sentAt.slice(1).map((t, i) => t - sentAt[i]!)
    expect(gaps).toEqual([2 * CHECKIN_INTERVAL_MS, CHECKIN_MAX_INTERVAL_MS, CHECKIN_MAX_INTERVAL_MS])
    expect(presenceEvents()).toEqual([[true, "connected"], [false, "unreachable"]])

    // A late answer (e.g. after Doze) resets everything.
    await connectAndSleep()
    expect(await presenceNow()).toBe("asleep")
    expect((await run(session.state())).wake.checkinFailures).toBe(0)
    expect(presenceEvents().at(-1)).toEqual([true, "connected"])
  })

  it("counts a check-in FCM refused as a miss", async () => {
    fcmFailure = "unregistered"
    await connectAndSleep()
    host.time = host.alarm!
    await run(session.onAlarm())
    expect((await run(session.state())).wake).toMatchObject({ lastCheckinResult: "failed:unregistered", checkinFailures: 1 })
    expect(host.alarm).toBe(host.time + 2 * CHECKIN_INTERVAL_MS)
  })

  it("never checks in while connected, while a real wake is pending, or to an app that doesn't answer check-ins", async () => {
    // Connected for hours: no check-in.
    const ws = host.connect()
    await run(session.onConnect(ws))
    await helloCheckins(ws)
    host.advance(5 * CHECKIN_INTERVAL_MS)
    await run(session.onAlarm())
    expect(checkins).toEqual([])

    // Work pending while asleep: high-priority wakes only.
    host.disconnect(ws)
    await run(session.onClose(ws))
    await dispatch(1, 10 * 3_600_000)
    await runAlarmsUntil(host.time + 2 * CHECKIN_MAX_INTERVAL_MS)
    expect(checkins).toEqual([])
    expect(wakes.length).toBeGreaterThan(1)

    // An app up to 0.2.1 (no `checkins` in hello) ignores them: none are sent.
    const old = host.connect()
    await run(session.onConnect(old))
    await hello(old)
    await frame(old, { type: "ack", id: "msg_1" })
    host.disconnect(old)
    await run(session.onClose(old))
    host.advance(3 * CHECKIN_MAX_INTERVAL_MS)
    await run(session.onAlarm())
    expect(checkins).toEqual([])
    expect((await run(session.state())).wake.nextCheckinAt).toBeNull()
  })

  it("CHECKIN_INTERVAL_MINUTES=0 turns check-ins off", async () => {
    const machine = new DeviceMachine(await openMemorySql(), "dev_off", { checkinIntervalMs: 0 })
    machine.migrate()
    session = new Session(machine, host)
    await run(session.setFcmToken({ fcmToken: "fcm-token-1" }))
    await connectAndSleep()
    expect(host.alarm).toBeNull()
    host.advance(10 * CHECKIN_MAX_INTERVAL_MS)
    await run(session.onAlarm())
    expect(checkins).toEqual([])
  })
})

describe("app updates", () => {
  const policy = (minSupportedVersionCode: number): AppVersionPolicy => ({
    ...DEFAULT_APP_VERSION_POLICY,
    android: {
      ...DEFAULT_APP_VERSION_POLICY.android,
      latestVersionCode: 203,
      recommendedVersionCode: 203,
      minSupportedVersionCode,
      message: "Please update."
    }
  })
  let sql: Sql
  const useMinimum = (min: number) => {
    // Same storage, new policy: like a redeploy with a changed APP_VERSION_POLICY.
    const machine = new DeviceMachine(sql, "dev_test", { versionPolicy: policy(min) })
    machine.migrate()
    session = new Session(machine, host)
  }
  const helloAt = (ws: FakeSocket, appVersionCode: number) =>
    frame(ws, {
      type: "hello",
      appVersionCode,
      sims: [{ slot: 0, carrier: "Safaricom", isDefault: true }],
      battery: { level: 80, charging: true },
      network: "wifi"
    })
  /** Like DeviceSession.fetch("/connect"): the gate first, then a socket. */
  const connect = async (): Promise<FakeSocket> => {
    expect(session.connectGate(null)).toBeNull()
    const ws = host.connect()
    await run(session.onConnect(ws))
    return ws
  }
  const drop = async (ws: FakeSocket) => {
    host.disconnect(ws)
    await run(session.onClose(ws))
  }

  beforeEach(async () => {
    sql = await openMemorySql()
    useMinimum(202)
  })

  it("refuses a hello below the minimum: updateRequired frame, close 4003, nothing dispatched, queue kept", async () => {
    await run(session.setFcmToken({ fcmToken: "tok" }))
    await dispatch(1)
    const ws = await connect()
    ws.drain()
    await helloAt(ws, 201)
    expect(ws.sent).toEqual([
      {
        type: "updateRequired",
        minVersionCode: 202,
        latestVersionCode: 203,
        updateUrl: "https://github.com/simlinedev/android/releases/latest",
        fallbackUrl: "https://github.com/simlinedev/android/releases/latest",
        message: "Please update."
      }
    ])
    expect(ws.closedWith).toEqual({ code: 4003, reason: "update required" })
    expect(recordedVersions).toEqual([201])
    expect(synced).toEqual([]) // the SIM inventory is left alone
    await drop(ws)
    wakes.length = 0 // the wake sent for msg_1 before the phone connected

    const state = await run(session.state())
    expect(state).toMatchObject({
      presence: "update_required",
      linkReady: false,
      appVersionCode: 201,
      updateStatus: "update_required",
      updateRequired: { appVersionCode: 201, minVersionCode: 202 },
      messages: { queued: 1, dispatched: 0 }
    })
    // No wakes for an app that would only be refused again.
    host.advance(10 * 60_000)
    await run(session.onAlarm())
    expect(wakes).toEqual([])
  })

  it("dispatches normally at and above the minimum", async () => {
    await dispatch(1)
    for (const version of [202, 203, 300]) {
      const ws = await connect()
      await helloAt(ws, version)
      expect(ws.closedWith).toBeNull()
      expect(ws.frames("updateRequired")).toEqual([])
      await drop(ws)
    }
    expect((await run(session.state())).messages.dispatched).toBe(1)
  })

  it("reports device.presence offline (update_required) for a phone that was online, online again once it updates", async () => {
    const presence = () => published.flatMap((e) => (e.type === "device.presence" ? [[e.online, e.presence]] : []))
    // Online on a supported version first (before the minimum was raised).
    useMinimum(0)
    let ws = await connect()
    await helloAt(ws, 201)
    await drop(ws)
    await dispatch(1)

    useMinimum(202)
    ws = await connect()
    await helloAt(ws, 201)
    await drop(ws)
    expect(presence()).toEqual([
      [true, "connected"],
      [false, "update_required"]
    ])

    // The updated app gets past the throttle at once (header) and the queued text goes out.
    host.advance(5_000)
    expect(session.connectGate("203")).toBeNull()
    ws = host.connect()
    await run(session.onConnect(ws))
    await helloAt(ws, 203)
    expect(sentIds(ws)).toEqual(["msg_1"])
    expect(presence().at(-1)).toEqual([true, "connected"])
    expect(await run(session.state())).toMatchObject({
      presence: "connected",
      updateStatus: "current",
      updateRequired: null,
      appVersionCode: 203
    })
  })

  it("turns reconnects away cheaply (426) for a minute after a refusal", async () => {
    let ws = await connect()
    await helloAt(ws, 201)
    await drop(ws)

    // An old app reconnecting right away (its backoff reset on the config frame): no socket.
    host.advance(1_000)
    expect(session.connectGate(null)).toEqual({
      status: 426,
      body: { error: "update_required", minVersionCode: 202, retryAfterSeconds: 59 },
      headers: { "Retry-After": "59" }
    })
    // The header of an app that is still too old doesn't help.
    expect(session.connectGate("201")?.status).toBe(426)
    expect(session.connectGate("garbage")?.status).toBe(426)

    // After a minute: one full refusal again.
    host.advance(60_000)
    ws = await connect()
    await helloAt(ws, 201)
    expect(ws.closedWith?.code).toBe(4003)
  })

  it("lowering the minimum lifts the refusal without a hello", async () => {
    const ws = await connect()
    await helloAt(ws, 201)
    await drop(ws)
    useMinimum(0)
    expect(session.connectGate(null)).toBeNull()
    const state = await run(session.state())
    expect(state.presence).not.toBe("update_required")
    expect(state.updateRequired).toBeNull()
  })

  it("config carries the soft update prompt below the recommended version only", async () => {
    useMinimum(0)
    let ws = await connect()
    await helloAt(ws, 202)
    expect(ws.frames("config").at(-1)).toMatchObject({
      latestVersionCode: 203,
      updateUrl: "https://github.com/simlinedev/android/releases/latest"
    })
    expect((await run(session.state())).updateStatus).toBe("update_available")
    await drop(ws)
    ws = await connect()
    // The config sent on connect still describes the last known version (202).
    expect(ws.frames("config").at(-1)).toMatchObject({ latestVersionCode: 203 })
    ws.drain()
    await helloAt(ws, 203)
    // Up to date: the config after hello has no prompt.
    expect(ws.frames("config").map((c) => "latestVersionCode" in c)).toEqual([false])
    expect((await run(session.state())).updateStatus).toBe("current")
  })
})
