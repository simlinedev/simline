import {
  AppVersionPolicy,
  type DevicePlatform,
  type PlatformVersionPolicy,
  updateStatusOf,
  type UpdateStatus,
  versionNameOf
} from "../../protocol/index.js"
import { Context, Layer, Schema } from "effect"

/**
 * App update policy: per platform, the newest release, the version below which the
 * app shows "Update available", and the minimum supported version below which the server refuses
 * it (`updateRequired` + close 4003, no sends, "Update required" in the dashboard).
 *
 * Stored as the Worker var `APP_VERSION_POLICY` (JSON, `wrangler.jsonc`), read by the Worker and
 * by every `DeviceSession`, so changing it is a config deploy, never an app release. Each
 * platform's object may list only the fields it changes; the rest come from
 * {@link DEFAULT_APP_VERSION_POLICY}. An invalid value is logged and ignored (the defaults,
 * which enforce no minimum, apply), so a typo can't lock every phone out.
 *
 */
/**
 * Simline for Mac is on npm as `@simline/mac`. The update command names the version so it's
 * exact: npx can keep using a copy it already downloaded.
 */
export const macUpdateCommand = (latestVersionCode: number): string =>
  `npx @simline/mac@${versionNameOf(latestVersionCode)} install`

export const DEFAULT_APP_VERSION_POLICY: AppVersionPolicy = {
  android: {
    latestVersionCode: 203,
    recommendedVersionCode: 203,
    minSupportedVersionCode: 0,
    updateUrl: "https://github.com/simlinedev/android/releases/latest",
    fallbackUrl: "https://github.com/simlinedev/android/releases/latest"
  },
  macos: {
    latestVersionCode: 100,
    recommendedVersionCode: 100,
    minSupportedVersionCode: 0,
    updateUrl: "https://simline.dev/docs/guides/iphone/",
    updateCommand: macUpdateCommand(100)
  }
}

/** No prompts and no minimum: what a DeviceMachine uses when it is given no policy (tests). */
export const NEUTRAL_APP_VERSION_POLICY: AppVersionPolicy = {
  android: { ...DEFAULT_APP_VERSION_POLICY.android, latestVersionCode: 0, recommendedVersionCode: 0, minSupportedVersionCode: 0 },
  macos: { ...DEFAULT_APP_VERSION_POLICY.macos, latestVersionCode: 0, recommendedVersionCode: 0, minSupportedVersionCode: 0 }
}

const decodePolicy = Schema.decodeUnknownSync(AppVersionPolicy)

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

/** `APP_VERSION_POLICY` as Wrangler delivers it: an object (JSON var) or a JSON string. */
export type AppVersionPolicyVar = string | Readonly<Record<string, unknown>>

/**
 * Parses `APP_VERSION_POLICY`. Unset or blank = the defaults. `recommendedVersionCode` defaults
 * to `latestVersionCode` when a platform sets `latestVersionCode` alone.
 */
export const parseAppVersionPolicy = (
  raw: AppVersionPolicyVar | undefined,
  warn: (message: string) => void = (m) => console.warn(m)
): AppVersionPolicy => {
  if (raw === undefined || (typeof raw === "string" && raw.trim() === "")) return DEFAULT_APP_VERSION_POLICY
  try {
    const json: unknown = typeof raw === "string" ? JSON.parse(raw) : raw
    if (!isRecord(json)) throw new Error("not an object")
    const merged: Record<string, unknown> = {}
    for (const platform of ["android", "macos"] as const) {
      const override = json[platform]
      if (override !== undefined && !isRecord(override)) throw new Error(`${platform} is not an object`)
      const base = DEFAULT_APP_VERSION_POLICY[platform]
      merged[platform] = {
        ...base,
        ...(override && "latestVersionCode" in override && !("recommendedVersionCode" in override)
          ? { recommendedVersionCode: override.latestVersionCode }
          : {}),
        // A new macOS release without its own `updateCommand` gets the matching one.
        ...(platform === "macos" && override && typeof override.latestVersionCode === "number" && !("updateCommand" in override)
          ? { updateCommand: macUpdateCommand(override.latestVersionCode) }
          : {}),
        ...override
      }
    }
    return decodePolicy(merged)
  } catch (e) {
    warn(`APP_VERSION_POLICY is invalid; using the defaults (no minimum version): ${String(e)}`)
    return DEFAULT_APP_VERSION_POLICY
  }
}

/** Cached per isolate: the var only changes with a deploy. */
let cached: { readonly raw: AppVersionPolicyVar | undefined; readonly policy: AppVersionPolicy } | null = null
export const appVersionPolicy = (raw: AppVersionPolicyVar | undefined): AppVersionPolicy => {
  if (cached === null || cached.raw !== raw) cached = { raw, policy: parseAppVersionPolicy(raw) }
  return cached.policy
}

export const platformPolicy = (policy: AppVersionPolicy, platform: DevicePlatform): PlatformVersionPolicy => policy[platform]

/** A device's update status from the version code of its last `hello` (or pairing). */
export const deviceUpdateStatus = (policy: AppVersionPolicy, platform: DevicePlatform, appVersionCode: number): UpdateStatus =>
  updateStatusOf(policy[platform], appVersionCode)

/** The parsed policy as a service, for routes that report devices' update status. */
export class AppVersions extends Context.Service<AppVersions, { readonly policy: AppVersionPolicy }>()("simline/api/AppVersions") {
  static readonly layer = (raw: AppVersionPolicyVar | undefined) => Layer.succeed(AppVersions, AppVersions.of({ policy: appVersionPolicy(raw) }))
}
