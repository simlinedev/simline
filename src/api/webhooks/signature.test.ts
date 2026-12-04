import { createHmac } from "node:crypto"
import { describe, expect, it } from "vitest"
import { hmacSha256Hex, newWebhookSecret, signatureHeader, verifySignature } from "./signature.js"

const SECRET = "whsec_test_0123456789abcdefghijklmnop"
const BODY = '{"id":"evt_1","type":"message.delivered","createdAt":"2026-11-28T10:00:00.000Z","data":{"id":"msg_1"}}'
const T = 1_795_860_000

describe("Simline-Signature", () => {
  it("is t=<seconds>,v1=<hex HMAC-SHA256(secret, t + '.' + body)> — the documented verify example", async () => {
    // What a receiver computes with Node's crypto (README snippet).
    const expected = createHmac("sha256", SECRET).update(`${T}.${BODY}`).digest("hex")
    expect(await hmacSha256Hex(SECRET, `${T}.${BODY}`)).toBe(expected)
    expect(await signatureHeader([SECRET], T, BODY)).toBe(`t=${T},v1=${expected}`)
  })

  it("verifies a valid header and rejects tampering, wrong secrets and stale timestamps", async () => {
    const header = await signatureHeader([SECRET], T, BODY)
    expect(await verifySignature(SECRET, header, BODY, T + 10)).toBe(true)
    expect(await verifySignature(SECRET, header, BODY.replace("delivered", "failed"), T)).toBe(false)
    expect(await verifySignature(`${SECRET}x`, header, BODY, T)).toBe(false)
    expect(await verifySignature(SECRET, header, BODY, T + 301)).toBe(false) // replayed after 5 min
    expect(await verifySignature(SECRET, header.replace(`t=${T}`, `t=${T + 1}`), BODY, T)).toBe(false)
    expect(await verifySignature(SECRET, "garbage", BODY, T)).toBe(false)
  })

  it("carries one v1 per secret during a rotation, and either secret verifies", async () => {
    const next = newWebhookSecret()
    expect(next).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/)
    const header = await signatureHeader([next, SECRET], T, BODY)
    expect(header.split(",").filter((p) => p.startsWith("v1="))).toHaveLength(2)
    expect(await verifySignature(next, header, BODY, T)).toBe(true)
    expect(await verifySignature(SECRET, header, BODY, T)).toBe(true)
  })
})
