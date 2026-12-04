/**
 * Small WebCrypto helpers. Every secret handed to a client (session, magic link, device
 * token) is 32 random bytes; the database only ever sees its SHA-256 digest.
 */

const encoder = new TextEncoder()

const toHex = (bytes: ArrayBuffer): string =>
  Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("")

const toBase64Url = (bytes: Uint8Array): string => {
  let binary = ""
  for (const b of bytes) binary += String.fromCharCode(b)
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

/** URL-safe random string with `byteLength` bytes of entropy. */
export const randomToken = (byteLength = 32): string => toBase64Url(crypto.getRandomValues(new Uint8Array(byteLength)))

/** Prefixed random id, e.g. `dev_3k9…`. */
export const newId = (prefix: string): string => `${prefix}_${randomToken(16)}`

export const sha256Hex = async (value: string): Promise<string> =>
  toHex(await crypto.subtle.digest("SHA-256", encoder.encode(value)))

/** base64url(SHA-256(value)), e.g. a PKCE S256 code challenge. */
export const sha256Base64Url = async (value: string): Promise<string> =>
  toBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))))

const hmacKey = (secret: string, usage: "sign" | "verify") =>
  crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [usage])

export const hmacSign = async (secret: string, value: string): Promise<string> =>
  toBase64Url(new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(secret, "sign"), encoder.encode(value))))

/** Constant-time comparison of two strings of possibly different length. */
export const timingSafeEqual = (a: string, b: string): boolean => {
  const ab = encoder.encode(a)
  const bb = encoder.encode(b)
  let diff = ab.length ^ bb.length
  for (let i = 0; i < Math.max(ab.length, bb.length); i++) diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0)
  return diff === 0
}

/** `value.signature`, where signature = HMAC-SHA256(secret, value). */
export const signValue = async (secret: string, value: string): Promise<string> =>
  `${value}.${await hmacSign(secret, value)}`

/** Returns the value of a `value.signature` string, or null when the signature is wrong. */
export const verifySignedValue = async (secret: string, signed: string): Promise<string | null> => {
  const dot = signed.lastIndexOf(".")
  if (dot <= 0) return null
  const value = signed.slice(0, dot)
  const expected = await hmacSign(secret, value)
  return timingSafeEqual(expected, signed.slice(dot + 1)) ? value : null
}

/**
 * Pairing-code alphabet: the protocol's `[A-HJ-NP-Z2-9]` minus `L`, so no I/L/1 or O/0
 * confusion when a code is read aloud or typed.
 */
export const PAIRING_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"
export const PAIRING_CODE_LENGTH = 6

/** Uniformly random code (rejection sampling, no modulo bias). */
export const generatePairingCode = (): string => {
  const n = PAIRING_ALPHABET.length
  const limit = 256 - (256 % n)
  let code = ""
  while (code.length < PAIRING_CODE_LENGTH) {
    for (const b of crypto.getRandomValues(new Uint8Array(16))) {
      if (b < limit && code.length < PAIRING_CODE_LENGTH) code += PAIRING_ALPHABET[b % n]
    }
  }
  return code
}
