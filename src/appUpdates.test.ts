import { describe, expect, it } from "vitest"
import { ANDROID_RELEASES_URL, withAndroidReleases } from "./appUpdates.js"

const releases = { updateUrl: ANDROID_RELEASES_URL, fallbackUrl: ANDROID_RELEASES_URL }

describe("Android update links", () => {
  it("point to the Community app's releases by default", () => {
    expect(withAndroidReleases(undefined)).toEqual({ android: releases })
    expect(withAndroidReleases(" ")).toEqual({ android: releases })
  })

  it("keep the rest of APP_VERSION_POLICY, as an object or a JSON string", () => {
    expect(withAndroidReleases({ android: { minSupportedVersionCode: 202 }, macos: { latestVersionCode: 101 } })).toEqual({
      android: { ...releases, minSupportedVersionCode: 202 },
      macos: { latestVersionCode: 101 }
    })
    expect(withAndroidReleases(JSON.stringify({ android: { latestVersionCode: 300 } }))).toEqual({ android: { ...releases, latestVersionCode: 300 } })
  })

  it("leave links the policy names, and invalid values, alone", () => {
    expect(withAndroidReleases({ android: { fallbackUrl: "https://sms.example.com/app.apk" } })).toEqual({
      android: { updateUrl: ANDROID_RELEASES_URL, fallbackUrl: "https://sms.example.com/app.apk" }
    })
    expect(withAndroidReleases("{not json")).toBe("{not json")
    expect(withAndroidReleases({ android: "x" })).toEqual({ android: "x" })
  })
})
