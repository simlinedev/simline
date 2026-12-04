import {
  type AckFrame as AckFrameSchema,
  type AppVersionPolicy,
  type Battery as BatterySchema,
  type DevicePlatform,
  type HeartbeatFrame as HeartbeatFrameSchema,
  type HelloFrame as HelloFrameSchema,
  type InboundFilters,
  type InboundFrame as InboundFrameSchema,
  type PlatformVersionPolicy,
  PROTOCOL_VERSION,
  SendFrame,
  type SendChannel,
  type ServerFrame,
  type Sim as SimSchema,
  type SimConfig,
  type StatusFrame as StatusFrameSchema,
  updateRequiredFrame,
  updateStatusOf,
  type UpdateStatus
} from "../../protocol/index.js"
import { Schema } from "effect"
import { NEUTRAL_APP_VERSION_POLICY } from "../appVersions/policy.js"
import type { DeviceEvent, MessageLifecycleState } from "./events.js"
import { derivePresence, type Presence, type PresenceInput, unreachableAt, WAKE_ANSWER_MS } from "./presence.js"
import { MIGRATIONS, type Sql, UPGRADES } from "./sql.js"

/**
 * The per-device message state machine. Synchronous and storage-backed (DO SQLite), with no
 * I/O of its own: every method returns the frames to write to the socket, and events go to the
 * `outbox` table. `DeviceSession` executes the effects; unit tests run it against node:sqlite.
 *
 *   queued ─► dispatched ─► accepted ─► sent ─► delivered
 *      │           │            │         └──► failed
 *      └───────────┴────────────┴─────────────► failed (EXPIRED before accepted)
 *
 * Rules:
 * - Idempotent by message id + attempt. Duplicate / stale frames are ignored.
 * - Device states only move forward. A late `sent` after `delivered` is ignored; a `sent`
 *   or `delivered` without a prior `ack` implies `accepted` (the ack was lost).
 * - One exception: if the server expired a message (`EXPIRED`) and the device then reports it
 *   sent/delivered for the same attempt, the device wins — the SMS really left the phone.
 * - Retries are new attempts on the same id (enqueue with a higher `attempt` after `failed`).
 */

/** Max `send` frames written but not yet acked by the phone. */
export const IN_FLIGHT_WINDOW = 10
/** After the socket drops with work pending, wait this long for a reconnect before waking. */
export const RECONNECT_GRACE_MS = 15_000
/** A new message while offline wakes the phone at most this often. */
export const MIN_WAKE_INTERVAL_MS = 10_000
export const WAKE_BACKOFF_BASE_MS = 30_000
export const WAKE_BACKOFF_MAX_MS = 15 * 60_000
/**
 * A `send` the phone hasn't acked within this long, with nothing at all heard from the phone
 * since it was written, means the socket is dead but still looks open (the OS froze or killed
 * the app right after it connected). The session then drops it and wakes the phone over FCM.
 */
export const ACK_TIMEOUT_MS = 15_000
/** Retry flushing the event outbox to the Queue after this long. */
export const OUTBOX_RETRY_MS = 10_000
export const EXPIRED = "EXPIRED"
export const DEVICE_UNPAIRED = "DEVICE_UNPAIRED"
export const SEND_RATE_PER_MINUTE = 20
export const HEARTBEAT_SECONDS = 60
/**
 * Check-in: a phone disconnected this long gets a normal-priority FCM
 * `{ type: "checkin" }` so it reconnects briefly and reports battery / signal / last seen.
 * Configurable with `CHECKIN_INTERVAL_MINUTES` (0 turns check-ins off).
 */
export const CHECKIN_INTERVAL_MS = 30 * 60_000
/** Unanswered check-ins double the interval, up to this. */
export const CHECKIN_MAX_INTERVAL_MS = 2 * 60 * 60_000

/**
 * After refusing an outdated app, a reconnect within this long is turned away before
 * the WebSocket upgrade (HTTP 426), so an old app whose backoff resets on every server frame
 * can't hammer the session: at most one full refusal (`updateRequired` + 4003) a minute.
 */
export const UPDATE_REQUIRED_RETRY_MS = 60_000

export interface MachineOptions {
  /** 0 or less: never send check-ins. Default {@link CHECKIN_INTERVAL_MS}. */
  readonly checkinIntervalMs?: number
  /** App update policy (`APP_VERSION_POLICY`). Default: {@link NEUTRAL_APP_VERSION_POLICY} (no prompts, no minimum). */
  readonly versionPolicy?: AppVersionPolicy
}

/** Meta `updateRequired`: the last `hello` was refused as below the minimum version. */
export interface UpdateRequiredState {
  readonly appVersionCode: number
  readonly platform: DevicePlatform
  /** When it was refused (the reconnect throttle counts from here). */
  readonly at: number
}

/** `CHECKIN_INTERVAL_MINUTES` (env var) in ms; unset, blank or invalid = the default (undefined). */
export const checkinIntervalMs = (value: string | undefined): number | undefined => {
  if (value === undefined || value.trim() === "") return undefined
  const minutes = Number(value)
  return Number.isFinite(minutes) && minutes >= 0 ? minutes * 60_000 : undefined
}

/** Body of the internal `POST /dispatch`. A `SendFrame` (with `type`/`attempt` optional). */
export const EnqueueRequest = Schema.Struct({
  type: Schema.optionalKey(Schema.Literal("send")),
  id: SendFrame.fields.id,
  to: SendFrame.fields.to,
  body: SendFrame.fields.body,
  simSlot: SendFrame.fields.simSlot,
  attempt: Schema.optionalKey(SendFrame.fields.attempt),
  expiresAt: SendFrame.fields.expiresAt,
  channel: SendFrame.fields.channel
})
export type EnqueueRequest = typeof EnqueueRequest.Type

export type EnqueueOutcome =
  /** New message stored. */
  | "queued"
  /** Same id and attempt already known; nothing changed. */
  | "duplicate"
  /** New attempt of a failed message. */
  | "retry"
  /** Higher attempt requested while the current attempt is still in progress. */
  | "busy"
  /** `expiresAt` already passed; stored as failed/EXPIRED. */
  | "expired"

export interface MessageView {
  readonly id: string
  readonly attempt: number
  readonly state: MessageLifecycleState
  readonly errorCode: string | null
}

export interface EnqueueResult extends MessageView {
  readonly outcome: EnqueueOutcome
}

export interface WakeState {
  readonly attempts: number
  readonly lastAt: number | null
  readonly nextAt: number | null
  readonly lastResult: string | null
  /** First wake sent since the last `hello` (drives `unreachable`). Absent in older rows. */
  readonly unansweredSince?: number | null
}

/** Periodic check-in bookkeeping (meta `checkin`). */
export interface CheckinState {
  readonly lastAt: number | null
  /** `sent`, `answered`, `no_answer`, `failed:<reason>`, `skipped:<reason>`. */
  readonly lastResult: string | null
  /** Check-ins in a row that got no answer (or could not be sent). Reset by any `hello`. */
  readonly failures: number
}

export type WakeResult =
  | { readonly _tag: "Sent" }
  | { readonly _tag: "Failed"; readonly reason: string }
  | { readonly _tag: "Skipped"; readonly reason: string }

export interface DeviceState {
  readonly deviceId: string
  readonly connected: boolean
  readonly linkReady: boolean
  readonly connectedAt: string | null
  readonly disconnectedAt: string | null
  readonly lastHelloAt: string | null
  readonly lastHeartbeatAt: string | null
  readonly protocolVersion: number | null
  /** From the latest `hello`, accepted or refused. */
  readonly appVersionCode: number | null
  /** Against the version policy; null before the first `hello`. */
  readonly updateStatus: UpdateStatus | null
  /** Set while the app is refused as too old: its version and the minimum. */
  readonly updateRequired: {
    readonly appVersionCode: number
    readonly minVersionCode: number
    readonly at: string
  } | null
  readonly network: string | null
  readonly battery: Battery | null
  readonly sims: ReadonlyArray<Sim>
  /** Last `config.sims` sent (dashboard SIM settings), null before the first one. */
  readonly simConfig: ReadonlyArray<SimConfig> | null
  readonly queueDepth: number | null
  readonly signal: number | null
  readonly fcmRegistered: boolean
  /** Connected / asleep / unreachable / unpaired, see `presence.ts`. */
  readonly presence: Presence
  /** Latest sign of life: any frame, hello or heartbeat. */
  readonly lastSeenAt: string | null
  /** The last `hello` said the app answers check-ins. */
  readonly checkinsSupported: boolean
  readonly wake: {
    readonly attempts: number
    readonly lastAt: string | null
    readonly nextAt: string | null
    readonly lastResult: string | null
    readonly unansweredSince: string | null
    readonly lastCheckinAt: string | null
    readonly lastCheckinResult: string | null
    readonly checkinFailures: number
    readonly nextCheckinAt: string | null
  }
  readonly messages: Record<MessageLifecycleState, number>
  readonly outboxPending: number
}

type MessageRow = {
  id: string
  seq: number
  to_number: string
  body: string
  sim_slot: number | null
  channel: string | null
  attempt: number
  state: string
  expires_at: number
  parts: number | null
  error_code: string | null
  accepted_at: number | null
}

type AckFrame = typeof AckFrameSchema.Type
type Battery = typeof BatterySchema.Type
type HeartbeatFrame = typeof HeartbeatFrameSchema.Type
type HelloFrame = typeof HelloFrameSchema.Type
type InboundFrame = typeof InboundFrameSchema.Type
type Sim = typeof SimSchema.Type
type StatusFrame = typeof StatusFrameSchema.Type

const RANK: Record<MessageLifecycleState, number> = {
  queued: 0,
  dispatched: 1,
  accepted: 2,
  sent: 3,
  delivered: 4,
  failed: 4
}

const iso = (ms: number) => new Date(ms).toISOString()
const isoOrNull = (ms: number | null) => (ms === null ? null : iso(ms))

export class DeviceMachine {
  private readonly checkinIntervalMs: number
  private readonly versionPolicy: AppVersionPolicy

  constructor(
    private readonly sql: Sql,
    readonly deviceId: string,
    options: MachineOptions = {}
  ) {
    this.checkinIntervalMs = options.checkinIntervalMs ?? CHECKIN_INTERVAL_MS
    this.versionPolicy = options.versionPolicy ?? NEUTRAL_APP_VERSION_POLICY
  }

  migrate(): void {
    for (const statement of MIGRATIONS) this.sql.exec(statement)
    const version = this.getMeta<number>("schemaVersion") ?? 1
    for (const statements of UPGRADES.slice(version - 1)) {
      for (const statement of statements) this.sql.exec(statement)
    }
    if (version !== UPGRADES.length + 1) this.setMeta("schemaVersion", UPGRADES.length + 1)
  }

  // ── Outbound messages ─────────────────────────────────────────────────────

  enqueue(req: EnqueueRequest, now: number): EnqueueResult {
    const attempt = req.attempt ?? 1
    const expiresAt = Date.parse(req.expiresAt)
    const existing = this.row(req.id)

    if (existing) {
      if (attempt <= existing.attempt) return { ...view(existing), outcome: "duplicate" }
      if (existing.state !== "failed") return { ...view(existing), outcome: "busy" }
      this.sql.exec(
        `UPDATE messages SET seq = ?, to_number = ?, body = ?, sim_slot = ?, channel = ?, attempt = ?, state = 'queued',
           expires_at = ?, parts = NULL, error_code = NULL, updated_at = ?, dispatched_at = NULL,
           accepted_at = NULL, sent_at = NULL, delivered_at = NULL, failed_at = NULL
         WHERE id = ?`,
        this.nextSeq(), req.to, req.body, req.simSlot ?? null, channelColumn(req.channel), attempt, expiresAt, now, req.id
      )
    } else {
      this.sql.exec(
        `INSERT INTO messages (id, seq, to_number, body, sim_slot, channel, attempt, state, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`,
        req.id, this.nextSeq(), req.to, req.body, req.simSlot ?? null, channelColumn(req.channel), attempt, expiresAt, now, now
      )
    }

    if (expiresAt <= now) {
      this.fail(req.id, attempt, EXPIRED, now)
      return { ...view(this.row(req.id)!), outcome: "expired" }
    }
    return { ...view(this.row(req.id)!), outcome: existing ? "retry" : "queued" }
  }

  /**
   * Fill the in-flight window with queued messages, oldest first. Only call with a socket
   * that has said `hello`.
   */
  pump(now: number): Array<ServerFrame> {
    const inFlight = this.count("state = 'dispatched'")
    const free = IN_FLIGHT_WINDOW - inFlight
    if (free <= 0) return []
    const rows = this.sql
      .exec<MessageRow>(
        `SELECT * FROM messages WHERE state = 'queued' AND expires_at > ? ORDER BY seq LIMIT ?`,
        now, free
      )
      .toArray()
    for (const row of rows) {
      this.sql.exec(
        `UPDATE messages SET state = 'dispatched', dispatched_at = ?, updated_at = ? WHERE id = ?`,
        now, now, row.id
      )
    }
    return rows.map(sendFrame)
  }

  /** `send` frames written but never acked, in order. Re-sent after every `hello`. */
  inFlight(): Array<ServerFrame> {
    return this.sql
      .exec<MessageRow>(`SELECT * FROM messages WHERE state = 'dispatched' ORDER BY seq`)
      .toArray()
      .map(sendFrame)
  }

  onAck(frame: AckFrame, now: number): Array<ServerFrame> {
    const row = this.row(frame.id)
    if (!row) return []
    if (row.state === "queued" || row.state === "dispatched") {
      this.transition(row, "accepted", now, { at: now })
      return []
    }
    // Acked after we expired it: tell the phone to drop it (a no-op if it already sent it, in
    // which case its `status` will override the expiry).
    if (row.state === "failed" && row.error_code === EXPIRED) return [{ type: "cancel", id: row.id }]
    return []
  }

  onStatus(frame: StatusFrame, now: number): Array<ServerFrame> {
    const row = this.row(frame.id)
    if (!row || frame.attempt !== row.attempt) return []
    const current = row.state as MessageLifecycleState
    const serverExpired = current === "failed" && row.error_code === EXPIRED
    const forward = RANK[frame.state] > RANK[current]
    if (!forward && !(serverExpired && frame.state !== "failed")) return []

    const at = Date.parse(frame.at)
    if (row.accepted_at === null) {
      this.sql.exec(`UPDATE messages SET accepted_at = ? WHERE id = ?`, now, row.id)
    }
    this.transition(row, frame.state, now, {
      at: Number.isNaN(at) ? now : at,
      parts: frame.parts,
      errorCode: frame.state === "failed" ? (frame.errorCode ?? "UNKNOWN") : null
    })
    return []
  }

  /** Fail every message whose TTL passed before the phone accepted it. Returns `cancel` frames. */
  expire(now: number): Array<ServerFrame> {
    const rows = this.sql
      .exec<MessageRow>(
        `SELECT * FROM messages WHERE state IN ('queued', 'dispatched') AND expires_at <= ? ORDER BY seq`,
        now
      )
      .toArray()
    const cancels: Array<ServerFrame> = []
    for (const row of rows) {
      this.fail(row.id, row.attempt, EXPIRED, now)
      if (row.state === "dispatched") cancels.push({ type: "cancel", id: row.id })
    }
    return cancels
  }

  message(id: string): MessageView | null {
    const row = this.row(id)
    return row ? view(row) : null
  }

  /** Messages the phone still has to pick up (drives FCM wake). */
  pendingCount(): number {
    return this.count("state IN ('queued', 'dispatched')")
  }

  // ── Inbound ───────────────────────────────────────────────────────────────

  /** Persist (idempotent by localId) and record the event; only then ack. */
  onInbound(frame: InboundFrame, now: number): Array<ServerFrame> {
    const known = this.sql.exec(`SELECT local_id FROM inbound WHERE local_id = ?`, frame.localId).toArray()
    if (known.length === 0) {
      this.sql.exec(
        `INSERT INTO inbound (local_id, from_number, body, sim_slot, received_at, stored_at) VALUES (?, ?, ?, ?, ?, ?)`,
        frame.localId, frame.from, frame.body, frame.simSlot ?? null, frame.receivedAt, now
      )
      const event: DeviceEvent = {
        type: "message.inbound",
        deviceId: this.deviceId,
        localId: frame.localId,
        from: frame.from,
        body: frame.body,
        receivedAt: frame.receivedAt,
        ...(frame.simSlot === undefined ? {} : { simSlot: frame.simSlot }),
        ...(frame.channel === undefined ? {} : { channel: frame.channel })
      }
      this.emit(event, now)
    }
    return [{ type: "inboundAck", localId: frame.localId }]
  }

  // ── Presence ──────────────────────────────────────────────────────────────

  onConnect(now: number): void {
    this.setMeta("connectedAt", now)
  }

  /** Returns the frames to write: unacked sends first (in order), then a fresh window. */
  onHello(frame: HelloFrame, now: number): Array<ServerFrame> {
    this.setMeta("hello", { ...frame, at: now })
    this.sql.exec(`DELETE FROM meta WHERE key = 'updateRequired'`)
    this.reportReachable(true, "connected", now)
    const wake = this.wake()
    this.setWake({ attempts: 0, lastAt: wake.lastAt, nextAt: null, lastResult: wake.lastResult, unansweredSince: null })
    const checkin = this.checkin()
    if (checkin.failures !== 0 || checkin.lastResult === "sent") {
      this.setCheckin({ ...checkin, failures: 0, lastResult: checkin.lastResult === "sent" ? "answered" : checkin.lastResult })
    }
    this.expire(now)
    return [...this.inFlight(), ...this.pump(now)]
  }

  // ── App versions ──────────────────────────────────────────────

  /** The platform policy that refuses this `hello` (version below its minimum), or null. */
  helloRefusedBy(frame: HelloFrame): PlatformVersionPolicy | null {
    const policy = this.versionPolicy[frame.platform ?? "android"]
    return frame.appVersionCode < policy.minSupportedVersionCode ? policy : null
  }

  /**
   * Refuses an outdated app: the socket never becomes ready (nothing is dispatched, queued
   * messages wait until they expire), no wakes or check-ins are sent while the refusal stands,
   * and subscribers hear `device.presence` offline with presence `update_required`. Returns the
   * `updateRequired` frame to send before closing with 4003.
   */
  refuseHello(frame: HelloFrame, policy: PlatformVersionPolicy, now: number): ServerFrame {
    this.setMeta("updateRequired", {
      appVersionCode: frame.appVersionCode,
      platform: frame.platform ?? "android",
      at: now
    } satisfies UpdateRequiredState)
    this.reportReachable(false, "update_required", now)
    return updateRequiredFrame(policy)
  }

  /**
   * The standing refusal, with the current minimum, or null. Re-checked against the policy on
   * every call, so lowering `minSupportedVersionCode` lifts it without waiting for a `hello`.
   */
  updateRequired(): (UpdateRequiredState & { readonly minVersionCode: number }) | null {
    const state = this.getMeta<UpdateRequiredState>("updateRequired")
    if (state === null) return null
    const min = this.versionPolicy[state.platform].minSupportedVersionCode
    return state.appVersionCode < min ? { ...state, minVersionCode: min } : null
  }

  /**
   * Turn a WebSocket upgrade away before accepting it: the app was refused less than
   * {@link UPDATE_REQUIRED_RETRY_MS} ago and the upgrade request doesn't say (header
   * `Simline-App-Version`) that it has been updated since.
   */
  connectThrottled(now: number, headerVersionCode: number | null): boolean {
    const refused = this.updateRequired()
    if (refused === null) return false
    if (headerVersionCode !== null && headerVersionCode >= refused.minVersionCode) return false
    return now - refused.at < UPDATE_REQUIRED_RETRY_MS
  }

  /** The app's version from the latest `hello`, accepted or refused, with its platform. */
  private latestAppVersion(): { readonly code: number; readonly platform: DevicePlatform } | null {
    const hello = this.getMeta<HelloFrame & { at: number }>("hello")
    const refused = this.getMeta<UpdateRequiredState>("updateRequired")
    if (refused && (!hello || refused.at >= hello.at)) return { code: refused.appVersionCode, platform: refused.platform }
    return hello ? { code: hello.appVersionCode, platform: hello.platform ?? "android" } : null
  }

  onHeartbeat(frame: HeartbeatFrame, now: number): void {
    this.setMeta("heartbeat", { ...frame, at: now })
  }

  /** Any frame from the phone: proof the socket is alive. */
  onFrame(now: number): void {
    this.setMeta("lastFrameAt", now)
  }

  /** Oldest `dispatched_at` among sends the phone hasn't acked, or null. */
  private oldestUnackedAt(): number | null {
    return (
      this.sql
        .exec<{ at: number | null }>(`SELECT MIN(dispatched_at) AS at FROM messages WHERE state = 'dispatched'`)
        .toArray()[0]?.at ?? null
    )
  }

  /** True when a send has waited ACK_TIMEOUT_MS for its ack and the phone has been silent since. */
  linkStale(now: number): boolean {
    const oldest = this.oldestUnackedAt()
    if (oldest === null || now - oldest < ACK_TIMEOUT_MS) return false
    const lastFrame = this.getMeta<number>("lastFrameAt")
    return lastFrame === null || lastFrame <= oldest
  }

  /** The socket was dropped as stale: offline now, and wake right away (no reconnect grace). */
  onStale(now: number): void {
    this.setMeta("disconnectedAt", now)
    this.setWake({ ...this.wake(), nextAt: now })
  }

  /**
   * The last socket closed. Not reported as offline: an asleep phone is normal.
   * `device.presence` offline follows only when the phone turns unreachable ({@link updatePresence}).
   */
  onDisconnect(now: number): void {
    this.setMeta("disconnectedAt", now)
    if (this.pendingCount() === 0) return
    const wake = this.wake()
    const graceAt = now + RECONNECT_GRACE_MS
    if (wake.nextAt === null || wake.nextAt > graceAt) this.setWake({ ...wake, nextAt: graceAt })
  }

  setFcmToken(token: string | null): void {
    if (token === null) this.sql.exec(`DELETE FROM meta WHERE key = 'fcmToken'`)
    else this.setMeta("fcmToken", token)
  }

  fcmToken(): string | null {
    return this.getMeta<string>("fcmToken")
  }

  // ── SIM settings (dashboard → phone) ──────────────────────────────────────

  /** Cached so the phone still gets its SIM settings after a hello when D1 is unreachable. */
  setSimConfig(sims: ReadonlyArray<SimConfig>): void {
    this.setMeta("simConfig", sims)
  }

  simConfig(): ReadonlyArray<SimConfig> | null {
    return this.getMeta<ReadonlyArray<SimConfig>>("simConfig")
  }

  // ── Inbound filters (dashboard / app → phone) ──────────────────

  /** Cached like the SIM settings; `null` forgets them (the phone keeps its own copy). */
  setInboundFilters(filters: InboundFilters | null): void {
    if (filters === null) this.sql.exec(`DELETE FROM meta WHERE key = 'inboundFilters'`)
    else this.setMeta("inboundFilters", filters)
  }

  inboundFilters(): InboundFilters | null {
    return this.getMeta<InboundFilters>("inboundFilters")
  }

  /**
   * The `config` frame, with `sims` and `inboundFilters` once the server knows them, and the
   * soft update prompt (`latestVersionCode`, `updateUrl`) while the app's last known version is
   * below the recommended one.
   */
  configFrame(): ServerFrame {
    const sims = this.simConfig()
    const inboundFilters = this.inboundFilters()
    const app = this.latestAppVersion()
    const policy = app === null ? null : this.versionPolicy[app.platform]
    const prompt =
      app !== null && policy !== null && app.code < policy.recommendedVersionCode && policy.latestVersionCode > app.code
        ? { latestVersionCode: policy.latestVersionCode, updateUrl: policy.updateUrl }
        : {}
    return {
      type: "config",
      sendRatePerMinute: SEND_RATE_PER_MINUTE,
      heartbeatSeconds: HEARTBEAT_SECONDS,
      ...(sims === null ? {} : { sims }),
      ...(inboundFilters === null ? {} : { inboundFilters }),
      ...prompt
    }
  }

  /**
   * The device was unpaired: fail every message that has not reached a final state on the
   * phone (queued, dispatched, or accepted — no status can ever arrive for those), clear the
   * FCM token and stop wake retries. Message history is kept.
   */
  unpair(now: number): void {
    const rows = this.sql
      .exec<MessageRow>(`SELECT * FROM messages WHERE state IN ('queued', 'dispatched', 'accepted') ORDER BY seq`)
      .toArray()
    for (const row of rows) this.fail(row.id, row.attempt, DEVICE_UNPAIRED, now)
    this.setFcmToken(null)
    this.setWake({ attempts: 0, lastAt: this.wake().lastAt, nextAt: null, lastResult: "unpaired", unansweredSince: null })
    this.setMeta("unpaired", true)
    this.reportReachable(false, "unpaired", now)
  }

  // ── FCM wake bookkeeping ──────────────────────────────────────────────────

  wake(): WakeState {
    return this.getMeta<WakeState>("wake") ?? { attempts: 0, lastAt: null, nextAt: null, lastResult: null }
  }

  /** Should the phone be woken now? `connected`: the phone has a socket open. */
  wakeDue(now: number, connected: boolean, trigger: "enqueue" | "alarm"): boolean {
    // An app refused as too old would only be refused again: no wakes until it updates.
    if (connected || this.pendingCount() === 0 || this.updateRequired() !== null) return false
    const wake = this.wake()
    if (trigger === "enqueue") return wake.lastAt === null || now - wake.lastAt >= MIN_WAKE_INTERVAL_MS
    return wake.nextAt === null || now >= wake.nextAt
  }

  /**
   * Record a wake attempt and schedule the next one with exponential backoff. A failure is never
   * treated as "token permanently invalid": FCM's UNREGISTERED is often transient
   * (app update, restore), so we keep the token and keep retrying at the capped interval.
   */
  recordWake(now: number, result: WakeResult): void {
    const wake = this.wake()
    const attempts = wake.attempts + 1
    const backoff = Math.min(WAKE_BACKOFF_BASE_MS * 2 ** (attempts - 1), WAKE_BACKOFF_MAX_MS)
    const lastResult = result._tag === "Sent" ? "sent" : `${result._tag.toLowerCase()}:${result.reason}`
    // Every attempt counts towards "unanswered", except "no token": that case has its own rule.
    const counts = !(result._tag === "Skipped" && result.reason === "no_token")
    const unansweredSince = wake.unansweredSince ?? (counts ? now : null)
    this.setWake({ attempts, lastAt: now, nextAt: now + backoff, lastResult, unansweredSince })
  }

  // ── Check-ins ─────────────────────────────────────────────────

  checkin(): CheckinState {
    return this.getMeta<CheckinState>("checkin") ?? { lastAt: null, lastResult: null, failures: 0 }
  }

  /** The app said in its last `hello` that it answers check-ins. */
  checkinsSupported(): boolean {
    return this.getMeta<HelloFrame>("hello")?.checkins === true
  }

  /** A check-in was sent and the phone hasn't said `hello` since. */
  private checkinOutstanding(): boolean {
    const checkin = this.checkin()
    return checkin.lastResult === "sent" && checkin.lastAt !== null
  }

  /**
   * When the next check-in is due, or null if none should be sent: never while connected,
   * never while a real wake is pending (work queued), never while one is outstanding, never
   * without a token or to an app that doesn't answer them. The interval doubles per
   * unanswered check-in, up to {@link CHECKIN_MAX_INTERVAL_MS}, counted from the later of the
   * disconnect and the last check-in.
   */
  checkinDueAt(connected: boolean): number | null {
    if (this.checkinIntervalMs <= 0 || connected || this.getMeta<boolean>("unpaired") === true) return null
    if (this.fcmToken() === null || !this.checkinsSupported() || this.pendingCount() > 0) return null
    if (this.updateRequired() !== null) return null
    if (this.checkinOutstanding()) return null
    const disconnectedAt = this.getMeta<number>("disconnectedAt")
    if (disconnectedAt === null) return null
    const checkin = this.checkin()
    const cap = Math.max(CHECKIN_MAX_INTERVAL_MS, this.checkinIntervalMs)
    const interval = Math.min(this.checkinIntervalMs * 2 ** checkin.failures, cap)
    return Math.max(disconnectedAt, checkin.lastAt ?? 0) + interval
  }

  checkinDue(now: number, connected: boolean): boolean {
    const at = this.checkinDueAt(connected)
    return at !== null && now >= at
  }

  /** A send that FCM refused counts as unanswered; a skipped one (FCM not configured) doesn't. */
  recordCheckin(now: number, result: WakeResult): void {
    const checkin = this.checkin()
    if (result._tag === "Sent") {
      this.setCheckin({ lastAt: now, lastResult: "sent", failures: checkin.failures })
      return
    }
    this.setCheckin({
      lastAt: now,
      lastResult: `${result._tag.toLowerCase()}:${result.reason}`,
      failures: checkin.failures + (result._tag === "Failed" ? 1 : 0)
    })
  }

  /** An outstanding check-in that got no `hello` within {@link WAKE_ANSWER_MS} failed. */
  private settleCheckin(now: number): void {
    const checkin = this.checkin()
    if (!this.checkinOutstanding() || checkin.lastAt === null || now - checkin.lastAt < WAKE_ANSWER_MS) return
    this.setCheckin({ lastAt: checkin.lastAt, lastResult: "no_answer", failures: checkin.failures + 1 })
  }

  // ── Presence ──────────────────────────────────────────────────

  private presenceInput(now: number, connected: boolean): PresenceInput {
    return {
      now,
      unpaired: this.getMeta<boolean>("unpaired") === true,
      updateRequired: this.updateRequired() !== null,
      connected,
      fcmRegistered: this.fcmToken() !== null,
      disconnectedAt: this.getMeta<number>("disconnectedAt"),
      wakeUnansweredSince: this.wake().unansweredSince ?? null,
      checkinFailures: this.checkin().failures
    }
  }

  presence(now: number, connected: boolean): Presence {
    return derivePresence(this.presenceInput(now, connected))
  }

  /**
   * Settles check-ins and reports a phone that just turned unreachable (`device.presence`
   * offline). Runs after every state change and on every alarm.
   */
  updatePresence(now: number, connected: boolean): Presence {
    this.settleCheckin(now)
    const presence = this.presence(now, connected)
    if (presence === "unreachable") this.reportReachable(false, presence, now)
    return presence
  }

  // ── Alarm ─────────────────────────────────────────────────────────────────

  /** Earliest time the DO alarm must fire: next TTL expiry, next wake retry, outbox retry. */
  nextAlarmAt(now: number, connected: boolean): number | null {
    const candidates: Array<number> = []
    const expiry = this.sql
      .exec<{ at: number | null }>(`SELECT MIN(expires_at) AS at FROM messages WHERE state IN ('queued', 'dispatched')`)
      .toArray()[0]?.at
    if (expiry !== null && expiry !== undefined) candidates.push(expiry)
    const wake = this.wake()
    if (!connected && this.pendingCount() > 0 && this.updateRequired() === null) candidates.push(wake.nextAt ?? now)
    const oldestUnacked = connected ? this.oldestUnackedAt() : null
    if (oldestUnacked !== null) candidates.push(oldestUnacked + ACK_TIMEOUT_MS)
    if (this.outboxCount() > 0) candidates.push(now + OUTBOX_RETRY_MS)
    // Check-ins: the next one, and the end of the answer window of the one outstanding.
    const checkinAt = this.checkinDueAt(connected)
    if (checkinAt !== null) candidates.push(checkinAt)
    const checkin = this.checkin()
    if (!connected && this.checkinOutstanding() && checkin.lastAt !== null) candidates.push(checkin.lastAt + WAKE_ANSWER_MS)
    // Report the phone unreachable on time (once: not after it was reported).
    if (this.getMeta<boolean>("online") === true) {
      const at = unreachableAt(this.presenceInput(now, connected))
      if (at !== null) candidates.push(at)
    }
    return candidates.length === 0 ? null : Math.max(Math.min(...candidates), now)
  }

  // ── Outbox ────────────────────────────────────────────────────────────────

  pendingEvents(limit = 100): Array<{ readonly seq: number; readonly event: DeviceEvent }> {
    return this.sql
      .exec<{ seq: number; event: string }>(`SELECT seq, event FROM outbox ORDER BY seq LIMIT ?`, limit)
      .toArray()
      .map((row) => ({ seq: row.seq, event: JSON.parse(row.event) as DeviceEvent }))
  }

  deleteEvents(upToSeq: number): void {
    this.sql.exec(`DELETE FROM outbox WHERE seq <= ?`, upToSeq)
  }

  outboxCount(): number {
    return this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM outbox`).toArray()[0]?.n ?? 0
  }

  // ── Snapshot for GET /state ──────────────────────────────────────────────

  state(connected: boolean, linkReady: boolean, now: number): DeviceState {
    const hello = this.getMeta<HelloFrame & { at: number }>("hello")
    const heartbeat = this.getMeta<HeartbeatFrame & { at: number }>("heartbeat")
    const wake = this.wake()
    const checkin = this.checkin()
    const seen = [this.getMeta<number>("lastFrameAt"), hello?.at ?? null, heartbeat?.at ?? null].filter((t) => t !== null)
    const messages: Record<MessageLifecycleState, number> = {
      queued: 0, dispatched: 0, accepted: 0, sent: 0, delivered: 0, failed: 0
    }
    for (const row of this.sql
      .exec<{ state: string; n: number }>(`SELECT state, COUNT(*) AS n FROM messages GROUP BY state`)
      .toArray()) {
      messages[row.state as MessageLifecycleState] = row.n
    }
    // Battery: the most recent of hello / heartbeat.
    const battery = heartbeat && (!hello || heartbeat.at >= hello.at) ? heartbeat.battery : (hello?.battery ?? null)
    const app = this.latestAppVersion()
    const refused = this.updateRequired()
    return {
      deviceId: this.deviceId,
      connected,
      linkReady,
      connectedAt: isoOrNull(this.getMeta<number>("connectedAt")),
      disconnectedAt: isoOrNull(this.getMeta<number>("disconnectedAt")),
      lastHelloAt: isoOrNull(hello?.at ?? null),
      lastHeartbeatAt: isoOrNull(heartbeat?.at ?? null),
      protocolVersion: hello ? (hello.protocolVersion ?? PROTOCOL_VERSION) : null,
      appVersionCode: app?.code ?? null,
      updateStatus: app === null ? null : updateStatusOf(this.versionPolicy[app.platform], app.code),
      updateRequired:
        refused === null ? null : { appVersionCode: refused.appVersionCode, minVersionCode: refused.minVersionCode, at: iso(refused.at) },
      network: hello?.network ?? null,
      battery,
      sims: hello?.sims ?? [],
      simConfig: this.simConfig(),
      queueDepth: heartbeat?.queueDepth ?? null,
      signal: heartbeat?.signal ?? null,
      fcmRegistered: this.fcmToken() !== null,
      presence: this.presence(now, connected),
      lastSeenAt: seen.length === 0 ? null : iso(Math.max(...seen)),
      checkinsSupported: this.checkinsSupported(),
      wake: {
        attempts: wake.attempts,
        lastAt: isoOrNull(wake.lastAt),
        nextAt: isoOrNull(wake.nextAt),
        lastResult: wake.lastResult,
        unansweredSince: isoOrNull(wake.unansweredSince ?? null),
        lastCheckinAt: isoOrNull(checkin.lastAt),
        lastCheckinResult: checkin.lastResult,
        checkinFailures: checkin.failures,
        nextCheckinAt: isoOrNull(this.checkinDueAt(connected))
      },
      messages,
      outboxPending: this.outboxCount()
    }
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  private transition(
    row: MessageRow,
    state: MessageLifecycleState,
    now: number,
    detail: { readonly at: number; readonly parts?: number; readonly errorCode?: string | null }
  ): void {
    const column = `${state}_at`
    this.sql.exec(
      `UPDATE messages SET state = ?, ${column} = ?, updated_at = ?, parts = COALESCE(?, parts), error_code = ?
       WHERE id = ? AND attempt = ?`,
      state, now, now, detail.parts ?? null, detail.errorCode ?? null, row.id, row.attempt
    )
    this.emit(
      {
        type: "message.status",
        deviceId: this.deviceId,
        id: row.id,
        attempt: row.attempt,
        state,
        at: iso(detail.at),
        ...(detail.parts === undefined ? {} : { parts: detail.parts }),
        ...(detail.errorCode ? { errorCode: detail.errorCode } : {})
      },
      now
    )
  }

  private fail(id: string, attempt: number, errorCode: string, now: number): void {
    const row = this.row(id)
    if (!row || row.attempt !== attempt) return
    this.transition(row, "failed", now, { at: now, errorCode })
  }

  /**
   * Emits `device.presence` when what subscribers were last told changes: online on the first
   * `hello` and on a `hello` after the phone was reported offline; offline only when it turns
   * unreachable (or is unpaired), never for an ordinary sleep. Meta `online` holds
   * the last report (null before the first `hello`, so a never-connected phone reports nothing).
   */
  private reportReachable(online: boolean, presence: Presence, now: number): void {
    const last = this.getMeta<boolean>("online")
    if (online ? last === true : last !== true) return
    this.setMeta("online", online)
    this.emit({ type: "device.presence", deviceId: this.deviceId, online, presence, at: iso(now) }, now)
  }

  private emit(event: DeviceEvent, now: number): void {
    this.sql.exec(`INSERT INTO outbox (event, created_at) VALUES (?, ?)`, JSON.stringify(event), now)
  }

  private row(id: string): MessageRow | undefined {
    return this.sql.exec<MessageRow>(`SELECT * FROM messages WHERE id = ?`, id).toArray()[0]
  }

  private count(where: string): number {
    return this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM messages WHERE ${where}`).toArray()[0]?.n ?? 0
  }

  private nextSeq(): number {
    return (this.sql.exec<{ s: number | null }>(`SELECT MAX(seq) AS s FROM messages`).toArray()[0]?.s ?? 0) + 1
  }

  private setWake(wake: WakeState): void {
    this.setMeta("wake", wake)
  }

  private setCheckin(checkin: CheckinState): void {
    this.setMeta("checkin", checkin)
  }

  private getMeta<T>(key: string): T | null {
    const row = this.sql.exec<{ value: string }>(`SELECT value FROM meta WHERE key = ?`, key).toArray()[0]
    return row ? (JSON.parse(row.value) as T) : null
  }

  private setMeta(key: string, value: unknown): void {
    this.sql.exec(
      `INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      key, JSON.stringify(value)
    )
  }
}

const view = (row: MessageRow): MessageView => ({
  id: row.id,
  attempt: row.attempt,
  state: row.state as MessageLifecycleState,
  errorCode: row.error_code
})

const sendFrame = (row: MessageRow): ServerFrame => ({
  type: "send",
  id: row.id,
  to: row.to_number,
  body: row.body,
  attempt: row.attempt,
  expiresAt: iso(row.expires_at),
  ...(row.sim_slot === null ? {} : { simSlot: row.sim_slot }),
  ...(row.channel === "imessage" || row.channel === "sms_or_imessage" ? { channel: row.channel } : {})
})

/** `send.channel` as stored: SMS (the default) is NULL, so `send` frames to Android phones never carry it. */
const channelColumn = (channel: SendChannel | undefined): string | null =>
  channel === undefined || channel === "sms" ? null : channel
