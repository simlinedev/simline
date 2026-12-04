/**
 * `PAIRING_QR=server` (a self-hosted server): the pairing QR names this server, so an app that
 * pairs with any server knows where to connect (docs/protocol.md "Pairing").
 */
import { parsePairingLink } from "../../protocol/index.js"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { type Harness, startHarness } from "./testing/harness.js"

let h: Harness

beforeAll(async () => {
  h = await startHarness("test", { PAIRING_QR: "server", API_ORIGIN: "https://sms.example.com" })
}, 120_000)
afterAll(() => h?.server.close())

describe("pairing QR with the server's origin", () => {
  it("is simline://pair?code=…&server=<API origin>, and the code still claims", async () => {
    const cookie = await h.signIn(`qr-${Date.now()}@example.com`)
    const { code, qrPayload } = await h.createCode(cookie)
    expect(qrPayload).toBe(`simline://pair?code=${code}&server=https%3A%2F%2Fsms.example.com`)
    expect(parsePairingLink(qrPayload)).toEqual({ code, server: "https://sms.example.com" })
    expect((await h.claim(code)).status).toBe(200)
  })
})
