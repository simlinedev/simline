import { describe, expect, it } from "vitest"
import { signValue } from "../auth/crypto.js"
import { signUnsubscribeToken, verifyUnsubscribeToken } from "./token.js"

const SECRET = "test-notifications-secret-0123456789abcdef"

describe("unsubscribe tokens", () => {
  it("round-trip a user and a category, URL-safe", async () => {
    const token = await signUnsubscribeToken(SECRET, "usr_Ab3-x_9", "phone_alerts")
    expect(token).toMatch(/^usr_Ab3-x_9\.phone_alerts\.[A-Za-z0-9_-]+$/)
    expect(encodeURIComponent(token)).toBe(token)
    expect(await verifyUnsubscribeToken(SECRET, token)).toEqual({ userId: "usr_Ab3-x_9", scope: "phone_alerts" })
    expect(await verifyUnsubscribeToken(SECRET, await signUnsubscribeToken(SECRET, "usr_1", "all"))).toEqual({ userId: "usr_1", scope: "all" })
  })

  it("reject another user, another category, another secret, garbage", async () => {
    const token = await signUnsubscribeToken(SECRET, "usr_1", "usage")
    const [, , sig] = token.split(".")
    expect(await verifyUnsubscribeToken(SECRET, `usr_2.usage.${sig}`)).toBeNull()
    expect(await verifyUnsubscribeToken(SECRET, `usr_1.all.${sig}`)).toBeNull()
    expect(await verifyUnsubscribeToken("another-secret-0123456789abcdef-0123", token)).toBeNull()
    expect(await verifyUnsubscribeToken(SECRET, "usr_1.marketing.abc")).toBeNull()
    expect(await verifyUnsubscribeToken(SECRET, "")).toBeNull()
    expect(await verifyUnsubscribeToken(SECRET, `${token}.x`)).toBeNull()
  })

  it("are not interchangeable with session-style signed values", async () => {
    // Same secret, same value, but the session signer uses the raw secret as the key.
    expect(await verifyUnsubscribeToken(SECRET, await signValue(SECRET, "usr_1.usage"))).toBeNull()
  })
})
