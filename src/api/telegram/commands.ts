/**
 * Bot commands and button payloads. Pure parsing; `webhook.ts` acts on them.
 *
 * In groups Telegram appends the bot's username (`/status@SimlineBakeryBot`); a command
 * addressed to another bot is not ours.
 */

export type Command =
  | { readonly name: "start"; readonly code: string | null }
  | { readonly name: "link"; readonly code: string | null }
  | { readonly name: "send"; readonly args: string }
  | { readonly name: "status" }
  | { readonly name: "help" }
  | { readonly name: "unlink" }
  | { readonly name: "unknown"; readonly command: string }

/** One-time link codes (`?start=` payloads allow 1–64 of A–Z a–z 0–9 _ -). */
export const LINK_CODE_PATTERN = /^[A-Za-z0-9_-]{16,64}$/

/** The command in `text`, or null when it isn't a command for this bot. */
export const parseCommand = (text: string, botUsername: string): Command | null => {
  const trimmed = text.trim()
  const m = /^\/([A-Za-z0-9_]{1,32})(?:@([A-Za-z0-9_]{3,64}))?(?:\s+([\s\S]*))?$/.exec(trimmed)
  if (!m) return null
  const [, rawName = "", addressee, rest = ""] = m
  if (addressee !== undefined && addressee.toLowerCase() !== botUsername.toLowerCase()) return null
  const args = rest.trim()
  const code = args === "" ? null : (args.split(/\s+/)[0] ?? null)
  switch (rawName.toLowerCase()) {
    case "start":
      return { name: "start", code }
    case "link":
      return { name: "link", code }
    case "send":
      return { name: "send", args }
    case "status":
      return { name: "status" }
    case "help":
      return { name: "help" }
    case "unlink":
      return { name: "unlink" }
    default:
      return { name: "unknown", command: rawName }
  }
}

export type SendArgs = { readonly ok: true; readonly to: string; readonly body: string } | { readonly ok: false; readonly error: string }

const SEND_USAGE = "Use /send +15555550142 your message"

/**
 * `/send +E164 text`. The number is the first word: it may contain dashes, dots or brackets
 * (`+1-555-555-0142`) but no spaces, so a text starting with digits stays unambiguous.
 */
export const parseSendArgs = (args: string): SendArgs => {
  const m = /^(\S+)(?:\s+([\s\S]+))?$/.exec(args.trim())
  if (!m) return { ok: false, error: SEND_USAGE }
  const raw = m[1] ?? ""
  const to = raw.replace(/[().-]/g, "")
  const body = (m[2] ?? "").trim()
  if (!/^\+[1-9]\d{6,14}$/.test(to)) {
    return { ok: false, error: `${raw} isn't a phone number with its country code (no spaces). ${SEND_USAGE}` }
  }
  if (body === "") return { ok: false, error: SEND_USAGE }
  return { ok: true, to, body }
}

// ── Inline button payloads (callback_data, ≤ 64 bytes) ───────────────────────

export type Callback = { readonly kind: "approval"; readonly decision: "approve" | "deny"; readonly approvalId: string }

export const approveData = (approvalId: string) => `apr:a:${approvalId}`
export const denyData = (approvalId: string) => `apr:d:${approvalId}`

export const parseCallback = (data: string): Callback | null => {
  const m = /^apr:([ad]):(apr_[A-Za-z0-9_-]{1,56})$/.exec(data)
  if (!m) return null
  return { kind: "approval", decision: m[1] === "a" ? "approve" : "deny", approvalId: m[2] ?? "" }
}
