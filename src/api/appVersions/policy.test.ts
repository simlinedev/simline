import { describe, expect, it } from "vitest"
import { DEFAULT_APP_VERSION_POLICY, deviceUpdateStatus, parseAppVersionPolicy } from "./policy.js"

describe("APP_VERSION_POLICY", () => {
  it("unset or blank: the defaults, which enforce no minimum", () => {
    expect(parseAppVersionPolicy(undefined)).toEqual(DEFAULT_APP_VERSION_POLICY)
    expect(parseAppVersionPolicy("  ")).toEqual(DEFAULT_APP_VERSION_POLICY)
    expect(DEFAULT_APP_VERSION_POLICY.android.minSupportedVersionCode).toBe(0)
    expect(DEFAULT_APP_VERSION_POLICY.macos.minSupportedVersionCode).toBe(0)
  })

  it("merges a partial object (Wrangler JSON var) or JSON string over the defaults", () => {
    const fromObject = parseAppVersionPolicy({ android: { minSupportedVersionCode: 202 } })
    expect(fromObject.android).toEqual({ ...DEFAULT_APP_VERSION_POLICY.android, minSupportedVersionCode: 202 })
    expect(fromObject.macos).toEqual(DEFAULT_APP_VERSION_POLICY.macos)
    const fromString = parseAppVersionPolicy('{"macos":{"latestVersionCode":101,"message":"New: iMessage reactions"}}')
    expect(fromString.macos).toMatchObject({ latestVersionCode: 101, recommendedVersionCode: 101, message: "New: iMessage reactions" })
    // A new Mac release gets an update command pinned to it (npx reuses what a URL gave it before).
    expect(fromString.macos.updateCommand).toBe("npx @simline/mac@0.1.1 install")
    expect(parseAppVersionPolicy({ macos: { latestVersionCode: 102, updateCommand: "custom" } }).macos.updateCommand).toBe("custom")
  })

  it("keeps an explicit recommendedVersionCode below latest", () => {
    const policy = parseAppVersionPolicy({ android: { latestVersionCode: 204, recommendedVersionCode: 203 } })
    expect(policy.android).toMatchObject({ latestVersionCode: 204, recommendedVersionCode: 203 })
  })

  it("an invalid value is logged and ignored, so a typo can't lock phones out", () => {
    const warnings: Array<string> = []
    const warn = (m: string) => void warnings.push(m)
    expect(parseAppVersionPolicy("{not json", warn)).toEqual(DEFAULT_APP_VERSION_POLICY)
    expect(parseAppVersionPolicy({ android: { minSupportedVersionCode: "202" } }, warn)).toEqual(DEFAULT_APP_VERSION_POLICY)
    expect(parseAppVersionPolicy("[1]", warn)).toEqual(DEFAULT_APP_VERSION_POLICY)
    expect(warnings).toHaveLength(3)
  })

  it("device update status per platform", () => {
    const policy = parseAppVersionPolicy({ android: { minSupportedVersionCode: 202 } })
    expect(deviceUpdateStatus(policy, "android", 201)).toBe("update_required")
    expect(deviceUpdateStatus(policy, "android", 202)).toBe("update_available")
    expect(deviceUpdateStatus(policy, "android", 203)).toBe("current")
    expect(deviceUpdateStatus(policy, "macos", 1)).toBe("update_available")
  })
})
