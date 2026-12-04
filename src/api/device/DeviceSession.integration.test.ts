/**
 * End-to-end against the real runtime: `wrangler dev` (workerd, DO SQLite, alarms, WebSocket
 * hibernation) driven by a fake phone over a real WebSocket, with FCM pointed at a local mock
 * Google (token + send endpoints). The unit tests cover the state machine exhaustively; this
 * checks the wiring.
 *
 * Why not @cloudflare/vitest-pool-workers: its latest release (0.23) peers on vitest ^4 and
 * pins wrangler 4.124, while this repo is on vitest 5 / wrangler 4.169.
 *
 * Skip with SIMLINE_SKIP_WORKERD=1 (e.g. where workerd can't run).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { writeWranglerTestConfig } from "../testing/wranglerTestConfig.js"

// Node built-ins, loaded dynamically: this package type-checks against workers-types only.
interface ChildProcess {
  readonly pid?: number
  readonly stdout: { on(event: "data", cb: (chunk: unknown) => void): void }
  readonly stderr: { on(event: "data", cb: (chunk: unknown) => void): void }
  kill(signal?: string): boolean
}
interface IncomingMessage {
  readonly url?: string
  on(event: "data", cb: (chunk: unknown) => void): void
  on(event: "end", cb: () => void): void
}
interface ServerResponse {
  writeHead(status: number, headers: Record<string, string>): void
  end(body: string): void
}
interface HttpServer {
  listen(port: number, host: string, cb: () => void): void
  address(): { port: number }
  close(): void
}
interface NodeProcess {
  readonly env: Record<string, string | undefined>
  readonly execPath: string
  cwd(): string
  kill(pid: number, signal: string): void
}
const nodeImport = <T>(name: string) => import(/* @vite-ignore */ name) as Promise<T>
const nodeProcess = (globalThis as unknown as { process: NodeProcess }).process
const skip = nodeProcess.env.SIMLINE_SKIP_WORKERD === "1"

let BASE = ""
const iso = (ms: number) => new Date(ms).toISOString()

let wrangler: ChildProcess | undefined
let google: HttpServer | undefined
const googleCalls: Array<{ url: string; body: string }> = []
let logs = ""

const generateServiceAccount = async () => {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"]
  )) as CryptoKeyPair
  const der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer)
  let bin = ""
  for (const b of der) bin += String.fromCharCode(b)
  const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(bin).replace(/(.{64})/g, "$1\n")}\n-----END PRIVATE KEY-----\n`
  return { project_id: "simline-it", client_email: "it@simline-it.iam.gserviceaccount.com", private_key: pem }
}

const waitFor = async <T>(probe: () => Promise<T | undefined> | T | undefined, timeoutMs = 30_000): Promise<T> => {
  const start = Date.now()
  for (;;) {
    try {
      const value = await probe()
      if (value !== undefined) return value
    } catch {
      // not ready yet
    }
    if (Date.now() - start > timeoutMs) throw new Error(`timed out; wrangler output:\n${logs.slice(-3000)}`)
    await new Promise((r) => setTimeout(r, 200))
  }
}

/** A fake phone: a WebSocket that records every frame the server sends. */
class Phone {
  readonly frames: Array<Record<string, unknown>> = []
  private constructor(readonly ws: WebSocket) {
    ws.addEventListener("message", (e) => this.frames.push(JSON.parse(String(e.data)) as Record<string, unknown>))
  }
  static async connect(token: string, headers: Record<string, string> = {}) {
    const WebSocketWithHeaders = WebSocket as unknown as new (
      url: string,
      init: { headers: Record<string, string> }
    ) => WebSocket
    const ws = new WebSocketWithHeaders(`${BASE.replace("http", "ws")}/v1/device/connect`, {
      headers: { Authorization: `Bearer ${token}`, ...headers }
    })
    const phone = new Phone(ws)
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve())
      ws.addEventListener("error", () => reject(new Error("connect failed")))
    })
    return phone
  }
  send(frame: unknown) {
    this.ws.send(JSON.stringify(frame))
  }
  /** Version 300 by default: above the test policy's minimum (5). */
  hello(appVersionCode = 300) {
    this.send({
      type: "hello",
      protocolVersion: 1,
      appVersionCode,
      sims: [{ slot: 0, carrier: "Ethio Telecom", isDefault: true }],
      battery: { level: 54, charging: false },
      network: "lte"
    })
  }
  waitFor(predicate: (f: Record<string, unknown>) => boolean) {
    return waitFor(() => this.frames.find(predicate), 10_000)
  }
  async close() {
    const closed = new Promise((r) => this.ws.addEventListener("close", r))
    this.ws.close(1000, "bye")
    await closed
  }
}

const devSend = (id: string, ttlMs = 3_600_000) =>
  fetch(`${BASE}/v1/dev/send`, {
    method: "POST",
    body: JSON.stringify({ type: "send", id, to: "+251911234567", body: `hello ${id}`, attempt: 1, expiresAt: iso(Date.now() + ttlMs) })
  }).then((r) => r.json() as Promise<Record<string, unknown>>)

interface StateBody {
  readonly presence?: string
  readonly appVersionCode?: number | null
  readonly updateRequired?: unknown
  readonly connected: boolean
  readonly linkReady: boolean
  readonly fcmRegistered: boolean
  readonly battery: unknown
  readonly wake: { readonly attempts: number; readonly lastResult: string | null }
  readonly messages: Record<string, number>
}
const state = () => fetch(`${BASE}/v1/dev/device/state`).then((r) => r.json() as Promise<StateBody>)

describe.skipIf(skip)("DeviceSession on workerd (wrangler dev)", () => {
  let token = ""

  beforeAll(async () => {
    const http = await nodeImport<{
      createServer(handler: (req: IncomingMessage, res: ServerResponse) => void): HttpServer
    }>("node:http")
    google = http.createServer((req, res) => {
      let body = ""
      req.on("data", (c) => (body += String(c)))
      req.on("end", () => {
        googleCalls.push({ url: req.url ?? "", body })
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(
          req.url === "/token"
            ? JSON.stringify({ access_token: "ya29.mock", expires_in: 3600 })
            : JSON.stringify({ name: "projects/simline-it/messages/1" })
        )
      })
    })
    await new Promise<void>((r) => google!.listen(0, "127.0.0.1", r))
    const googleBase = `http://127.0.0.1:${google.address().port}`

    const fs = await nodeImport<{
      mkdtempSync(prefix: string): string
      writeFileSync(path: string, data: string): void
    }>("node:fs")
    const os = await nodeImport<{ tmpdir(): string }>("node:os")
    const dir = fs.mkdtempSync(`${os.tmpdir()}/simline-it-`)
    const sa = await generateServiceAccount()
    fs.writeFileSync(
      `${dir}/.env`,
      [
        "ENVIRONMENT=development",
        "SESSION_SECRET=integration-test-secret-0123456789abcdef",
        `FCM_SERVICE_ACCOUNT='${JSON.stringify(sa)}'`,
        `FCM_TOKEN_URL=${googleBase}/token`,
        `FCM_API_BASE=${googleBase}`,
        // Android below version 5 is refused.
        `APP_VERSION_POLICY='{"android":{"latestVersionCode":300,"minSupportedVersionCode":5}}'`
      ].join("\n")
    )

    // A free port from the OS (other dev servers may be running on 8787+).
    const probe = http.createServer(() => undefined)
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r))
    const port = probe.address().port
    probe.close()
    BASE = `http://127.0.0.1:${port}`

    const cp = await nodeImport<{
      spawn(
        cmd: string,
        args: ReadonlyArray<string>,
        opts: { cwd: string; env: Record<string, string | undefined>; detached: boolean }
      ): ChildProcess
      spawnSync(
        cmd: string,
        args: ReadonlyArray<string>,
        opts: { cwd: string; env: Record<string, string | undefined>; encoding: "utf8" }
      ): { status: number | null; stdout: string; stderr: string }
    }>("node:child_process")
    const childEnv = { ...nodeProcess.env, NO_COLOR: "1", CI: "1" }
    // The API Worker's config without the dashboard assets (see wranglerTestConfig).
    const testConfig = writeWranglerTestConfig()
    // Pairing needs the auth tables in local D1.
    const migrate = cp.spawnSync(
      nodeProcess.execPath,
      ["node_modules/wrangler/bin/wrangler.js", "d1", "migrations", "apply", "simline", "--local", "--config", testConfig, "--persist-to", `${dir}/state`],
      { cwd: nodeProcess.cwd(), env: childEnv, encoding: "utf8" }
    )
    if (migrate.status !== 0) throw new Error(`d1 migrations failed:\n${migrate.stdout}\n${migrate.stderr}`)
    // Run wrangler's own entry point in its own process group so afterAll can kill workerd too.
    wrangler = cp.spawn(
      nodeProcess.execPath,
      [
        "node_modules/wrangler/bin/wrangler.js",
        "dev",
        "--config", testConfig,
        "--port", String(port),
        "--ip", "127.0.0.1",
        "--persist-to", `${dir}/state`,
        "--env-file", `${dir}/.env`,
        "--inspector-port", "0"
      ],
      { cwd: nodeProcess.cwd(), env: childEnv, detached: true }
    )
    wrangler.stdout.on("data", (c) => (logs += String(c)))
    wrangler.stderr.on("data", (c) => (logs += String(c)))
    await waitFor(async () => ((await fetch(`${BASE}/health`)).ok ? true : undefined), 60_000)

    const claim = await fetch(`${BASE}/v1/pairing/claim`, {
      method: "POST",
      body: JSON.stringify({
        code: "DEVABC",
        device: { model: "Pixel 8", manufacturer: "Google", androidVersion: "15", appVersion: "0.1.0", appVersionCode: 1 }
      })
    })
    expect(claim.status).toBe(200)
    token = ((await claim.json()) as { deviceToken: string }).deviceToken
  }, 90_000)

  afterAll(() => {
    if (wrangler?.pid) {
      try {
        nodeProcess.kill(-wrangler.pid, "SIGKILL")
      } catch {
        wrangler.kill("SIGKILL")
      }
    }
    google?.close()
  })

  it("offline: queues the message and wakes the phone over FCM HTTP v1", async () => {
    const put = await fetch(`${BASE}/v1/dev/device/fcm-token`, { method: "PUT", body: JSON.stringify({ fcmToken: "fcm-it" }) })
    expect(put.status).toBe(204)

    const sent = await devSend("msg_it1")
    expect(sent).toMatchObject({ id: "msg_it1", state: "queued", outcome: "queued", deviceOnline: false })

    expect(googleCalls.map((c) => c.url)).toEqual(["/token", "/v1/projects/simline-it/messages:send"])
    const assertion = new URLSearchParams(googleCalls[0]!.body).get("assertion")
    expect(assertion?.split(".")).toHaveLength(3)
    expect(JSON.parse(googleCalls[1]!.body)).toMatchObject({ message: { token: "fcm-it", data: { type: "wake" } } })
    expect((await state()).wake).toMatchObject({ attempts: 1, lastResult: "sent" })
  })

  it("online: hello → send; reconnect mid-flight re-sends; ack/status are idempotent", async () => {
    const first = await Phone.connect(token)
    await first.waitFor((f) => f.type === "config")
    first.hello()
    await first.waitFor((f) => f.type === "send" && f.id === "msg_it1")
    // Drop the socket before acking.
    await first.close()

    const phone = await Phone.connect(token)
    phone.hello()
    const resent = await phone.waitFor((f) => f.type === "send" && f.id === "msg_it1")
    expect(resent).toMatchObject({ to: "+251911234567", attempt: 1 })

    phone.send({ type: "ack", id: "msg_it1" })
    phone.send({ type: "status", id: "msg_it1", attempt: 1, state: "sent", parts: 1, at: iso(Date.now()) })
    phone.send({ type: "status", id: "msg_it1", attempt: 1, state: "delivered", parts: 1, at: iso(Date.now()) })
    phone.send({ type: "status", id: "msg_it1", attempt: 1, state: "delivered", parts: 1, at: iso(Date.now()) })
    phone.send({ type: "status", id: "msg_it1", attempt: 1, state: "sent", parts: 1, at: iso(Date.now()) })

    const s = await waitFor(async () => {
      const current = await state()
      return current.messages.delivered === 1 ? current : undefined
    })
    expect(s).toMatchObject({ connected: true, linkReady: true, fcmRegistered: true, battery: { level: 54, charging: false } })

    // Online now: the next message goes straight to the socket.
    expect(await devSend("msg_it2")).toMatchObject({ state: "dispatched", deviceOnline: true })
    await phone.waitFor((f) => f.type === "send" && f.id === "msg_it2")
    phone.send({ type: "ack", id: "msg_it2" })

    phone.send({ type: "inbound", localId: "in_it1", from: "+251911000000", body: "hi", receivedAt: iso(Date.now()) })
    await phone.waitFor((f) => f.type === "inboundAck" && f.localId === "in_it1")
    await phone.close()
  })

  it("expiry: the DO alarm fails an unaccepted message and cancels it on the phone", async () => {
    const phone = await Phone.connect(token)
    phone.hello()
    await devSend("msg_it3", 1_500)
    await phone.waitFor((f) => f.type === "send" && f.id === "msg_it3")
    await phone.waitFor((f) => f.type === "cancel" && f.id === "msg_it3")
    expect((await state()).messages.failed).toBe(1)
    await phone.close()
  })

  it("app versions: /health has the policy; below the minimum → updateRequired + 4003, then 426 until updated", async () => {
    const health = (await (await fetch(`${BASE}/health`)).json()) as { ok: boolean; app: { android: Record<string, unknown> } }
    expect(health).toMatchObject({ ok: true, app: { android: { latestVersionCode: 300, recommendedVersionCode: 300, minSupportedVersionCode: 5 } } })
    expect(await (await fetch(`${BASE}/v1/app/version`)).json()).toEqual(health.app)

    const old = await Phone.connect(token)
    const closed = new Promise<CloseEvent>((r) => old.ws.addEventListener("close", r))
    old.hello(4)
    expect(await old.waitFor((f) => f.type === "updateRequired")).toMatchObject({ minVersionCode: 5, latestVersionCode: 300 })
    const event = await closed
    expect(event.code).toBe(4003)
    expect(await state()).toMatchObject({ linkReady: false, presence: "update_required", appVersionCode: 4 })

    // Reconnecting right away is turned away before the upgrade…
    await expect(Phone.connect(token)).rejects.toThrow()
    // …unless the upgrade says the app was updated.
    const updated = await Phone.connect(token, { "Simline-App-Version": "300" })
    updated.hello()
    await updated.waitFor((f) => f.type === "config")
    await waitFor(async () => ((await state()).linkReady ? true : undefined))
    expect(await state()).toMatchObject({ presence: "connected", appVersionCode: 300, updateRequired: null })
    await updated.close()
  })

  it("unpair: POST /disconnect closes the socket with 4001 and fails unfinished messages", async () => {
    const phone = await Phone.connect(token)
    phone.hello()
    await devSend("msg_it4")
    await phone.waitFor((f) => f.type === "send" && f.id === "msg_it4")
    const closed = new Promise<CloseEvent>((r) => phone.ws.addEventListener("close", r))
    const res = await fetch(`${BASE}/v1/dev/device/disconnect`, { method: "POST" })
    expect(res.status).toBe(204)
    const event = await closed
    expect([event.code, event.reason]).toEqual([4001, "unpaired"])
    const s = await state()
    expect(s).toMatchObject({ connected: false, fcmRegistered: false, messages: { delivered: 1, accepted: 0, failed: 3, queued: 0, dispatched: 0 } })
    // msg_it2 (accepted earlier, never finished) and msg_it4 (in flight) fail; msg_it3 had expired.
  })
}, 120_000)
