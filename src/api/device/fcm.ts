import { Context, Data, Effect, Schema } from "effect"

/**
 * FCM HTTP v1 wake-up, without the Firebase SDK: a Google service-account JWT (RS256, signed
 * with WebCrypto) is exchanged for an OAuth access token, which is cached until shortly before
 * it expires. The phone receives a data message `{ "type": "wake" }` (high priority, there is
 * work) or `{ "type": "checkin" }` (normal priority, periodic check-in) and opens
 * its socket. Android 0.2.1 and older ignore any `type` but `wake`.
 */

export type FcmErrorReason =
  | "not_configured"
  | "unregistered"
  | "invalid_argument"
  | "auth"
  | "quota"
  | "unavailable"
  | "network"

export class FcmError extends Data.TaggedError("FcmError")<{
  readonly reason: FcmErrorReason
  readonly status?: number
  readonly detail: string
}> {}

/** `wake`: high priority, there is work. `checkin`: normal priority, nothing waiting. */
export type FcmPushKind = "wake" | "checkin"

export class Fcm extends Context.Service<
  Fcm,
  {
    /**
     * Send a data message to one registration token: by default a high-priority
     * `{ type: "wake" }`; with `kind: "checkin"` a normal-priority `{ type: "checkin" }`.
     */
    readonly wake: (token: string, options?: { readonly kind?: FcmPushKind }) => Effect.Effect<void, FcmError>
  }
>()("simline/device/Fcm") {}

export const ServiceAccount = Schema.Struct({
  project_id: Schema.String,
  client_email: Schema.String,
  private_key: Schema.String,
  token_uri: Schema.optionalKey(Schema.String)
})
export type ServiceAccount = typeof ServiceAccount.Type

const decodeServiceAccount = Schema.decodeUnknownEffect(Schema.fromJsonString(ServiceAccount))

const TokenResponse = Schema.Struct({ access_token: Schema.String, expires_in: Schema.Number })
const decodeTokenResponse = Schema.decodeUnknownEffect(TokenResponse)

const FcmErrorBody = Schema.Struct({
  error: Schema.Struct({
    status: Schema.optionalKey(Schema.String),
    message: Schema.optionalKey(Schema.String),
    details: Schema.optionalKey(Schema.Array(Schema.Struct({ errorCode: Schema.optionalKey(Schema.String) })))
  })
})
const decodeFcmErrorBody = Schema.decodeUnknownOption(FcmErrorBody)

export const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging"
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token"
export const FCM_API_BASE = "https://fcm.googleapis.com"
/** How long FCM keeps trying to deliver a wake before dropping it. */
const WAKE_TTL_SECONDS = 300
/** A check-in that can't be delivered within this long is pointless: the next one follows. */
const CHECKIN_TTL_SECONDS = 900

/** The FCM v1 `message` for a push of `kind`. Exported for tests. */
export const pushMessage = (token: string, kind: FcmPushKind = "wake") =>
  kind === "wake"
    ? { token, data: { type: "wake" }, android: { priority: "HIGH", ttl: `${WAKE_TTL_SECONDS}s` } }
    : {
        token,
        data: { type: "checkin" },
        // Collapsed: a phone that was offline gets at most one queued check-in.
        android: { priority: "NORMAL", ttl: `${CHECKIN_TTL_SECONDS}s`, collapse_key: "checkin" }
      }

export interface FcmHttpOptions {
  readonly serviceAccount: ServiceAccount
  readonly fetch?: typeof fetch
  /** Seconds since epoch. */
  readonly now?: () => number
  /** Overrides for tests / emulators. */
  readonly tokenUrl?: string
  readonly apiBase?: string
}

/** The real FCM HTTP v1 client. One instance per DO keeps its access token cached. */
export const makeFcmHttpV1 = (options: FcmHttpOptions): Fcm["Service"] => {
  const doFetch = options.fetch ?? ((input, init) => fetch(input, init))
  const now = options.now ?? (() => Math.floor(Date.now() / 1000))
  const sa = options.serviceAccount
  const tokenUrl = options.tokenUrl ?? sa.token_uri ?? GOOGLE_TOKEN_URL
  const apiBase = options.apiBase ?? FCM_API_BASE
  let cached: { readonly token: string; readonly expiresAt: number } | null = null

  const request = (url: string, init: RequestInit) =>
    Effect.tryPromise({
      try: () => doFetch(url, init),
      catch: (e) => new FcmError({ reason: "network", detail: String(e) })
    })

  const accessToken = Effect.gen(function* () {
    const iat = now()
    if (cached && cached.expiresAt - 60 > iat) return cached.token
    const assertion = yield* signServiceAccountJwt(sa, iat, tokenUrl)
    const response = yield* request(tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString()
    })
    const text = yield* Effect.promise(() => response.text())
    if (!response.ok) {
      return yield* new FcmError({
        reason: response.status >= 500 ? "unavailable" : "auth",
        status: response.status,
        detail: `token exchange failed: ${text.slice(0, 300)}`
      })
    }
    const body = yield* decodeTokenResponse(safeJson(text)).pipe(
      Effect.mapError(() => new FcmError({ reason: "auth", detail: "unexpected token response" }))
    )
    cached = { token: body.access_token, expiresAt: iat + body.expires_in }
    return body.access_token
  })

  const wake = (token: string, options?: { readonly kind?: FcmPushKind }) =>
    Effect.gen(function* () {
      const bearer = yield* accessToken
      const response = yield* request(`${apiBase}/v1/projects/${encodeURIComponent(sa.project_id)}/messages:send`, {
        method: "POST",
        headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
        body: JSON.stringify({ message: pushMessage(token, options?.kind) })
      })
      if (response.ok) return
      const text = yield* Effect.promise(() => response.text())
      if (response.status === 401 || response.status === 403) cached = null
      return yield* new FcmError({ reason: classify(response.status, text), status: response.status, detail: text.slice(0, 300) })
    })

  return { wake }
}

/** Used when no service account is configured (local dev): every wake is reported as skipped. */
export const fcmNotConfigured: Fcm["Service"] = {
  wake: () => Effect.fail(new FcmError({ reason: "not_configured", detail: "FCM_SERVICE_ACCOUNT is not set" }))
}

/** Build the Fcm service from the `FCM_SERVICE_ACCOUNT` secret (service-account JSON). */
export const fcmFromSecret = (secret: string | undefined, overrides: Omit<FcmHttpOptions, "serviceAccount"> = {}) =>
  secret
    ? decodeServiceAccount(secret).pipe(
        Effect.map((serviceAccount) => makeFcmHttpV1({ ...overrides, serviceAccount })),
        Effect.catch(() =>
          Effect.succeed<Fcm["Service"]>({
            wake: () => Effect.fail(new FcmError({ reason: "not_configured", detail: "FCM_SERVICE_ACCOUNT is not valid JSON" }))
          })
        )
      )
    : Effect.succeed(fcmNotConfigured)

const classify = (status: number, text: string): FcmErrorReason => {
  const body = decodeFcmErrorBody(safeJson(text))
  const codes = body._tag === "Some" ? (body.value.error.details ?? []).map((d) => d.errorCode) : []
  if (codes.includes("UNREGISTERED") || status === 404) return "unregistered"
  if (codes.includes("QUOTA_EXCEEDED") || status === 429) return "quota"
  if (status === 401 || status === 403 || codes.includes("THIRD_PARTY_AUTH_ERROR") || codes.includes("SENDER_ID_MISMATCH")) {
    return "auth"
  }
  if (status >= 500 || codes.includes("UNAVAILABLE") || codes.includes("INTERNAL")) return "unavailable"
  return "invalid_argument"
}

const safeJson = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

// ── JWT (RS256 via WebCrypto) ───────────────────────────────────────────────

export const signServiceAccountJwt = (sa: ServiceAccount, iat: number, audience: string = GOOGLE_TOKEN_URL) =>
  Effect.tryPromise({
    try: async () => {
      const header = base64UrlJson({ alg: "RS256", typ: "JWT" })
      const claims = base64UrlJson({ iss: sa.client_email, scope: FCM_SCOPE, aud: audience, iat, exp: iat + 3600 })
      const signingInput = `${header}.${claims}`
      const key = await crypto.subtle.importKey(
        "pkcs8",
        pemToDer(sa.private_key),
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["sign"]
      )
      const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(signingInput))
      return `${signingInput}.${base64Url(new Uint8Array(signature))}`
    },
    catch: (e) => new FcmError({ reason: "auth", detail: `could not sign service-account JWT: ${String(e)}` })
  })

const pemToDer = (pem: string): ArrayBuffer => {
  const b64 = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "").replace(/\s+/g, "")
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes.buffer
}

const base64Url = (bytes: Uint8Array): string => {
  let bin = ""
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

const base64UrlJson = (value: unknown) => base64Url(new TextEncoder().encode(JSON.stringify(value)))
