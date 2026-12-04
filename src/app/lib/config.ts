/** The API is served from the same origin as the dashboard. */
export const API_BASE_URL: string = import.meta.env.VITE_API_BASE_URL ?? ""

/** Cloudflare's always-pass test key; the fake Turnstile in `wrangler dev` accepts its token. */
export const TURNSTILE_TEST_SITE_KEY = "1x00000000000000000000AA"

/** Built-in Turnstile site key: none (the server's `TURNSTILE_SITE_KEY` is used when set). */
export const TURNSTILE_SITE_KEY: string | null = import.meta.env.VITE_TURNSTILE_SITE_KEY ?? (import.meta.env.DEV ? TURNSTILE_TEST_SITE_KEY : null)

/** The Simline Android app for this server: the Community build from GitHub Releases. */
export const ANDROID_APP_URL = "https://github.com/simlinedev/android/releases/latest"

/** Where `ANDROID_APP_URL` points, in words. */
export const ANDROID_APP_SOURCE = "GitHub"

/** This server, for Simline for Mac (`--api`). */
const serverUrl = () => (API_BASE_URL || window.location.origin).replace(/\/+$/, "")

/** Simline for Mac on npm. */
export const MAC_PACKAGE = "@simline/mac"

/** Pairs Simline for Mac with a code, against this server. */
export const macPairCommand = (code: string) => `npx ${MAC_PACKAGE}@latest pair ${code} --api ${serverUrl()}`

/** Updates Simline for Mac. */
export const macUpdateCommand = (latestVersionName?: string) => `npx ${MAC_PACKAGE}@${latestVersionName ?? "latest"} install`
