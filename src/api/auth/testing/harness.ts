/**
 * Integration-test harness: runs a real Worker (wrangler.jsonc with `main` = the core Worker by
 * default, local D1 + DOs in workerd) via wrangler's `createTestHarness`, with fake
 * email/Turnstile/OAuth providers (ENVIRONMENT=test) unless `environment` says otherwise.
 */
import { createTestHarness } from "wrangler"
import { CORE_TEST_MAIN, writeWranglerTestConfig } from "../../testing/wranglerTestConfig.js"
import type { Env } from "../../env.js"
import { EMAIL_LOG_PREFIX } from "../providers/EmailSender.js"
import { TURNSTILE_TEST_TOKEN } from "../providers/Turnstile.js"

export const APP_URL = "https://app.simline.test/dashboard"


let ipCounter = 0
/** A fresh client IP so per-IP rate limits don't leak between tests. */
export const freshIp = () => {
  ipCounter++
  return `10.0.${Math.floor(ipCounter / 250)}.${ipCounter % 250}`
}

export const startHarness = async (environment = "test", extraVars: Record<string, string> = {}, main = CORE_TEST_MAIN) => {
  const server = createTestHarness({
    workers: [
      {
        configPath: writeWranglerTestConfig(main),
        vars: { ENVIRONMENT: environment, APP_ORIGIN: APP_URL, ...extraVars },
        secrets: { SESSION_SECRET: "test-session-secret-0123456789abcdef" }
      }
    ]
  })
  const { url } = await server.listen()
  const worker = server.getWorker<Env>()
  await worker.applyD1Migrations("DB")
  const env = await worker.getEnv()

  interface Init {
    readonly method?: string
    readonly body?: string
    readonly headers?: Record<string, string>
    readonly ip?: string
    readonly cookie?: string
  }

  const fetch = (path: string, init: Init = {}) => {
    const headers: Record<string, string> = { "CF-Connecting-IP": init.ip ?? freshIp(), ...init.headers }
    if (init.cookie) headers["Cookie"] = init.cookie
    if (init.body !== undefined && !headers["Content-Type"]) headers["Content-Type"] = "application/json"
    return server.fetch(path, {
      method: init.method ?? "GET",
      headers,
      redirect: "manual",
      ...(init.body !== undefined ? { body: init.body } : {})
    })
  }

  const postJson = (path: string, body: unknown, init: Omit<Init, "method" | "body"> = {}) =>
    fetch(path, { ...init, method: "POST", body: JSON.stringify(body) })

  /** Most recent magic-link token emailed to `email` (read from the fake sender's log). */
  const lastMagicToken = (email: string): string | null => {
    for (const log of [...server.getLogs()].reverse()) {
      const at = log.message.indexOf(EMAIL_LOG_PREFIX)
      if (at < 0) continue
      const mail = JSON.parse(log.message.slice(at + EMAIL_LOG_PREFIX.length)) as { to: string; text: string }
      if (mail.to !== email) continue
      return /token=([A-Za-z0-9_-]+)/.exec(mail.text)?.[1] ?? null
    }
    return null
  }

  /** Signs in with an emailed magic link; returns the `Cookie` header value. */
  const signIn = async (email: string): Promise<string> => {
    const requested = await postJson("/v1/auth/email", { email, turnstileToken: TURNSTILE_TEST_TOKEN })
    if (requested.status !== 202) throw new Error(`sign-in request failed: ${requested.status} ${await requested.text()}`)
    const token = lastMagicToken(email)
    if (!token) throw new Error("no magic link logged")
    const verified = await postJson("/v1/auth/email/verify", { token })
    if (verified.status !== 303) throw new Error(`verify failed: ${verified.status} ${await verified.text()}`)
    const setCookie = verified.headers.get("Set-Cookie") ?? ""
    return setCookie.split(";")[0] ?? ""
  }

  const firstWorkspaceId = async (cookie: string): Promise<string> => {
    const res = await fetch("/v1/workspaces", { cookie })
    const body = (await res.json()) as { workspaces: Array<{ id: string }> }
    const id = body.workspaces[0]?.id
    if (!id) throw new Error("no workspace")
    return id
  }

  const createCode = async (cookie: string, workspaceId?: string) => {
    const res = await postJson("/v1/pairing/codes", workspaceId ? { workspaceId } : {}, { cookie })
    if (res.status !== 201) throw new Error(`create code failed: ${res.status} ${await res.text()}`)
    return (await res.json()) as { code: string; workspaceId: string; expiresAt: string; qrPayload: string }
  }

  const claim = (code: string, ip?: string, device: Record<string, unknown> = ANDROID_CLAIM_DEVICE) =>
    postJson("/v1/pairing/claim", { code, device }, ip ? { ip } : {})

  const pairDevice = async (cookie: string, device: Record<string, unknown> = ANDROID_CLAIM_DEVICE) => {
    const { code } = await createCode(cookie)
    const res = await claim(code, undefined, device)
    if (res.status !== 200) throw new Error(`claim failed: ${res.status}`)
    return (await res.json()) as { deviceId: string; deviceToken: string; workspaceName: string; deviceName: string }
  }

  const connect = (deviceToken: string) =>
    fetch("/v1/device/connect", { headers: { Authorization: `Bearer ${deviceToken}` } })

  return { server, url, env, fetch, postJson, signIn, lastMagicToken, firstWorkspaceId, createCode, claim, pairDevice, connect }
}

export type Harness = Awaited<ReturnType<typeof startHarness>>

/** The `device` of an Android pairing claim. */
export const ANDROID_CLAIM_DEVICE = {
  model: "Pixel 8",
  manufacturer: "Google",
  androidVersion: "15",
  appVersion: "0.1.0",
  appVersionCode: 1,
  fcmToken: "fcm-1"
} as const

/** The `device` of a Simline for Mac pairing claim (an iPhone through the Mac): no androidVersion. */
export const MAC_CLAIM_DEVICE = {
  model: "MacBook Air",
  manufacturer: "Apple",
  platform: "macos",
  osVersion: "15.1",
  appVersion: "0.1.0",
  appVersionCode: 1
} as const
