import { PairingCode } from "../../protocol/index.js"
import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import { generatePairingCode, PAIRING_ALPHABET, sha256Hex, signValue, verifySignedValue } from "./crypto.js"

describe("pairing codes", () => {
  it("are 6 chars from an alphabet without I, L, O, 0 or 1 and match the protocol schema", () => {
    expect(PAIRING_ALPHABET).not.toMatch(/[ILO01]/)
    const isCode = Schema.is(PairingCode)
    for (let i = 0; i < 500; i++) {
      const code = generatePairingCode()
      expect(code).toHaveLength(6)
      expect(isCode(code)).toBe(true)
      expect(code).not.toMatch(/[ILO01]/)
    }
  })
})

describe("signed values", () => {
  const secret = "s".repeat(32)

  it("round-trips and rejects tampering or the wrong key", async () => {
    const signed = await signValue(secret, "session-id")
    expect(await verifySignedValue(secret, signed)).toBe("session-id")
    expect(await verifySignedValue(secret, signed.replace("session-id", "other-id"))).toBeNull()
    expect(await verifySignedValue("k".repeat(32), signed)).toBeNull()
    expect(await verifySignedValue(secret, "no-signature")).toBeNull()
  })

  it("hashes to 64 hex chars", async () => {
    expect(await sha256Hex("sdt_x")).toMatch(/^[0-9a-f]{64}$/)
  })
})
