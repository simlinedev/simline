import { APP_VERSION_HEADER } from "../../protocol/index.js"
import { DurableObject } from "cloudflare:workers"
import { Effect, Layer } from "effect"
import { appVersionPolicy, type AppVersionPolicyVar } from "../appVersions/policy.js"
import { Db } from "../auth/Db.js"
import { FiltersRepo } from "../devices/FiltersRepo.js"
import { SimsRepo } from "../devices/SimsRepo.js"
import type { Env } from "../env.js"
import type { DeviceEvent } from "./events.js"
import { deliverDeviceEventsNow } from "./inlineEvents.js"
import { Fcm, fcmFromSecret } from "./fcm.js"
import { checkinIntervalMs, DeviceMachine } from "./machine.js"
import { EventSink, EventSinkError, type HttpResult, Session, SimDirectory, SimDirectoryError } from "./session.js"

/** Bindings `DeviceSession` reads. A subset of the Worker's `Env`. */
export interface DeviceEnv {
  /**
   * Producer for inbound + status events (consumer: REST API / webhooks). Unbound = the
   * DeviceSession writes them to D1 itself (`inlineEvents.ts`).
   */
  DEVICE_EVENTS?: Queue<DeviceEvent>
  /**
   * Secret: Google service-account JSON with FCM send rights. Unset = no wake-ups and no
   * check-ins: a phone that isn't connected gets its texts when it reconnects.
   */
  FCM_SERVICE_ACCOUNT?: string
  /** Test/emulator overrides for the Google token endpoint and the FCM API base URL. */
  FCM_TOKEN_URL?: string
  FCM_API_BASE?: string
  /** D1: the DO upserts the phone's SIM inventory (`device_sims`) on every `hello`. */
  DB?: D1Database
  /**
   * Minutes a phone may stay disconnected before it gets a check-in push. Default
   * 30; `0` turns check-ins off.
   */
  CHECKIN_INTERVAL_MINUTES?: string
  /** App update policy: hellos below the platform's minimum version are refused. */
  APP_VERSION_POLICY?: AppVersionPolicyVar
}

/**
 * One Durable Object per paired phone (named by device id). Holds the phone's WebSocket with
 * the Hibernation API and is the single writer for that phone's messages. The logic lives in
 * `machine.ts` (state machine over DO SQLite) and `session.ts` (effects); this class adapts the
 * DO runtime to them.
 *
 * Internal routes (the Worker forwards to these; never exposed directly):
 * - `GET  /connect`    WebSocket upgrade from the phone (already authenticated by the Worker);
 *                      `426` while an outdated app is throttled
 * - `POST /dispatch`   enqueue a message: `{ id, to, body, simSlot?, attempt?, expiresAt }`
 * - `PUT  /fcm-token`  `{ fcmToken: string | null }` — set at pairing / token refresh
 * - `POST /disconnect` device unpaired: fail unfinished messages (DEVICE_UNPAIRED), clear the
 *                      FCM token, stop wakes, close the socket with 4001
 * - `PUT  /sims`       `{ sims: SimConfig[] }` — dashboard SIM settings changed; sent to the
 *                      phone as `config.sims` (also sent after every `hello`)
 * - `PUT  /inbound-filters` `{ inboundFilters }` — the phone's inbound filters changed; sent as `config.inboundFilters` (also after every `hello`)
 * - `GET  /state`      presence + queue snapshot for the dashboard
 */
export class DeviceSession extends DurableObject<DeviceEnv> {
  private readonly session: Session
  private readonly fcm: Fcm["Service"]
  private readonly events: EventSink["Service"]
  private readonly sims: SimDirectory["Service"]

  constructor(ctx: DurableObjectState, env: DeviceEnv) {
    super(ctx, env)
    // Check-ins are FCM pushes: without FCM there is nothing to send, so no alarms for them.
    const interval = env.FCM_SERVICE_ACCOUNT ? checkinIntervalMs(env.CHECKIN_INTERVAL_MINUTES) : 0
    const machine = new DeviceMachine(
      ctx.storage.sql,
      ctx.id.name ?? ctx.id.toString(),
      {
        ...(interval === undefined ? {} : { checkinIntervalMs: interval }),
        versionPolicy: appVersionPolicy(env.APP_VERSION_POLICY)
      }
    )
    machine.migrate()
    this.session = new Session(machine, {
      now: () => Date.now(),
      sockets: () => ctx.getWebSockets(),
      setAlarm: async (at) => {
        if (at === null) await ctx.storage.deleteAlarm()
        else if ((await ctx.storage.getAlarm()) !== at) await ctx.storage.setAlarm(at)
      }
    })
    this.fcm = Effect.runSync(
      fcmFromSecret(env.FCM_SERVICE_ACCOUNT, {
        ...(env.FCM_TOKEN_URL ? { tokenUrl: env.FCM_TOKEN_URL } : {}),
        ...(env.FCM_API_BASE ? { apiBase: env.FCM_API_BASE } : {})
      })
    )
    this.events = env.DEVICE_EVENTS
      ? queueSink(env.DEVICE_EVENTS)
      : directSink((events) => deliverDeviceEventsNow(events, env as unknown as Env, (p) => ctx.waitUntil(p)))
    this.sims = d1SimDirectory(env.DB)
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)

    if (url.pathname === "/connect") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("Expected WebSocket", { status: 426 })
      }
      // An app refused as too old within the last minute is turned away cheaply.
      const gate = this.session.connectGate(request.headers.get(APP_VERSION_HEADER))
      if (gate) return toResponse(gate)
      // A newer connection replaces any older one from the same phone.
      for (const ws of this.ctx.getWebSockets()) ws.close(4000, "replaced")
      const { 0: client, 1: server } = new WebSocketPair()
      this.ctx.acceptWebSocket(server)
      await this.run(this.session.onConnect(server))
      return new Response(null, { status: 101, webSocket: client })
    }

    if (url.pathname === "/dispatch" && request.method === "POST") {
      return toResponse(await this.run(this.session.dispatch(await readJson(request))))
    }

    if (url.pathname === "/fcm-token" && request.method === "PUT") {
      return toResponse(await this.run(this.session.setFcmToken(await readJson(request))))
    }

    if (url.pathname === "/disconnect" && request.method === "POST") {
      return toResponse(await this.run(this.session.disconnect()))
    }

    if (url.pathname === "/sims" && request.method === "PUT") {
      return toResponse(await this.run(this.session.setSims(await readJson(request))))
    }

    if (url.pathname === "/inbound-filters" && request.method === "PUT") {
      return toResponse(await this.run(this.session.setInboundFilters(await readJson(request))))
    }

    if (url.pathname === "/state" && request.method === "GET") {
      return Response.json(await this.run(this.session.state()))
    }

    return new Response("Not found", { status: 404 })
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return ws.close(1003, "text frames only")
    await this.run(this.session.onMessage(ws, message))
  }

  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    await this.run(this.session.onClose(ws))
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, "closing")
    } catch {
      // already closed
    }
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    await this.run(this.session.onClose(ws))
  }

  override async alarm(): Promise<void> {
    await this.run(this.session.onAlarm())
  }

  private run<A>(program: Effect.Effect<A, never, Fcm | EventSink | SimDirectory>): Promise<A> {
    return Effect.runPromise(
      program.pipe(
        Effect.provideService(Fcm, this.fcm),
        Effect.provideService(EventSink, this.events),
        Effect.provideService(SimDirectory, this.sims)
      )
    )
  }
}

const queueSink = (queue: Queue<DeviceEvent>): EventSink["Service"] => ({
  send: (events) =>
    Effect.tryPromise({
      try: () => queue.sendBatch(events.map((body) => ({ body, contentType: "json" as const }))),
      catch: (e) => new EventSinkError({ detail: String(e) })
    }).pipe(Effect.asVoid)
})

/** No queue: the events are handled now; a failure keeps them in the outbox for a retry. */
const directSink = (handle: (events: ReadonlyArray<DeviceEvent>) => Promise<void>): EventSink["Service"] => ({
  send: (events) => Effect.tryPromise({ try: () => handle(events), catch: (e) => new EventSinkError({ detail: String(e) }) })
})

/** The DO writes D1 directly (it stays the only owner of the phone's socket). */
const d1SimDirectory = (db: D1Database | undefined): SimDirectory["Service"] => {
  if (!db) {
    const unbound = () => Effect.fail(new SimDirectoryError({ detail: "DB not bound" }))
    return { sync: unbound, recordAppVersion: unbound }
  }
  const layer = Layer.mergeAll(SimsRepo.layer, FiltersRepo.layer).pipe(Layer.provide(Db.layer(db)))
  return {
    sync: (deviceId, sims, capabilities, appVersionCode) =>
      SimsRepo.use((repo) => repo.syncFromHello(deviceId, sims, { capabilities, appVersionCode })).pipe(
        Effect.provide(layer),
        Effect.mapError((e) => new SimDirectoryError({ detail: String(e.cause) }))
      ),
    recordAppVersion: (deviceId, appVersionCode) =>
      SimsRepo.use((repo) => repo.recordAppVersion(deviceId, appVersionCode)).pipe(
        Effect.provide(layer),
        Effect.mapError((e) => new SimDirectoryError({ detail: String(e.cause) }))
      ),
    inboundFilters: (deviceId) =>
      FiltersRepo.use((repo) => repo.find(deviceId)).pipe(
        Effect.provide(layer),
        Effect.mapError((e) => new SimDirectoryError({ detail: String(e.cause) }))
      )
  }
}

const readJson = (request: Request): Promise<unknown> => request.json().catch(() => null)

const toResponse = (result: HttpResult) =>
  result.body === null
    ? new Response(null, { status: result.status, ...(result.headers ? { headers: result.headers } : {}) })
    : Response.json(result.body, { status: result.status, ...(result.headers ? { headers: result.headers } : {}) })
