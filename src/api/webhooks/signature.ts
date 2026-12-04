/**
 * `Simline-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, t + "." + body)>`.
 *
 * The HMAC key is the whole secret string (`whsec_…`, UTF-8). While a rotated-out secret is
 * still in its grace period the header carries one `v1=` per secret, newest first; a receiver
 * accepts the request if any of them matches its secret.
 */
import { randomToken, timingSafeEqual } from "../auth/crypto.js"
import { WEBHOOK_SECRET_PREFIX } from "./model.js"

const encoder = new TextEncoder()

export const newWebhookSecret = (): string => `${WEBHOOK_SECRET_PREFIX}${randomToken(32)}`

export const hmacSha256Hex = async (secret: string, value: string): Promise<string> => {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(value))
  return Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, "0")).join("")
}

/** The `Simline-Signature` header value for `body` sent at `timestampSeconds`. */
export const signatureHeader = async (
  secrets: ReadonlyArray<string>,
  timestampSeconds: number,
  body: string
): Promise<string> => {
  const signed = `${timestampSeconds}.${body}`
  const macs = await Promise.all(secrets.map((secret) => hmacSha256Hex(secret, signed)))
  return [`t=${timestampSeconds}`, ...macs.map((mac) => `v1=${mac}`)].join(",")
}

/**
 * Receiver-side check (also what the README snippets do): a `v1` matches and `t` is within
 * `toleranceSeconds` of `nowSeconds` (replay protection).
 */
export const verifySignature = async (
  secret: string,
  header: string,
  body: string,
  nowSeconds: number,
  toleranceSeconds = 300
): Promise<boolean> => {
  let t: number | null = null
  const v1: Array<string> = []
  for (const part of header.split(",")) {
    const eq = part.indexOf("=")
    const key = part.slice(0, eq).trim()
    const value = part.slice(eq + 1).trim()
    if (key === "t" && /^\d+$/.test(value)) t = Number(value)
    else if (key === "v1") v1.push(value)
  }
  if (t === null || Math.abs(nowSeconds - t) > toleranceSeconds) return false
  const expected = await hmacSha256Hex(secret, `${t}.${body}`)
  return v1.some((mac) => timingSafeEqual(mac, expected))
}
