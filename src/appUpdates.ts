/**
 * Where a Simline server sends Android phones for app updates. The Community app comes from
 * GitHub Releases, not an app store, so its update links point there unless `APP_VERSION_POLICY`
 * names others (`android.updateUrl` / `android.fallbackUrl`). Version numbers and the minimum
 * supported version still come from `APP_VERSION_POLICY` and its defaults.
 */
export const ANDROID_RELEASES_URL = "https://github.com/simlinedev/android/releases/latest"

type PolicyVar = string | Readonly<Record<string, unknown>>

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * `APP_VERSION_POLICY` with the Android update links defaulting to the Community app's releases.
 * A value that isn't a JSON object is passed on as it is (the API logs it and uses its defaults).
 */
export const withAndroidReleases = (raw: PolicyVar | undefined): PolicyVar => {
  let policy: unknown
  try {
    policy = raw === undefined || (typeof raw === "string" && raw.trim() === "") ? {} : typeof raw === "string" ? JSON.parse(raw) : raw
  } catch {
    return raw ?? {}
  }
  if (!isRecord(policy) || (policy["android"] !== undefined && !isRecord(policy["android"]))) return raw ?? {}
  const android = { updateUrl: ANDROID_RELEASES_URL, fallbackUrl: ANDROID_RELEASES_URL, ...(policy["android"] as Record<string, unknown> | undefined) }
  return { ...policy, android }
}
