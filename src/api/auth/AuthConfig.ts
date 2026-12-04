import { Context, Effect, Layer } from "effect"
import type { Env } from "../env.js"
import { ConfigMissing } from "./errors.js"

/** Non-secret settings plus the session HMAC key, read once per request from `env`. */
export class AuthConfig extends Context.Service<
  AuthConfig,
  {
    /** `ENVIRONMENT === "development"`: enables the dev pairing code / device token. */
    readonly isDevelopment: boolean
    /** Origin of this API; falls back to the request's origin. */
    readonly apiOrigin: string | undefined
    /** URL the browser lands on after signing in. */
    readonly appUrl: string
    /** Origins allowed to make credentialed cross-origin calls (the dashboard). */
    readonly allowedOrigins: ReadonlyArray<string>
    /** `PAIRING_QR === "server"`: pairing QR codes name this server (`simline://pair?…`). */
    readonly pairingQrWithServer: boolean
    readonly sessionSecret: Effect.Effect<string, ConfigMissing>
  }
>()("simline/api/auth/AuthConfig") {
  static readonly layer = (env: Env) => {
    const appUrl = env.APP_ORIGIN ?? "https://app.simline.dev"
    const secret = env.SESSION_SECRET
    return Layer.succeed(
      AuthConfig,
      AuthConfig.of({
        isDevelopment: env.ENVIRONMENT === "development",
        apiOrigin: env.API_ORIGIN,
        appUrl,
        allowedOrigins: [new URL(appUrl).origin],
        pairingQrWithServer: env.PAIRING_QR === "server",
        // Fail closed: without a strong key we cannot sign or verify sessions.
        sessionSecret:
          secret && secret.length >= 32 ? Effect.succeed(secret) : Effect.fail(new ConfigMissing({ name: "SESSION_SECRET" }))
      })
    )
  }
}

/** Calls into a device's `DeviceSession` Durable Object (internal `https://device/*` routes). */
export class DeviceSockets extends Context.Service<
  DeviceSockets,
  {
    /** Drops the live WebSocket after unpairing. */
    disconnect(deviceId: string): Effect.Effect<void>
    /** Hands the DO the phone's FCM registration token (null clears it). */
    setFcmToken(deviceId: string, fcmToken: string | null): Effect.Effect<void>
  }
>()("simline/api/auth/DeviceSockets") {
  /**
   * Both calls are best effort and only logged on failure: D1 stays the source of truth.
   * - `PUT /fcm-token` `{ fcmToken }` is served by the DeviceSession.
   * - `POST /disconnect` is not served yet (404, ignored). Until it is, an unpaired phone
   *   keeps its current socket until it reconnects, and then gets 401 because the token
   *   is already revoked.
   */
  static readonly layer = (namespace: DurableObjectNamespace) => {
    const call = (deviceId: string, path: string, init: RequestInit) =>
      Effect.tryPromise(() => namespace.get(namespace.idFromName(deviceId)).fetch(`https://device${path}`, init)).pipe(
        Effect.flatMap((res) =>
          res.ok || res.status === 404
            ? Effect.void
            : Effect.sync(() => console.warn("device DO call failed", path, res.status))
        ),
        Effect.catch((e) => Effect.sync(() => console.warn("device DO call failed", path, String(e))))
      )
    return Layer.succeed(
      DeviceSockets,
      DeviceSockets.of({
        disconnect: (deviceId) => call(deviceId, "/disconnect", { method: "POST", body: JSON.stringify({ reason: "unpaired" }) }),
        setFcmToken: (deviceId, fcmToken) =>
          call(deviceId, "/fcm-token", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ fcmToken })
          })
      })
    )
  }

  static readonly layerMemory = (calls: Array<string>) =>
    Layer.succeed(
      DeviceSockets,
      DeviceSockets.of({
        disconnect: (id) => Effect.sync(() => void calls.push(`disconnect:${id}`)),
        setFcmToken: (id, token) => Effect.sync(() => void calls.push(`fcm:${id}:${token}`))
      })
    )
}
