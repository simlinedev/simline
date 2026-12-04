import { parsePairingLink } from "../../protocol/index.js"
import { describe, expect, it } from "vitest"
import { ANDROID_APP_URL, pairingQrValue, pairingServer } from "./config"

describe("community config", () => {
  it("encodes this server in the pairing QR code, for the Android app", () => {
    const server = window.location.origin
    const value = pairingQrValue({ code: "KQ74XM", qrPayload: "https://simline.dev/pair/KQ74XM" })
    expect(value).toBe(`simline://pair?code=KQ74XM&server=${encodeURIComponent(server)}`)
    expect(parsePairingLink(value)).toEqual({ code: "KQ74XM", server })
    expect(pairingServer()).toBe(server)
  })

  it("sends Android users to the app's GitHub releases, never Google Play", () => {
    expect(ANDROID_APP_URL).toBe("https://github.com/simlinedev/android/releases/latest")
  })
})
