import { pairingLink } from "../../protocol/index.js"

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

/** The Android app's name in the pairing steps. */
export const ANDROID_APP_NAME = "Simline Community"

/** This server, for the Android app and Simline for Mac (`--api`). */
const serverUrl = () => (API_BASE_URL || window.location.origin).replace(/\/+$/, "")

/**
 * What the pairing QR code encodes: `simline://pair?code=…&server=…` with this server's address,
 * so the app knows where to pair (docs/protocol.md "Pairing").
 */
export const pairingQrValue = (code: { readonly code: string; readonly qrPayload: string }): string =>
  pairingLink(code.code, serverUrl())

/** The server address to type in the app next to the code. */
export const pairingServer = (): string | null => serverUrl()

/** Simline for Mac on npm. */
export const MAC_PACKAGE = "@simline/mac"

/** Pairs Simline for Mac with a code, against this server. */
export const macPairCommand = (code: string) => `npx ${MAC_PACKAGE}@latest pair ${code} --api ${serverUrl()}`

/** Updates Simline for Mac. */
export const macUpdateCommand = (latestVersionName?: string) => `npx ${MAC_PACKAGE}@${latestVersionName ?? "latest"} install`
