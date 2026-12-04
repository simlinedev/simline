/**
 * The Telegram cron sweep's alerts on node:sqlite with the real migrations, a
 * settable clock and a fake Bot API: a phone offline for 10 minutes (and back), a webhook
 * endpoint auto-disabled, 80% of the daily limit. Each goes out once, only when opted in.
 */
import { Clock, Effect, Layer } from "effect"
import { beforeEach, describe, expect, it } from "vitest"
import { ApprovalsRepo } from "../agents/ApprovalsRepo.js"
import { sealWorkspaceSecret } from "../crypto/workspaceSecrets.js"
import { Db } from "../auth/Db.js"
import { MessagesRepo } from "../messages/MessagesRepo.js"
import { MessagingConfig } from "../messages/policy.js"
import { SenderDirectory } from "../messages/sender.js"
import { openMemoryDb, settableClock } from "../webhooks/testing.js"
import { TelegramApi } from "./api.js"
import { TelegramConfig } from "./layer.js"
import { recordPresence } from "./repo.js"
import { telegramSweep } from "./sweep.js"

const SECRET = "test-ai-keys-secret-0123456789abcdef"
const TOKEN = "123456789:AAE-test-token-0123456789abcdefghij"
const WS = "ws_okafor"
const T0 = Date.parse("2026-11-28T15:00:00Z")
const MIN = 60_000

let now = T0
let posts: Array<{ chatId: number; text: string }> = []
let raw: Awaited<ReturnType<typeof openMemoryDb>>["raw"]
let layer: Layer.Layer<Db | MessagesRepo | ApprovalsRepo | MessagingConfig | TelegramApi | TelegramConfig | SenderDirectory>

const fakeFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
  const body = JSON.parse(String(init?.body ?? "{}")) as { chat_id: number; text: string }
  posts.push({ chatId: body.chat_id, text: body.text })
  return Response.json({ ok: true, result: { message_id: posts.length } })
}) as typeof fetch

const run = <A, E>(effect: Effect.Effect<A, E, Db | MessagesRepo | ApprovalsRepo | MessagingConfig | TelegramApi | TelegramConfig | SenderDirectory>) =>
  Effect.runPromise(effect.pipe(Effect.provide(layer), Effect.provideService(Clock.Clock, settableClock(() => now))))

const setAlerts = (deviceOffline: number, webhookDisabled: number, usage: number) =>
  raw
    .prepare("UPDATE telegram_connections SET alert_device_offline = ?, alert_webhook_disabled = ?, alert_usage = ?")
    .run(deviceOffline, webhookDisabled, usage)

beforeEach(async () => {
  now = T0
  posts = []
  const memory = await openMemoryDb()
  raw = memory.raw
  raw.prepare("INSERT INTO users (id, email, name, created_at) VALUES ('usr_maya', 'maya@example.com', 'Maya Okafor', ?)").run(T0)
  raw.prepare("INSERT INTO workspaces (id, name, created_at) VALUES (?, 'Okafor Bakery', ?)").run(WS, T0)
  raw.prepare("INSERT INTO members (workspace_id, user_id, role, created_at) VALUES (?, 'usr_maya', 'owner', ?)").run(WS, T0)
  raw
    .prepare(
      `INSERT INTO devices (id, workspace_id, name, model, manufacturer, android_version, app_version, app_version_code, created_at)
       VALUES ('dev_pixel', ?, 'Pixel 8', 'Pixel 8', 'Google', '15', '0.1.0', 1, ?)`
    )
    .run(WS, T0)
  const ciphertext = await sealWorkspaceSecret(SECRET, "simline/telegram-bot-token/v1", WS, TOKEN)
  raw
    .prepare(
      `INSERT INTO telegram_connections (id, workspace_id, bot_id, bot_username, bot_name, token_ciphertext, webhook_secret_hash, created_by, created_at, updated_at)
       VALUES ('tgc_1', ?, 123456789, 'okafor_bot', 'Okafor Bakery', ?, 'x', 'usr_maya', ?, ?)`
    )
    .run(WS, ciphertext, T0, T0)
  raw
    .prepare(
      `INSERT INTO telegram_chats (id, connection_id, chat_id, kind, title, active, linked_at, updated_at)
       VALUES ('tgch_1', 'tgc_1', 4242, 'private', 'Maya Okafor', 1, ?, ?)`
    )
    .run(T0, T0)
  layer = Layer.mergeAll(
    MessagesRepo.layer,
    ApprovalsRepo.layer,
    Layer.succeed(MessagingConfig, MessagingConfig.of({ maxSendsPerDay: 10, isDevelopment: false })),
    Layer.succeed(TelegramApi, TelegramApi.of(TelegramApi.make({ baseUrl: "https://tg.test", fetch: fakeFetch }))),
    Layer.succeed(TelegramConfig, TelegramConfig.of({ keysSecret: SECRET, apiOrigin: "https://api.simline.test", appOrigin: "https://app.simline.test" })),
    SenderDirectory.layerUnavailable
  ).pipe(Layer.provideMerge(Layer.succeed(Db, memory.db)))
})

describe("offline alerts", () => {
  it("alerts once after 10 minutes offline, then says when the phone is back", async () => {
    setAlerts(1, 0, 0)
    await run(recordPresence("dev_pixel", false, T0))
    now = T0 + 9 * MIN
    await run(telegramSweep())
    expect(posts).toHaveLength(0)

    now = T0 + 11 * MIN
    await run(telegramSweep())
    await run(telegramSweep())
    expect(posts).toEqual([{ chatId: 4242, text: expect.stringContaining("Pixel 8 is offline") }])
    expect(posts[0]?.text).toContain("didn't answer when Simline tried to wake it")

    // Coming back after the alert is worth a "back online" (the consumer hook sends it).
    expect(await run(recordPresence("dev_pixel", true, T0 + 12 * MIN))).toEqual({ wasAlerted: true, changed: true })
    expect(await run(recordPresence("dev_pixel", true, T0 + 12 * MIN))).toEqual({ wasAlerted: false, changed: false })
  })

  it("stays quiet when the phone came back in time, or alerts are off", async () => {
    setAlerts(1, 0, 0)
    await run(recordPresence("dev_pixel", false, T0))
    await run(recordPresence("dev_pixel", true, T0 + 3 * MIN))
    // A late, older event doesn't undo the newer one.
    await run(recordPresence("dev_pixel", false, T0 + MIN))
    now = T0 + 30 * MIN
    await run(telegramSweep())
    expect(posts).toHaveLength(0)

    setAlerts(0, 0, 0)
    await run(recordPresence("dev_pixel", false, T0 + 31 * MIN))
    now = T0 + 60 * MIN
    await run(telegramSweep())
    expect(posts).toHaveLength(0)
  })
})

describe("webhook and usage alerts", () => {
  it("tells about an auto-disabled webhook once", async () => {
    setAlerts(0, 1, 0)
    raw
      .prepare(
        `INSERT INTO webhook_endpoints (id, workspace_id, url, events, enabled, disabled_reason, secret, created_at, updated_at)
         VALUES ('whe_1', ?, 'https://hooks.example.com/simline', 'message.received', 0, 'failing', 'whsec_x', ?, ?)`
      )
      .run(WS, T0 - 3 * 24 * 60 * MIN, T0 - MIN)
    await run(telegramSweep())
    await run(telegramSweep())
    expect(posts).toEqual([{ chatId: 4242, text: expect.stringContaining("https://hooks.example.com/simline failed for 3 days") }])
  })

  it("warns at 80% of the daily limit, once a day", async () => {
    setAlerts(0, 0, 1)
    const insert = raw.prepare(
      `INSERT INTO messages (id, workspace_id, device_id, direction, contact, body, status, created_at, updated_at)
       VALUES (?, ?, 'dev_pixel', 'outbound', '+15555550142', 'Hi', 'sent', ?, ?)`
    )
    for (let i = 0; i < 7; i++) insert.run(`msg_${i}`, WS, T0 + i, T0 + i)
    await run(telegramSweep())
    expect(posts).toHaveLength(0)
    insert.run("msg_7", WS, T0 + 8, T0 + 8)
    await run(telegramSweep())
    insert.run("msg_8", WS, T0 + 9, T0 + 9)
    await run(telegramSweep())
    expect(posts).toEqual([{ chatId: 4242, text: expect.stringContaining("80% of today's texts used") }])
  })
})
