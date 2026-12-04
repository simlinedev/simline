import { describe, expect, it } from "vitest"
import { approveData, denyData, parseCallback, parseCommand, parseSendArgs } from "./commands.js"

const BOT = "OkaforBakeryBot"
const CODE = "abcDEF123_-xyz456789"

describe("parseCommand", () => {
  it("reads commands with and without the bot's name", () => {
    expect(parseCommand("/status", BOT)).toEqual({ name: "status" })
    expect(parseCommand("/status@okaforbakerybot", BOT)).toEqual({ name: "status" })
    expect(parseCommand("  /HELP  ", BOT)).toEqual({ name: "help" })
    expect(parseCommand(`/start ${CODE}`, BOT)).toEqual({ name: "start", code: CODE })
    expect(parseCommand("/start", BOT)).toEqual({ name: "start", code: null })
    expect(parseCommand(`/link@${BOT} ${CODE}`, BOT)).toEqual({ name: "link", code: CODE })
    expect(parseCommand("/send +15555550142 Hi there\nsecond line", BOT)).toEqual({ name: "send", args: "+15555550142 Hi there\nsecond line" })
    expect(parseCommand("/unlink", BOT)).toEqual({ name: "unlink" })
    expect(parseCommand("/dance", BOT)).toEqual({ name: "unknown", command: "dance" })
  })

  it("ignores plain text and commands for other bots", () => {
    expect(parseCommand("hello /status", BOT)).toBeNull()
    expect(parseCommand("/status@SomeOtherBot", BOT)).toBeNull()
    expect(parseCommand("/", BOT)).toBeNull()
  })
})

describe("parseSendArgs", () => {
  it("takes the number and the text", () => {
    expect(parseSendArgs("+15555550142 Your cake is ready")).toEqual({ ok: true, to: "+15555550142", body: "Your cake is ready" })
    expect(parseSendArgs("+1-555-555-0142 10% off today")).toEqual({ ok: true, to: "+15555550142", body: "10% off today" })
    expect(parseSendArgs("+1(555)555.0142 multi\nline")).toEqual({ ok: true, to: "+15555550142", body: "multi\nline" })
  })

  it("explains what's wrong", () => {
    expect(parseSendArgs("")).toMatchObject({ ok: false, error: expect.stringContaining("/send +") })
    expect(parseSendArgs("+15555550142")).toMatchObject({ ok: false })
    expect(parseSendArgs("5555550142 hi")).toMatchObject({ ok: false, error: expect.stringContaining("country code") })
    // A number with spaces is ambiguous with a text that starts with digits.
    expect(parseSendArgs("+1 555 555 0142 hi")).toMatchObject({ ok: false })
  })
})

describe("callbacks", () => {
  it("round-trips approval buttons within Telegram's 64 bytes", () => {
    const id = "apr_X6K-00_9qpNnEcfw0eaIwA"
    expect(approveData(id).length).toBeLessThanOrEqual(64)
    expect(parseCallback(approveData(id))).toEqual({ kind: "approval", decision: "approve", approvalId: id })
    expect(parseCallback(denyData(id))).toEqual({ kind: "approval", decision: "deny", approvalId: id })
    expect(parseCallback("apr:x:apr_1")).toBeNull()
    expect(parseCallback("apr:a:msg_1")).toBeNull()
  })
})
