/**
 * Workspace secrets at rest (Telegram bot tokens and similar): AES-256-GCM under a key derived
 * with HKDF-SHA256 from a server secret. Each feature passes its own `purpose` (the HKDF salt),
 * so features never share a derived key. The workspace id is both the HKDF `info` and the GCM
 * additional data, so a ciphertext copied to another workspace's row does not decrypt.
 *
 * Format: `v1.<base64url iv (12 bytes)>.<base64url ciphertext+tag>`.
 */

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const VERSION = "v1"

const toBase64Url = (bytes: Uint8Array): string => {
  let binary = ""
  for (const b of bytes) binary += String.fromCharCode(b)
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

const fromBase64Url = (value: string): Uint8Array<ArrayBuffer> => {
  const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"))
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

const deriveKey = async (secret: string, purpose: string, workspaceId: string): Promise<CryptoKey> => {
  const ikm = await crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"])
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: encoder.encode(purpose), info: encoder.encode(`workspace:${workspaceId}`) },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  )
}

/** Encrypts a secret for one workspace under its own HKDF salt (`purpose`). */
export const sealWorkspaceSecret = async (secret: string, purpose: string, workspaceId: string, plaintext: string): Promise<string> => {
  const key = await deriveKey(secret, purpose, workspaceId)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(workspaceId) },
    key,
    encoder.encode(plaintext)
  )
  return `${VERSION}.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(ciphertext))}`
}

/** Decrypts a `sealWorkspaceSecret` value; null if tampered with, or the secret, purpose or workspace differ. */
export const openWorkspaceSecret = async (secret: string, purpose: string, workspaceId: string, stored: string): Promise<string | null> => {
  const [version, iv, ciphertext] = stored.split(".")
  if (version !== VERSION || !iv || !ciphertext) return null
  try {
    const key = await deriveKey(secret, purpose, workspaceId)
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64Url(iv), additionalData: encoder.encode(workspaceId) },
      key,
      fromBase64Url(ciphertext)
    )
    return decoder.decode(plaintext)
  } catch {
    return null
  }
}
