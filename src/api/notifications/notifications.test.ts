/**
 * Every notification trigger against the real migrations on node:sqlite, with a settable clock
 * and an in-memory outbox: welcome, phone unreachable, first text delivered, weekly summary; idempotency, opt-outs, retries after a failed send, preferences and the checklist.
 */
import { Clock, Effect, Layer } from "effect"
import { beforeEach, describe, expect, it } from "vitest"
import { Db } from "../auth/Db.js"
import { ProviderError } from "../auth/errors.js"
import { type Email, EmailSender } from "../auth/providers/EmailSender.js"
import type { Message } from "../messages/model.js"
import { WorkspacePolicy } from "../policy/WorkspacePolicy.js"
import { openMemoryDb, settableClock } from "../webhooks/testing.js"
import { notificationsCron } from "./background.js"
import { NotificationsConfig } from "./config.js"
import { MAX_ATTEMPTS, notify } from "./notify.js"
import { onboardingState } from "./onboarding.js"
import { DEFAULT_PREFERENCES, getSettings, setOnboardingDismissed, unsubscribe, updatePreferences } from "./preferences.js"
import { verifyUnsubscribeToken } from "./token.js"
import {
  sendFirstDelivered,
  sendPhoneUnreachable,
  sendWeeklySummaries,
  sendWelcome,
  UNREACHABLE_COOLDOWN_MS,
  WELCOME_WINDOW_MS
} from "./triggers.js"

const T0 = Date.parse("2026-11-28T10:00:00Z") // a Saturday
const HOUR = 3_600_000
const SECRET = "test-notifications-secret-0123456789abcdef"

let raw: Awaited<ReturnType<typeof openMemoryDb>>["raw"]
let db: Db["Service"]
let now: number
let outbox: Array<Email>
let failSends: boolean

const senderLayer = () =>
  Layer.succeed(
    EmailSender,
    EmailSender.of({
      send: (email) =>
        failSends ? Effect.fail(new ProviderError({ provider: "cloudflare-email", reason: "E_DELIVERY_FAILED" })) : Effect.sync(() => void outbox.push(email))
    })
  )

const run = <A, E>(effect: Effect.Effect<A, E, Db | EmailSender | NotificationsConfig | WorkspacePolicy>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(Layer.mergeAll(Layer.succeed(Db, db), senderLayer(), NotificationsConfig.layerTest, WorkspacePolicy.open)),
      Effect.provideService(Clock.Clock, settableClock(() => now))
    )
  )

const query = <T>(sqlText: string, ...params: Array<string | number | null>) => raw.prepare(sqlText).all(...params) as unknown as Array<T>

const addUser = (id: string, email: string, name: string | null, createdAt = T0) =>
  raw.prepare("INSERT INTO users (id, email, name, created_at) VALUES (?, ?, ?, ?)").run(id, email, name, createdAt)

const addWorkspace = (id: string, name: string, owner: string, members: ReadonlyArray<string> = []) => {
  raw.prepare("INSERT INTO workspaces (id, name, created_at) VALUES (?, ?, ?)").run(id, name, T0)
  raw.prepare("INSERT INTO members (workspace_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)").run(id, owner, T0)
  members.forEach((m, i) => raw.prepare("INSERT INTO members (workspace_id, user_id, role, created_at) VALUES (?, ?, 'member', ?)").run(id, m, T0 + i + 1))
}

const addDevice = (id: string, ws: string, name: string, platform: "android" | "macos" = "android") =>
  raw
    .prepare(
      `INSERT INTO devices (id, workspace_id, name, model, manufacturer, android_version, app_version, app_version_code, created_at, platform, delivery_reports)
       VALUES (?, ?, ?, 'Spark 20', 'TECNO', '14', '0.2.2', 22, ?, ?, ?)`
    )
    .run(id, ws, name, T0, platform, platform === "macos" ? 0 : 1)

const addMessage = (
  id: string,
  ws: string,
  o: { status?: string; direction?: "outbound" | "inbound"; deliveryReports?: 0 | 1; at?: number; userId?: string | null; device?: string } = {}
) =>
  raw
    .prepare(
      `INSERT INTO messages (id, workspace_id, device_id, direction, contact, body, status, user_id, delivery_reports, created_at, updated_at)
       VALUES (?, ?, ?, ?, '+15550100142', 'Hello from Simline', ?, ?, ?, ?, ?)`
    )
    .run(id, ws, o.device ?? "dev_1", o.direction ?? "outbound", o.status ?? "delivered", o.userId ?? null, o.deliveryReports ?? 1, o.at ?? T0, o.at ?? T0)

const message = (id: string, overrides: Partial<Message> = {}): Message => ({
  id,
  direction: "outbound",
  status: "delivered",
  finalStatus: true,
  channel: "sms",
  contact: "+15550100142",
  body: "Hello from Simline",
  deviceId: "dev_1",
  simSlot: 0,
  parts: 1,
  attempt: 1,
  errorCode: null,
  idempotencyKey: null,
  apiKeyId: null,
  userId: null,
  agentId: null,
  createdAt: new Date(T0).toISOString(),
  updatedAt: new Date(T0).toISOString(),
  sentAt: new Date(T0).toISOString(),
  deliveredAt: new Date(T0).toISOString(),
  readAt: null,
  ...overrides
})

const log = () =>
  query<{ idempotency_key: string; kind: string; status: string; user_id: string; attempts: number; reason: string | null }>(
    "SELECT idempotency_key, kind, status, user_id, attempts, reason FROM notifications ORDER BY created_at, idempotency_key"
  )

beforeEach(async () => {
  ;({ db, raw } = await openMemoryDb())
  now = T0
  outbox = []
  failSends = false
  addUser("usr_maya", "maya@example.com", "Maya Okafor")
  addWorkspace("ws_maya", "Maya's workspace", "usr_maya")
})

describe("every notification email", () => {
  it("comes from notify@, has plain text + HTML, a signed unsubscribe link and one-click headers, and no tracking", async () => {
    await run(sendWelcome("usr_maya"))
    const email = outbox[0] as Email
    expect(email.from).toBe("Simline <notify@example.com>")
    expect(email.to).toBe("maya@example.com")
    expect(email.headers?.["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click")
    const header = email.headers?.["List-Unsubscribe"] ?? ""
    expect(header).toMatch(/^<https:\/\/api\.simline\.test\/v1\/notifications\/unsubscribe\?t=[^>]+>$/)
    const token = decodeURIComponent(/\?t=([^>]+)>/.exec(header)?.[1] ?? "")
    expect(await verifyUnsubscribeToken(SECRET, token)).toEqual({ userId: "usr_maya", scope: "onboarding" })
    // The same link in both bodies, plus the preferences page.
    expect(email.text).toContain(header.slice(1, -1))
    expect(email.html).toContain(header.slice(1, -1).replace(/&/g, "&amp;"))
    expect(email.text).toContain("Email preferences: https://app.simline.test/account/notifications")
    // No pixels, no redirecting links.
    expect(email.html).not.toMatch(/<img/i)
    for (const [, href] of email.html.matchAll(/href="([^"]+)"/g)) {
      expect(href).toMatch(/^https:\/\/(app\.simline\.test|api\.simline\.test|simline\.dev|www\.npmjs\.com|github\.com)\//)
    }
  })
})

describe("welcome", () => {
  it("goes once to a new account, with the three steps", async () => {
    expect(await run(sendWelcome("usr_maya"))).toBe("sent")
    expect(await run(sendWelcome("usr_maya"))).toBe("duplicate")
    expect(outbox).toHaveLength(1)
    expect(outbox[0]?.subject).toBe("Welcome to Simline")
    expect(outbox[0]?.text).toMatch(/^Hi Maya,/)
    expect(outbox[0]?.text).toContain("1. Install the app on the phone with the SIM")
    expect(outbox[0]?.text).toContain("2. Pair it")
    expect(outbox[0]?.text).toContain("3. Send yourself a test text")
    expect(outbox[0]?.text).toContain("Get the Android app: https://github.com/simlinedev/android/releases/latest")
    expect(outbox[0]?.text).toContain("Open your checklist: https://app.simline.test/onboarding")
    expect(log()).toMatchObject([{ idempotency_key: "welcome:usr_maya", kind: "welcome", status: "sent" }])
  })

  it("never goes to an existing account signing in again", async () => {
    now = T0 + WELCOME_WINDOW_MS + 1
    expect(await run(sendWelcome("usr_maya"))).toBe("skipped")
    expect(outbox).toHaveLength(0)
    expect(log()).toHaveLength(0)
  })

  it("is logged as skipped, not sent, after unsubscribing from getting-started emails", async () => {
    await run(unsubscribe("usr_maya", "onboarding"))
    expect(await run(sendWelcome("usr_maya"))).toBe("skipped")
    expect(await run(sendWelcome("usr_maya"))).toBe("duplicate")
    expect(outbox).toHaveLength(0)
    expect(log()).toMatchObject([{ status: "skipped", reason: "unsubscribed" }])
  })
})

describe("sending failures", () => {
  it("are logged and retried when the event comes again, up to the attempt limit", async () => {
    failSends = true
    expect(await run(sendWelcome("usr_maya"))).toBe("failed")
    expect(log()).toMatchObject([{ status: "failed", attempts: 1, reason: "cloudflare-email: E_DELIVERY_FAILED" }])
    failSends = false
    expect(await run(sendWelcome("usr_maya"))).toBe("sent")
    expect(log()).toMatchObject([{ status: "sent", attempts: 2, reason: null }])
    expect(await run(sendWelcome("usr_maya"))).toBe("duplicate")
  })

  it("stop after the last attempt", async () => {
    failSends = true
    for (let i = 0; i < MAX_ATTEMPTS; i++) expect(await run(sendWelcome("usr_maya"))).toBe("failed")
    expect(await run(sendWelcome("usr_maya"))).toBe("duplicate")
    expect(log()).toMatchObject([{ status: "failed", attempts: MAX_ATTEMPTS }])
  })

  it("never send for a deleted user", async () => {
    const outcome = await run(
      notify({ key: "x", kind: "welcome", category: "onboarding", userId: "usr_gone", workspaceId: null, ref: null, reason: "", content: () => ({ subject: "", preview: "", blocks: [] }) })
    )
    expect(outcome).toBe("no_recipient")
  })
})

describe("phone unreachable", () => {
  const at = new Date(T0).toISOString()

  beforeEach(() => {
    addUser("usr_sam", "sam@example.com", "Sam Teller")
    raw.prepare("INSERT INTO members (workspace_id, user_id, role, created_at) VALUES ('ws_maya', 'usr_sam', 'member', ?)").run(T0)
    addDevice("dev_1", "ws_maya", "Front desk")
  })

  it("emails the owners once per incident, with battery tips for Tecno, Infinix and itel", async () => {
    expect(await run(sendPhoneUnreachable({ deviceId: "dev_1", online: false, presence: "unreachable", at }))).toEqual(["sent"])
    // Queue redelivery of the same change.
    expect(await run(sendPhoneUnreachable({ deviceId: "dev_1", online: false, presence: "unreachable", at }))).toEqual(["duplicate"])
    expect(outbox).toHaveLength(1)
    const email = outbox[0] as Email
    expect(email.to).toBe("maya@example.com") // owners only
    expect(email.subject).toBe("Front desk isn't answering")
    expect(email.text).toContain("stopped answering Simline on 28 November at 10:00 UTC")
    expect(email.text).toContain("Settings → Apps → Simline → Battery → Unrestricted")
    expect(email.text).toContain("Tecno, Infinix and itel")
    expect(email.text).toContain("Manage manually, then turn on Auto-launch, Secondary launch and Run in background")
    expect(email.text).toContain("https://app.simline.test/devices/dev_1?workspaceId=ws_maya")
    expect(log()).toMatchObject([{ kind: "phone_unreachable", status: "sent", user_id: "usr_maya" }])
  })

  it("waits out a cooldown when a phone flaps, then emails for a new incident", async () => {
    await run(sendPhoneUnreachable({ deviceId: "dev_1", online: false, presence: "unreachable", at }))
    now = T0 + 2 * HOUR
    const second = new Date(now).toISOString()
    expect(await run(sendPhoneUnreachable({ deviceId: "dev_1", online: false, presence: "unreachable", at: second }))).toEqual(["duplicate"])
    now = T0 + UNREACHABLE_COOLDOWN_MS + HOUR
    const third = new Date(now).toISOString()
    expect(await run(sendPhoneUnreachable({ deviceId: "dev_1", online: false, presence: "unreachable", at: third }))).toEqual(["sent"])
    expect(outbox).toHaveLength(2)
  })

  it("stays quiet for a phone coming back, being unpaired, or already removed", async () => {
    expect(await run(sendPhoneUnreachable({ deviceId: "dev_1", online: true, presence: "connected", at }))).toEqual([])
    expect(await run(sendPhoneUnreachable({ deviceId: "dev_1", online: false, presence: "unpaired", at }))).toEqual([])
    // An outdated app is not an unreachable phone.
    expect(await run(sendPhoneUnreachable({ deviceId: "dev_1", online: false, presence: "update_required", at }))).toEqual([])
    raw.prepare("UPDATE devices SET revoked_at = ? WHERE id = 'dev_1'").run(T0)
    expect(await run(sendPhoneUnreachable({ deviceId: "dev_1", online: false, at }))).toEqual([])
    expect(await run(sendPhoneUnreachable({ deviceId: "dev_unknown", online: false, presence: "unreachable", at }))).toEqual([])
    expect(outbox).toHaveLength(0)
  })

  it("gives Mac tips for an iPhone through Simline for Mac", async () => {
    addDevice("dev_mac", "ws_maya", "Maya's MacBook", "macos")
    await run(sendPhoneUnreachable({ deviceId: "dev_mac", online: false, presence: "unreachable", at }))
    expect(outbox[0]?.text).toContain("Simline for Mac is running")
    expect(outbox[0]?.text).not.toContain("Tecno")
  })

  it("respects the phone alerts preference", async () => {
    await run(updatePreferences("usr_maya", { phoneAlerts: false }))
    expect(await run(sendPhoneUnreachable({ deviceId: "dev_1", online: false, presence: "unreachable", at }))).toEqual(["skipped"])
    expect(outbox).toHaveLength(0)
  })
})

describe("first text delivered", () => {
  beforeEach(() => {
    addUser("usr_sam", "sam@example.com", "Sam Teller")
    raw.prepare("INSERT INTO members (workspace_id, user_id, role, created_at) VALUES ('ws_maya', 'usr_sam', 'member', ?)").run(T0)
    addDevice("dev_1", "ws_maya", "Front desk")
  })

  it("celebrates the workspace's first delivered text once, to the owners and whoever sent it", async () => {
    addMessage("msg_1", "ws_maya", { userId: "usr_sam" })
    const stored = { workspaceId: "ws_maya", message: message("msg_1", { userId: "usr_sam" }) }
    expect(await run(sendFirstDelivered(stored))).toEqual(["sent", "sent"])
    expect(await run(sendFirstDelivered(stored))).toEqual([])
    expect(outbox.map((e) => e.to).sort()).toEqual(["maya@example.com", "sam@example.com"])
    expect(outbox[0]?.subject).toBe("Your first text was delivered")
    expect(outbox[0]?.text).toContain("was delivered to +15550100142, from Front desk")
    expect(outbox[0]?.text).toContain("Create an API key: https://app.simline.test/developers?workspaceId=ws_maya")
    expect(outbox[0]?.text).toContain("Connect Telegram")
    expect(outbox[0]?.text).toContain("Invite a teammate")
    // A later text is not the first.
    addMessage("msg_2", "ws_maya", { at: T0 + 1000 })
    expect(await run(sendFirstDelivered({ workspaceId: "ws_maya", message: message("msg_2") }))).toEqual([])
    expect(outbox).toHaveLength(2)
  })

  it("ignores workspaces that already had a delivered text, failures, inbound and unfinished texts", async () => {
    addMessage("msg_old", "ws_maya", { at: T0 - 86_400_000 })
    addMessage("msg_new", "ws_maya")
    expect(await run(sendFirstDelivered({ workspaceId: "ws_maya", message: message("msg_new") }))).toEqual([])
    expect(await run(sendFirstDelivered({ workspaceId: "ws_maya", message: message("msg_f", { status: "failed" }) }))).toEqual([])
    expect(await run(sendFirstDelivered({ workspaceId: "ws_maya", message: message("msg_s", { status: "sent", finalStatus: false }) }))).toEqual([])
    expect(
      await run(sendFirstDelivered({ workspaceId: "ws_maya", message: message("msg_i", { direction: "inbound", status: "received" }) }))
    ).toEqual([])
    expect(outbox).toHaveLength(0)
  })

  it("counts Sent as final for an iPhone (no delivery reports)", async () => {
    addDevice("dev_mac", "ws_maya", "Maya's MacBook", "macos")
    addMessage("msg_i", "ws_maya", { status: "sent", deliveryReports: 0, device: "dev_mac" })
    const outcomes = await run(
      sendFirstDelivered({ workspaceId: "ws_maya", message: message("msg_i", { status: "sent", finalStatus: true, deviceId: "dev_mac", deliveredAt: null }) })
    )
    expect(outcomes).toEqual(["sent"])
    expect(outbox[0]?.subject).toBe("Your first text was sent")
  })
})

describe("weekly summary", () => {
  const MONDAY_9 = Date.parse("2026-11-30T09:00:00Z")

  beforeEach(() => {
    addDevice("dev_1", "ws_maya", "Front desk")
    addMessage("msg_a", "ws_maya", { at: Date.parse("2026-11-24T12:00:00Z") })
    addMessage("msg_b", "ws_maya", { at: Date.parse("2026-11-25T12:00:00Z"), status: "failed" })
    addMessage("msg_c", "ws_maya", { at: Date.parse("2026-11-26T12:00:00Z"), direction: "inbound", status: "received" })
    addMessage("msg_old", "ws_maya", { at: Date.parse("2026-11-20T12:00:00Z") }) // the week before
    addMessage("msg_now", "ws_maya", { at: Date.parse("2026-11-30T08:00:00Z") }) // this week
  })

  it("is off by default", async () => {
    expect((await run(getSettings("usr_maya"))).preferences.weeklySummary).toBe(false)
    now = MONDAY_9
    expect(await run(sendWeeklySummaries())).toBe(0)
    expect(outbox).toHaveLength(0)
  })

  it("goes on Monday mornings to people who turned it on, with last week's numbers, once", async () => {
    await run(updatePreferences("usr_maya", { weeklySummary: true }))
    now = Date.parse("2026-11-29T09:00:00Z") // Sunday
    expect(await run(sendWeeklySummaries())).toBe(0)
    now = Date.parse("2026-11-30T07:00:00Z") // Monday, too early
    expect(await run(sendWeeklySummaries())).toBe(0)
    now = MONDAY_9
    expect(await run(sendWeeklySummaries())).toBe(1)
    now = MONDAY_9 + HOUR
    expect(await run(sendWeeklySummaries())).toBe(0)
    const email = outbox[0] as Email
    expect(email.subject).toBe("Your week on Simline: 2 sent, 1 received")
    expect(email.text).toContain("from 23 Nov to 29 Nov")
    expect(email.text).toMatch(/Texts sent:\s+2/)
    expect(email.text).toMatch(/Delivered:\s+1/)
    expect(email.text).toMatch(/Failed:\s+1/)
    expect(email.text).toMatch(/Texts received:\s+1/)
    expect(email.text).toMatch(/Paired phones:\s+1/)
    expect(log()).toMatchObject([{ idempotency_key: "weekly_summary:2026-11-30:usr_maya", status: "sent" }])
  })

  it("runs from the hourly cron", async () => {
    await run(updatePreferences("usr_maya", { weeklySummary: true }))
    now = MONDAY_9
    await run(notificationsCron())
    expect(outbox.map((e) => e.subject)).toEqual(["Your week on Simline: 2 sent, 1 received"])
  })
})

describe("preferences", () => {
  it("default to everything but the weekly summary and change one key at a time", async () => {
    expect((await run(getSettings("usr_maya"))).preferences).toEqual(DEFAULT_PREFERENCES)
    expect(await run(updatePreferences("usr_maya", { weeklySummary: true }))).toEqual({ ...DEFAULT_PREFERENCES, weeklySummary: true })
    expect(await run(updatePreferences("usr_maya", { usage: false }))).toEqual({ ...DEFAULT_PREFERENCES, weeklySummary: true, usage: false })
    expect(await run(unsubscribe("usr_maya", "all"))).toEqual({ onboarding: false, phoneAlerts: false, usage: false, weeklySummary: false })
  })

  it("go with the account", async () => {
    await run(updatePreferences("usr_maya", { usage: false }))
    await run(sendWelcome("usr_maya"))
    raw.prepare("DELETE FROM workspaces WHERE id = 'ws_maya'").run()
    raw.prepare("DELETE FROM users WHERE id = 'usr_maya'").run()
    expect(query("SELECT * FROM user_preferences")).toEqual([])
    expect(query("SELECT * FROM notifications")).toEqual([])
  })
})

describe("onboarding checklist", () => {
  it("is derived from the workspace's data and can be hidden and shown again", async () => {
    const state = () => run(onboardingState("usr_maya", "ws_maya"))
    expect(await state()).toEqual({
      workspaceId: "ws_maya",
      steps: { app: false, phone: false, testText: false, apiKey: false, agent: false, telegram: false, teammate: false },
      complete: false,
      dismissedAt: null
    })
    addDevice("dev_1", "ws_maya", "Front desk")
    expect((await state()).steps).toMatchObject({ app: true, phone: true, testText: false })
    addMessage("msg_q", "ws_maya", { status: "dispatched" })
    expect((await state()).steps.testText).toBe(false)
    addMessage("msg_d", "ws_maya", { status: "delivered" })
    expect(await state()).toMatchObject({ complete: true, steps: { testText: true } })

    raw.prepare("INSERT INTO api_keys (id, workspace_id, name, prefix, token_hash, scopes, created_at) VALUES ('key_1', 'ws_maya', 'shop', 'sl_live_ab', 'h1', 'send read', ?)").run(T0)
    raw
      .prepare(
        "INSERT INTO agents (id, workspace_id, name, key_prefix, key_hash, policy, kind, created_at, updated_at) VALUES ('agt_c', 'ws_maya', 'Built-in agent', 'builtin', 'h2', '{}', 'builtin', ?, ?)"
      )
      .run(T0, T0)
    addUser("usr_sam", "sam@example.com", "Sam Teller")
    raw.prepare("INSERT INTO members (workspace_id, user_id, role, created_at) VALUES ('ws_maya', 'usr_sam', 'member', ?)").run(T0)
    // A built-in agent is not an agent you connected.
    expect((await state()).steps).toMatchObject({ apiKey: true, agent: false, telegram: false, teammate: true })
    raw.prepare("UPDATE api_keys SET revoked_at = ?").run(T0)
    expect((await state()).steps.apiKey).toBe(false)

    await run(setOnboardingDismissed("usr_maya", true))
    expect((await state()).dismissedAt).toBe(new Date(T0).toISOString())
    await run(setOnboardingDismissed("usr_maya", false))
    expect((await state()).dismissedAt).toBeNull()
  })
})
