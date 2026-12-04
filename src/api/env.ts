import type { AppVersionPolicyVar } from "./appVersions/policy.js"

export interface Env {
  DEVICE_SESSION: DurableObjectNamespace
  /** "development" enables the dev-only pairing code and send endpoint. */
  ENVIRONMENT?: string
  /**
   * App update policy (`src/appVersions/policy.ts`): a JSON var (object, or a JSON
   * string) `{ android: {...}, macos: {...} }` with latest / recommended / minSupported version
   * codes. Also read by every DeviceSession.
   */
  APP_VERSION_POLICY?: AppVersionPolicyVar

  // ── Auth & pairing (src/api/auth). ──
  DB: D1Database
  /** Public origin of this API, used to build magic links and OAuth redirect URIs. */
  API_ORIGIN?: string
  /** Where the browser lands after signing in (dashboard). */
  APP_ORIGIN?: string
  /**
   * "server": pairing QR codes carry this server's origin, `simline://pair?code=…&server=…`, for
   * an app that pairs with any server (a self-hosted one). Unset: `https://simline.dev/pair/{code}`.
   * See docs/protocol.md "Pairing".
   */
  PAIRING_QR?: string
  /** Secret: HMAC key for session and OAuth-state cookies. */
  SESSION_SECRET?: string
  /** Cloudflare Email Service binding for magic-link emails (preferred); EMAIL_FROM is the sender. */
  EMAIL?: SendEmail
  /** Secret: Resend API key, used only when the EMAIL binding is absent. */
  RESEND_API_KEY?: string
  EMAIL_FROM?: string
  /** Sender of onboarding and lifecycle emails (src/notifications); falls back to EMAIL_FROM. */
  NOTIFY_FROM?: string
  /** Secret: Cloudflare Turnstile secret key for the email sign-in form. */
  TURNSTILE_SECRET_KEY?: string
  /** Turnstile site key the sign-in page uses (`GET /v1/auth/options`); unset = the page's own. */
  TURNSTILE_SITE_KEY?: string
  GOOGLE_CLIENT_ID?: string
  /** Secret. */
  GOOGLE_CLIENT_SECRET?: string
  GITHUB_CLIENT_ID?: string
  /** Secret. */
  GITHUB_CLIENT_SECRET?: string

  // ── REST API v1 (src/api/{http,keys,messages}). ──
  /** Outbound messages per workspace per UTC day (default 10000). */
  MAX_SENDS_PER_DAY?: string

  // ── Webhooks (src/api/webhooks). ──
  /** Producer for webhook delivery attempts (`simline-webhooks`); this Worker consumes it. */
  WEBHOOKS?: Queue<import("./webhooks/WebhookRuntime.js").WebhookJob>

  /**
   * Secret (16+ chars): encrypts workspace secrets at rest, such as Telegram bot tokens
   * (AES-GCM, a key derived per workspace and purpose). Unset = Telegram bots can't be connected.
   */
  SECRETS_KEY?: string
  /** development / test only: a fake Telegram Bot API server instead of https://api.telegram.org. */
  TELEGRAM_API_BASE?: string

  // ── First-run setup (src/auth/setup.ts). ──
  /**
   * Secret (24+ chars): while no account exists, `GET /setup?token=…` creates the owner account
   * for `OWNER_EMAIL` (or the address typed on that page) and signs it in. Ignored afterwards.
   */
  SETUP_TOKEN?: string
  /** The owner account's email for first-run setup (optional; asked on the setup page otherwise). */
  OWNER_EMAIL?: string
}
