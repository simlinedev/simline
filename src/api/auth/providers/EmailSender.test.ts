import { Effect, Exit } from "effect"
import { describe, expect, it } from "vitest"
import { EmailSender, parseAddress } from "./EmailSender.js"

const email = { to: "maya@example.com", subject: "Sign in", text: "link", html: "<p>link</p>" }

const fakeBinding = (impl: (msg: unknown) => Promise<{ messageId: string }>) => {
  const sent: Array<unknown> = []
  const binding = {
    send: (msg: unknown) => {
      sent.push(msg)
      return impl(msg)
    }
  } as unknown as SendEmail
  return { binding, sent }
}

const run = (layer: ReturnType<typeof EmailSender.layerCloudflare>) =>
  Effect.runPromiseExit(
    Effect.gen(function* () {
      const sender = yield* EmailSender
      yield* sender.send(email)
    }).pipe(Effect.provide(layer))
  )

describe("EmailSender.layerCloudflare", () => {
  it("sends through the binding with a named sender", async () => {
    const { binding, sent } = fakeBinding(async () => ({ messageId: "m1" }))
    const exit = await run(EmailSender.layerCloudflare({ binding, from: "Simline <login@example.com>" }))
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(sent).toEqual([
      { to: "maya@example.com", from: { name: "Simline", email: "login@example.com" }, subject: "Sign in", text: "link", html: "<p>link</p>" }
    ])
  })

  it("passes a per-email sender and custom headers (List-Unsubscribe) to the binding", async () => {
    const { binding, sent } = fakeBinding(async () => ({ messageId: "m2" }))
    const headers = { "List-Unsubscribe": "<https://api.simline.dev/u>", "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" }
    const exit = await Effect.runPromiseExit(
      EmailSender.use((s) => s.send({ ...email, from: "Simline <notify@example.com>", headers })).pipe(
        Effect.provide(EmailSender.layerCloudflare({ binding, from: "Simline <login@example.com>" }))
      )
    )
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(sent[0]).toMatchObject({ from: { name: "Simline", email: "notify@example.com" }, headers })
  })

  it("maps binding errors to ProviderError with the Cloudflare code", async () => {
    const { binding } = fakeBinding(async () => {
      throw Object.assign(new Error("plan"), { code: "E_RECIPIENT_PLAN_RESTRICTED" })
    })
    const exit = await run(EmailSender.layerCloudflare({ binding, from: "login@example.com" }))
    expect(exit).toMatchObject({ _tag: "Failure" })
    expect(JSON.stringify(exit)).toContain("E_RECIPIENT_PLAN_RESTRICTED")
  })

  it("fails closed without the binding", async () => {
    const exit = await run(EmailSender.layerCloudflare({ binding: undefined, from: "login@example.com" }))
    expect(JSON.stringify(exit)).toContain("ConfigMissing")
  })
})

describe("parseAddress", () => {
  it("splits a display name", () => expect(parseAddress("Simline <a@b.dev>")).toEqual({ name: "Simline", email: "a@b.dev" }))
  it("passes a bare address through", () => expect(parseAddress(" a@b.dev ")).toBe("a@b.dev"))
})
