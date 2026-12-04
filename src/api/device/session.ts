import { CLOSE_UPDATE_REQUIRED, DeviceFrame, encodeServerFrame, type HelloFrame, InboundFilters, type ServerFrame, SimConfig } from "../../protocol/index.js"
import { Context, Data, Effect, Option, Schema } from "effect"
import type { DeviceEvent } from "./events.js"
import { Fcm } from "./fcm.js"
import { type DeviceMachine, EnqueueRequest, UPDATE_REQUIRED_RETRY_MS, type WakeResult } from "./machine.js"

/**
 * Effectful shell around {@link DeviceMachine}: decodes frames, writes frames to the socket,
 * flushes the event outbox to the Queue, wakes the phone over FCM and keeps the DO alarm in
 * sync. Everything runtime-specific sits behind {@link SessionHost}, so tests drive it with
 * fakes and node:sqlite; `DeviceSession` (the Durable Object) is a thin adapter.
 */

/** What `DeviceSession` needs from a hibernatable WebSocket. */
export interface SessionSocket {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  serializeAttachment(value: unknown): void
  deserializeAttachment(): unknown
}

export interface SessionHost {
  readonly now: () => number
  readonly sockets: () => ReadonlyArray<SessionSocket>
  /** Set (or with `null`, delete) the single DO alarm. */
  readonly setAlarm: (at: number | null) => Promise<void>
}

export class EventSinkError extends Data.TaggedError("EventSinkError")<{ readonly detail: string }> {}

/** Where device events go: the `DEVICE_EVENTS` Queue in production. */
export class EventSink extends Context.Service<
  EventSink,
  { readonly send: (events: ReadonlyArray<DeviceEvent>) => Effect.Effect<void, EventSinkError> }
>()("simline/device/EventSink") {}

export class SimDirectoryError extends Data.TaggedError("SimDirectoryError")<{ readonly detail: string }> {}

/**
 * The SIM inventory in D1 (`device_sims`). On every `hello` the session upserts the
 * phone's SIMs (and its `capabilities`, and app version) and gets back the dashboard settings to send
 * as `config.sims`.
 */
export class SimDirectory extends Context.Service<
  SimDirectory,
  {
    readonly sync: (
      deviceId: string,
      sims: (typeof HelloFrame.Type)["sims"],
      capabilities?: (typeof HelloFrame.Type)["capabilities"],
      appVersionCode?: number
    ) => Effect.Effect<ReadonlyArray<SimConfig>, SimDirectoryError>
    /** Stores the version of a refused `hello`, so the device list shows it. */
    readonly recordAppVersion: (deviceId: string, appVersionCode: number) => Effect.Effect<void, SimDirectoryError>
    /**
     * The phone's inbound filters from D1, re-read on every `hello` so a push that
     * missed the DO is caught up. None = never set. Optional: no filters without it.
     */
    readonly inboundFilters?: (deviceId: string) => Effect.Effect<Option.Option<InboundFilters>, SimDirectoryError>
  }
>()("simline/device/SimDirectory") {}

export class InvalidFrame extends Data.TaggedError("InvalidFrame")<{ readonly reason: string }> {}

const OPEN = 1
const OUTBOX_BATCH = 50

const decodeFrame = Schema.decodeUnknownEffect(Schema.fromJsonString(DeviceFrame))
const decodeEnqueue = Schema.decodeUnknownEffect(EnqueueRequest)
const FcmTokenRequest = Schema.Struct({ fcmToken: Schema.NullOr(Schema.String) })
const decodeFcmToken = Schema.decodeUnknownEffect(FcmTokenRequest)
const SimsRequest = Schema.Struct({ sims: Schema.Array(SimConfig) })
const decodeSims = Schema.decodeUnknownEffect(SimsRequest)
const InboundFiltersRequest = Schema.Struct({ inboundFilters: InboundFilters })
const decodeInboundFilters = Schema.decodeUnknownEffect(InboundFiltersRequest)

interface Attachment {
  readonly helloAt?: number
  /** Its `hello` was refused (app below the minimum version); it is being closed with 4003. */
  readonly refused?: true
}

export interface HttpResult {
  readonly status: number
  readonly body: unknown
  readonly headers?: Readonly<Record<string, string>>
}

export class Session {
  constructor(
    readonly machine: DeviceMachine,
    private readonly host: SessionHost
  ) {}

  /** The socket that has completed `hello` — the only one we dispatch to. */
  readySocket(): SessionSocket | undefined {
    return this.host
      .sockets()
      .filter((ws) => ws.readyState === OPEN && attachment(ws).helloAt !== undefined)
      .at(-1)
  }

  connected(): boolean {
    return this.host.sockets().some((ws) => ws.readyState === OPEN)
  }

  // ── Socket lifecycle ──────────────────────────────────────────────────────

  /**
   * Before accepting a WebSocket upgrade: a device refused as too old less than a
   * minute ago gets `426` with `Retry-After` instead of a socket, unless the upgrade request's
   * `Simline-App-Version` header shows it has been updated. Null = accept.
   */
  connectGate(appVersionHeader: string | null): HttpResult | null {
    const now = this.host.now()
    const header = appVersionHeader?.trim() ?? ""
    const code = /^\d{1,9}$/.test(header) ? Number(header) : null
    if (!this.machine.connectThrottled(now, code)) return null
    const refused = this.machine.updateRequired()
    const retryAfter = Math.max(1, Math.ceil(((refused?.at ?? now) + UPDATE_REQUIRED_RETRY_MS - now) / 1000))
    return {
      status: 426,
      body: { error: "update_required", minVersionCode: refused?.minVersionCode ?? null, retryAfterSeconds: retryAfter },
      headers: { "Retry-After": String(retryAfter) }
    }
  }

  onConnect(ws: SessionSocket) {
    return Effect.sync(() => {
      ws.serializeAttachment({} satisfies Attachment)
      this.machine.onConnect(this.host.now())
      this.write(ws, [this.machine.configFrame()])
    })
  }

  onMessage(ws: SessionSocket, raw: string) {
    return decodeFrame(raw).pipe(
      Effect.mapError((e) => new InvalidFrame({ reason: String(e) })),
      Effect.flatMap((frame) => this.handle(ws, frame)),
      Effect.catchTag("InvalidFrame", (e) => Effect.logWarning("invalid device frame", e.reason)),
      // A socket that is talking but never said hello (its hello was rejected, or it predates a
      // deploy that changed hello handling) would never get a `send`. Close it so the app
      // reconnects and sends hello again; the frame itself was already handled above.
      Effect.andThen(() =>
        Effect.sync(() => {
          const a = attachment(ws)
          if (a.helloAt === undefined && a.refused !== true && ws.readyState === OPEN) ws.close(4000, "hello required")
        })
      )
    )
  }

  onClose(ws: SessionSocket) {
    const self = this
    return Effect.gen(function* () {
      const otherOpen = self.host.sockets().some((s) => s !== ws && s.readyState === OPEN)
      if (!otherOpen) self.machine.onDisconnect(self.host.now())
      yield* self.settle()
    })
  }

  // ── Internal HTTP API (called by the Worker) ─────────────────────────────

  /** `POST /dispatch`: store a message (idempotent) and send it if the phone is online. */
  dispatch(body: unknown) {
    const self = this
    return Effect.gen(function* () {
      const req = yield* decodeEnqueue(body)
      const now = self.host.now()
      const result = self.machine.enqueue(req, now)
      const ws = self.readySocket()
      if (ws) self.write(ws, self.machine.pump(now))
      else yield* self.maybeWake("enqueue")
      yield* self.settle()
      const current = self.machine.message(req.id) ?? result
      return {
        status: result.outcome === "busy" ? 409 : 202,
        body: { ...current, outcome: result.outcome, deviceOnline: ws !== undefined }
      } satisfies HttpResult
    }).pipe(Effect.catchTag("SchemaError", (e) => Effect.succeed<HttpResult>({ status: 400, body: { error: String(e) } })))
  }

  /** `PUT /fcm-token`: set by pairing (and later token refresh). */
  setFcmToken(body: unknown) {
    const self = this
    return Effect.gen(function* () {
      const req = yield* decodeFcmToken(body)
      self.machine.setFcmToken(req.fcmToken)
      yield* self.maybeWake("enqueue")
      yield* self.settle()
      return { status: 204, body: null } satisfies HttpResult
    }).pipe(Effect.catchTag("SchemaError", (e) => Effect.succeed<HttpResult>({ status: 400, body: { error: String(e) } })))
  }

  /**
   * `POST /disconnect`: the device was unpaired. Fails its unfinished messages with
   * `DEVICE_UNPAIRED` (events emitted), clears the FCM token, stops wake retries and closes the
   * socket with 4001 so the app returns to the pairing screen.
   */
  disconnect() {
    const self = this
    return Effect.gen(function* () {
      self.machine.unpair(self.host.now())
      for (const ws of self.host.sockets()) {
        try {
          ws.close(4001, "unpaired")
        } catch {
          // already closed
        }
      }
      yield* self.settle()
      return { status: 204, body: null } satisfies HttpResult
    })
  }

  /** `PUT /sims`: dashboard SIM settings changed. Stored, then sent to the phone if it is online. */
  setSims(body: unknown) {
    const self = this
    return Effect.gen(function* () {
      const req = yield* decodeSims(body)
      self.machine.setSimConfig(req.sims)
      const ws = self.readySocket()
      if (ws) self.write(ws, [self.machine.configFrame()])
      return { status: 204, body: null } satisfies HttpResult
    }).pipe(Effect.catchTag("SchemaError", (e) => Effect.succeed<HttpResult>({ status: 400, body: { error: String(e) } })))
  }

  /** `PUT /inbound-filters`: the phone's filters changed. Stored, then sent if online. */
  setInboundFilters(body: unknown) {
    const self = this
    return Effect.gen(function* () {
      const req = yield* decodeInboundFilters(body)
      self.machine.setInboundFilters(req.inboundFilters)
      const ws = self.readySocket()
      if (ws) self.write(ws, [self.machine.configFrame()])
      return { status: 204, body: null } satisfies HttpResult
    }).pipe(Effect.catchTag("SchemaError", (e) => Effect.succeed<HttpResult>({ status: 400, body: { error: String(e) } })))
  }

  state() {
    return Effect.sync(() => this.machine.state(this.connected(), this.readySocket() !== undefined, this.host.now()))
  }

  // ── Alarm: TTL expiry, wake retries, check-ins, presence, outbox retries ─

  onAlarm() {
    const self = this
    return Effect.gen(function* () {
      const now = self.host.now()
      const cancels = self.machine.expire(now)
      if (self.connected() && self.machine.linkStale(now)) {
        // Open but silent: drop it and wake the phone; unacked sends are re-sent after hello.
        yield* Effect.logWarning("socket stale (send not acked); closing and waking")
        for (const s of self.host.sockets()) if (s.readyState === OPEN) s.close(4000, "no ack")
        self.machine.onStale(now)
        yield* self.maybeWake("alarm", false)
        yield* self.settle()
        return
      }
      const ws = self.readySocket()
      if (ws) self.write(ws, [...cancels, ...self.machine.pump(now)])
      else {
        yield* self.maybeWake("alarm")
        yield* self.maybeCheckin()
      }
      yield* self.settle()
    })
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  private handle(ws: SessionSocket, frame: DeviceFrame) {
    const self = this
    return Effect.gen(function* () {
      const now = self.host.now()
      self.machine.onFrame(now)
      switch (frame.type) {
        case "hello": {
          const directory = yield* SimDirectory
          // An app below the minimum supported version is told to update and closed.
          // The socket never becomes ready, so nothing is dispatched; queued messages wait.
          const refusedBy = self.machine.helloRefusedBy(frame)
          if (refusedBy !== null) {
            ws.serializeAttachment({ refused: true } satisfies Attachment)
            yield* directory.recordAppVersion(self.machine.deviceId, frame.appVersionCode).pipe(
              Effect.catchTag("SimDirectoryError", (e) => Effect.logWarning("app version not recorded", e.detail))
            )
            self.write(ws, [self.machine.refuseHello(frame, refusedBy, now)])
            yield* Effect.logInfo("app below the minimum version; refused", frame.appVersionCode, refusedBy.minSupportedVersionCode)
            try {
              ws.close(CLOSE_UPDATE_REQUIRED, "update required")
            } catch {
              // already closed
            }
            break
          }
          ws.serializeAttachment({ helloAt: now } satisfies Attachment)
          const sends = self.machine.onHello(frame, now)
          // SIM settings go first, so the phone knows which SIMs are turned off before any
          // `send`. If D1 is unreachable the last known settings are re-sent.
          yield* directory.sync(self.machine.deviceId, frame.sims, frame.capabilities, frame.appVersionCode).pipe(
            Effect.tap((sims) => Effect.sync(() => self.machine.setSimConfig(sims))),
            Effect.catchTag("SimDirectoryError", (e) => Effect.logWarning("SIM sync failed; using cached settings", e.detail))
          )
          if (directory.inboundFilters) {
            yield* directory.inboundFilters(self.machine.deviceId).pipe(
              Effect.tap((filters) => Effect.sync(() => self.machine.setInboundFilters(Option.getOrNull(filters)))),
              Effect.catchTag("SimDirectoryError", (e) => Effect.logWarning("filters read failed; using cached ones", e.detail))
            )
          }
          // The config also carries the inbound filters and the update prompt for this version, if any.
          const config = self.machine.configFrame()
          const sendConfig =
            self.machine.simConfig() !== null ||
            self.machine.inboundFilters() !== null ||
            (config.type === "config" && config.latestVersionCode !== undefined)
          self.write(ws, sendConfig ? [config, ...sends] : sends)
          break
        }
        case "ack":
          self.write(ws, self.machine.onAck(frame, now))
          self.pumpIfReady(now)
          break
        case "status":
          self.write(ws, self.machine.onStatus(frame, now))
          self.pumpIfReady(now)
          break
        case "inbound": {
          // Persisted (with its event in the outbox) before the ack, so a crash or a Queue
          // outage can never lose an inbound text: the phone re-sends until it gets the ack.
          const acks = self.machine.onInbound(frame, now)
          yield* self.flushOutbox()
          self.write(ws, acks)
          break
        }
        case "heartbeat":
          self.machine.onHeartbeat(frame, now)
          break
        case "pong":
          break
      }
      yield* self.settle()
    })
  }

  private pumpIfReady(now: number) {
    const ready = this.readySocket()
    if (ready) this.write(ready, this.machine.pump(now))
  }

  private maybeWake(trigger: "enqueue" | "alarm", connected: boolean = this.connected()) {
    const self = this
    return Effect.gen(function* () {
      const now = self.host.now()
      if (!self.machine.wakeDue(now, connected, trigger)) return
      const token = self.machine.fcmToken()
      let result: WakeResult
      if (token === null) {
        result = { _tag: "Skipped", reason: "no_token" }
      } else {
        const fcm = yield* Fcm
        result = yield* fcm.wake(token).pipe(
          Effect.map((): WakeResult => ({ _tag: "Sent" })),
          Effect.catchTag("FcmError", (e) =>
            Effect.succeed<WakeResult>(
              e.reason === "not_configured" ? { _tag: "Skipped", reason: e.reason } : { _tag: "Failed", reason: e.reason }
            )
          )
        )
      }
      self.machine.recordWake(now, result)
      if (result._tag !== "Sent") yield* Effect.logWarning("FCM wake not sent", result)
    })
  }

  /** Periodic check-in: a normal-priority push so an idle phone reports in. */
  private maybeCheckin() {
    const self = this
    return Effect.gen(function* () {
      const now = self.host.now()
      const connected = self.connected()
      // Settle the last one first, so an unanswered check-in backs the interval off.
      self.machine.updatePresence(now, connected)
      if (!self.machine.checkinDue(now, connected)) return
      const token = self.machine.fcmToken()
      if (token === null) return
      const fcm = yield* Fcm
      const result = yield* fcm.wake(token, { kind: "checkin" }).pipe(
        Effect.map((): WakeResult => ({ _tag: "Sent" })),
        Effect.catchTag("FcmError", (e) =>
          Effect.succeed<WakeResult>(
            e.reason === "not_configured" ? { _tag: "Skipped", reason: e.reason } : { _tag: "Failed", reason: e.reason }
          )
        )
      )
      self.machine.recordCheckin(now, result)
      if (result._tag !== "Sent") yield* Effect.logWarning("FCM check-in not sent", result)
    })
  }

  /** Update presence, flush events, then re-arm the alarm. Runs after every state change. */
  private settle() {
    const self = this
    return Effect.gen(function* () {
      self.machine.updatePresence(self.host.now(), self.connected())
      yield* self.flushOutbox()
      const at = self.machine.nextAlarmAt(self.host.now(), self.connected())
      yield* Effect.promise(() => self.host.setAlarm(at))
    })
  }

  private flushOutbox() {
    const self = this
    return Effect.gen(function* () {
      const sink = yield* EventSink
      for (;;) {
        const batch = self.machine.pendingEvents(OUTBOX_BATCH)
        const last = batch.at(-1)
        if (!last) return
        yield* sink.send(batch.map((b) => b.event))
        self.machine.deleteEvents(last.seq)
      }
    }).pipe(Effect.catchTag("EventSinkError", (e) => Effect.logWarning("event outbox flush failed; will retry", e.detail)))
  }

  private write(ws: SessionSocket, frames: ReadonlyArray<ServerFrame>) {
    for (const frame of frames) {
      try {
        ws.send(encodeServerFrame(frame))
      } catch {
        // Socket went away mid-write: unacked sends stay `dispatched` and are re-sent after the
        // next hello; cancels are re-derived from state.
        return
      }
    }
  }
}

const attachment = (ws: SessionSocket): Attachment => {
  const value = ws.deserializeAttachment()
  return typeof value === "object" && value !== null ? (value as Attachment) : {}
}
