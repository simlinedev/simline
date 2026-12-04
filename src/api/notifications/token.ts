/**
 * Unsubscribe tokens: `<userId>.<category>.<HMAC-SHA256>` in base64url, so a link in an email
 * can turn off one category (or all of them) for one person without signing in. The key is
 * derived from the session secret with a fixed label, so a token is never valid as anything
 * else (and a session cookie is never a valid token). Tokens don't expire: an unsubscribe link
 * has to keep working in an old email.
 */
import { hmacSign, timingSafeEqual } from "../auth/crypto.js"
import { CATEGORIES, type Category } from "./preferences.js"

export type UnsubscribeScope = Category | "all"

const KEY_LABEL = "simline/unsubscribe/v1"

const isScope = (s: string): s is UnsubscribeScope => s === "all" || (CATEGORIES as ReadonlyArray<string>).includes(s)

const signingKey = (secret: string) => hmacSign(secret, KEY_LABEL)

export const signUnsubscribeToken = async (secret: string, userId: string, scope: UnsubscribeScope): Promise<string> => {
  const value = `${userId}.${scope}`
  return `${value}.${await hmacSign(await signingKey(secret), value)}`
}

/** The token's user and scope, or null when it is malformed or the signature is wrong. */
export const verifyUnsubscribeToken = async (
  secret: string,
  token: string
): Promise<{ readonly userId: string; readonly scope: UnsubscribeScope } | null> => {
  const parts = token.split(".")
  if (parts.length !== 3) return null
  const [userId = "", scope = "", signature = ""] = parts
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(userId) || !isScope(scope)) return null
  const expected = await hmacSign(await signingKey(secret), `${userId}.${scope}`)
  return timingSafeEqual(expected, signature) ? { userId, scope } : null
}
