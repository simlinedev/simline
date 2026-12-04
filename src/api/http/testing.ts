/**
 * Helpers for the REST API integration tests: the auth harness plus API keys, a fake phone on
 * a real WebSocket, events pushed straight onto the DEVICE_EVENTS queue, and polling.
 */
import type { DeviceEvent } from "../device/events.js"
import { TEST_DEVICE_EVENTS_PATH } from "../testing/deviceEvents.js"
import { type Harness, startHarness } from "../auth/testing/harness.js"

type HarnessResponse = Awaited<ReturnType<Harness["fetch"]>>

/** Pushes device events like a DeviceSession: onto the queue, or straight to the Worker. */
export interface DeviceEvents {
  send(body: DeviceEvent): Promise<unknown>
  sendBatch(messages: Iterable<{ readonly body: DeviceEvent }>): Promise<unknown>
}

export interface ApiHarness extends Harness {
  readonly baseUrl: string
  readonly events: DeviceEvents
  /** A fresh user (own workspace) signed in; returns its cookie. */
  readonly newUser: () => Promise<string>
  readonly createKey: (cookie: string, scopes?: ReadonlyArray<string>) => Promise<string>
  readonly api: (key: string, path: string, init?: { method?: string; body?: unknown; headers?: Record<string, string> }) => Promise<HarnessResponse>
  readonly sendMessage: (key: string, body: Record<string, unknown>, headers?: Record<string, string>) => Promise<ApiMessage>
  readonly getMessage: (key: string, id: string) => Promise<ApiMessage & { events: Array<TimelineEntry> }>
  readonly until: <T>(probe: () => Promise<T | undefined>, timeoutMs?: number) => Promise<T>
}

export interface ApiMessage {
  readonly id: string
  readonly direction: string
  readonly status: string
  readonly finalStatus: boolean
  readonly channel: string
  readonly contact: string
  readonly body: string
  readonly deviceId: string | null
  readonly simSlot: number | null
  readonly parts: number | null
  readonly attempt: number
  readonly errorCode: string | null
  readonly idempotencyKey: string | null
  readonly apiKeyId: string | null
  readonly userId: string | null
  readonly createdAt: string
  readonly sentAt: string | null
  readonly deliveredAt: string | null
  readonly readAt: string | null
}

export interface TimelineEntry {
  readonly state: string
  readonly attempt: number
  readonly at: string
  readonly errorCode?: string
  readonly parts?: number
}

let userCounter = 0

export const startApiHarness = async <H extends Harness = Harness>(
  extraVars: Record<string, string> = {},
  start: (environment: string, extraVars: Record<string, string>) => Promise<H> = startHarness as never
): Promise<ApiHarness & H> => {
  const h = await start("test", extraVars)
  const { url } = await h.server.listen()
  const baseUrl = String(url).replace(/\/$/, "")
  // The DEVICE_EVENTS queue when the Worker has one; otherwise the same events processed inline,
  // as a DeviceSession without a queue does (the test Worker's TEST_DEVICE_EVENTS_PATH).
  const queue = (h.env as unknown as { DEVICE_EVENTS?: Queue<DeviceEvent> }).DEVICE_EVENTS
  const postEvents = async (bodies: ReadonlyArray<unknown>) => {
    const res = await h.postJson(TEST_DEVICE_EVENTS_PATH, bodies)
    if (res.status !== 204) throw new Error(`device events: ${res.status} ${await res.text()}`)
  }
  const events: DeviceEvents =
    queue ??
    ({
      send: (body: DeviceEvent) => postEvents([body]),
      sendBatch: (messages: Iterable<{ readonly body: DeviceEvent }>) => postEvents([...messages].map((m) => m.body))
    })

  const newUser = () => h.signIn(`maya${++userCounter}-${Date.now()}@example.com`)

  const createKey = async (cookie: string, scopes?: ReadonlyArray<string>) => {
    const res = await h.postJson("/v1/keys", { name: "test key", ...(scopes ? { scopes } : {}) }, { cookie })
    if (res.status !== 201) throw new Error(`create key failed: ${res.status} ${await res.text()}`)
    return ((await res.json()) as { key: string }).key
  }

  const api: ApiHarness["api"] = (key, path, init = {}) =>
    h.fetch(path, {
      method: init.method ?? (init.body === undefined ? "GET" : "POST"),
      headers: { Authorization: `Bearer ${key}`, ...init.headers },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) })
    })

  const sendMessage: ApiHarness["sendMessage"] = async (key, body, headers = {}) => {
    const res = await api(key, "/v1/messages", { body, headers })
    if (res.status !== 202 && res.status !== 200) throw new Error(`send failed: ${res.status} ${await res.text()}`)
    return (await res.json()) as ApiMessage
  }

  const getMessage: ApiHarness["getMessage"] = async (key, id) => {
    const res = await api(key, `/v1/messages/${id}`)
    if (res.status !== 200) throw new Error(`get failed: ${res.status} ${await res.text()}`)
    return (await res.json()) as ApiMessage & { events: Array<TimelineEntry> }
  }

  const until = async <T>(probe: () => Promise<T | undefined>, timeoutMs = 10_000): Promise<T> => {
    const start = Date.now()
    for (;;) {
      const value = await probe()
      if (value !== undefined) return value
      if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition")
      await new Promise((r) => setTimeout(r, 100))
    }
  }

  return { ...h, baseUrl, events, newUser, createKey, api, sendMessage, getMessage, until }
}

/** A fake phone: a real WebSocket to `/v1/device/connect` that records server frames. */
export class FakePhone {
  readonly frames: Array<Record<string, unknown>> = []
  private constructor(readonly ws: WebSocket) {
    ws.addEventListener("message", (e) => this.frames.push(JSON.parse(String(e.data)) as Record<string, unknown>))
  }

  static async connect(baseUrl: string, deviceToken: string): Promise<FakePhone> {
    const WebSocketWithHeaders = WebSocket as unknown as new (url: string, init: { headers: Record<string, string> }) => WebSocket
    const ws = new WebSocketWithHeaders(`${baseUrl.replace(/^http/, "ws")}/v1/device/connect`, {
      headers: { Authorization: `Bearer ${deviceToken}` }
    })
    const phone = new FakePhone(ws)
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve())
      ws.addEventListener("error", () => reject(new Error("phone connect failed")))
    })
    return phone
  }

  send(frame: unknown) {
    this.ws.send(JSON.stringify(frame))
  }

  hello(
    sims: ReadonlyArray<{ slot: number; carrier: string; isDefault: boolean }> = [{ slot: 0, carrier: "Carrier A", isDefault: true }],
    extra: {
      platform?: "android" | "macos"
      capabilities?: { deliveryReports: boolean; channels: ReadonlyArray<"sms" | "imessage"> }
      appVersionCode?: number
    } = {}
  ) {
    this.send({ type: "hello", protocolVersion: 1, appVersionCode: 1, sims, battery: { level: 80, charging: true }, network: "wifi", ...extra })
  }

  /** Simline for Mac's hello: no SIMs (the iPhone's isn't visible), no delivery reports. */
  helloMac(channels: ReadonlyArray<"sms" | "imessage"> = ["sms", "imessage"]) {
    this.hello([], { platform: "macos", capabilities: { deliveryReports: false, channels } })
  }

  async waitFor(predicate: (frame: Record<string, unknown>) => boolean, timeoutMs = 10_000) {
    const start = Date.now()
    for (;;) {
      const frame = this.frames.find(predicate)
      if (frame) return frame
      if (Date.now() - start > timeoutMs) throw new Error(`phone never got the frame; got ${JSON.stringify(this.frames)}`)
      await new Promise((r) => setTimeout(r, 50))
    }
  }

  close() {
    this.ws.close(1000, "bye")
  }
}
