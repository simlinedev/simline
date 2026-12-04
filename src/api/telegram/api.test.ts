import { Effect, Exit } from "effect"
import { describe, expect, it } from "vitest"
import { chatIsGone, editMessageText, getMe, sendMessage, TelegramApi, tokenRejected } from "./api.js"

const TOKEN = "123456789:AAE-secret-token-value-0123456789"

/** A fetch that answers with the queued responses and records requests. */
const fakeFetch = (responses: Array<{ status: number; body: unknown }>) => {
  const requests: Array<{ url: string; body: unknown; at: number }> = []
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")), at: Date.now() })
    const next = responses.shift() ?? { status: 200, body: { ok: true, result: true } }
    return new Response(JSON.stringify(next.body), { status: next.status, headers: { "Content-Type": "application/json" } })
  }) as typeof fetch
  return { requests, fetch: f }
}

const run = <A, E>(effect: Effect.Effect<A, E, TelegramApi>, f: typeof fetch) =>
  Effect.runPromiseExit(effect.pipe(Effect.provideService(TelegramApi, TelegramApi.make({ baseUrl: "https://tg.test", fetch: f }))))

describe("TelegramApi", () => {
  it("posts JSON to /bot<token>/<method> and decodes the result", async () => {
    const { requests, fetch } = fakeFetch([
      { status: 200, body: { ok: true, result: { id: 1, is_bot: true, first_name: "Okafor Bakery", username: "okafor_bot" } } }
    ])
    const exit = await run(getMe(TOKEN), fetch)
    expect(Exit.isSuccess(exit) && exit.value.username).toBe("okafor_bot")
    expect(requests[0]?.url).toBe(`https://tg.test/bot${TOKEN}/getMe`)
  })

  it("sends HTML with replies and buttons", async () => {
    const { requests, fetch } = fakeFetch([{ status: 200, body: { ok: true, result: { message_id: 9 } } }])
    await run(
      sendMessage(TOKEN, { chatId: -100, html: "<b>Hi</b>", replyTo: 5, keyboard: [[{ text: "Approve", callback_data: "apr:a:apr_1" }]] }),
      fetch
    )
    expect(requests[0]?.body).toEqual({
      chat_id: -100,
      text: "<b>Hi</b>",
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      reply_parameters: { message_id: 5, allow_sending_without_reply: true },
      reply_markup: { inline_keyboard: [[{ text: "Approve", callback_data: "apr:a:apr_1" }]] }
    })
  })

  it("waits retry_after on 429 and tries again", async () => {
    const { requests, fetch } = fakeFetch([
      { status: 429, body: { ok: false, error_code: 429, description: "Too Many Requests: retry after 1", parameters: { retry_after: 1 } } },
      { status: 200, body: { ok: true, result: { message_id: 10 } } }
    ])
    const exit = await run(sendMessage(TOKEN, { chatId: 1, html: "x" }), fetch)
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(requests).toHaveLength(2)
    expect((requests[1]?.at ?? 0) - (requests[0]?.at ?? 0)).toBeGreaterThanOrEqual(950)
  })

  it("gives up on long waits and reports retryAfter", async () => {
    const { requests, fetch } = fakeFetch([
      { status: 429, body: { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 120 } } }
    ])
    const exit = await run(Effect.flip(sendMessage(TOKEN, { chatId: 1, html: "x" })), fetch)
    expect(requests).toHaveLength(1)
    expect(Exit.isSuccess(exit) && exit.value.retryAfter).toBe(120)
  })

  it("classifies blocked chats and revoked tokens, and never puts the token in errors", async () => {
    const { fetch } = fakeFetch([
      { status: 403, body: { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" } },
      { status: 401, body: { ok: false, error_code: 401, description: "Unauthorized" } }
    ])
    const blocked = await run(Effect.flip(sendMessage(TOKEN, { chatId: 1, html: "x" })), fetch)
    const revoked = await run(Effect.flip(getMe(TOKEN)), fetch)
    if (!Exit.isSuccess(blocked) || !Exit.isSuccess(revoked)) throw new Error("expected failures")
    expect(chatIsGone(blocked.value)).toBe(true)
    expect(tokenRejected(revoked.value)).toBe(true)
    expect(JSON.stringify(blocked.value)).not.toContain(TOKEN)

    const down = (async () => {
      throw new TypeError(`fetch failed for https://tg.test/bot${TOKEN}/getMe`)
    }) as typeof globalThis.fetch
    const network = await run(Effect.flip(getMe(TOKEN)), down)
    if (!Exit.isSuccess(network)) throw new Error("expected failure")
    expect(network.value.code).toBeNull()
    expect(JSON.stringify(network.value)).not.toContain(TOKEN)
  })

  it("treats an edit to the same text as done", async () => {
    const { fetch } = fakeFetch([{ status: 400, body: { ok: false, error_code: 400, description: "Bad Request: message is not modified" } }])
    expect(Exit.isSuccess(await run(editMessageText(TOKEN, 1, 2, "same"), fetch))).toBe(true)
  })
})
