/**
 * What the bot says. Everything goes out with `parse_mode: "HTML"`, so every piece
 * of text that isn't ours (SMS bodies, names, labels) goes through `escapeHtml`. Telegram caps
 * a message at 4096 characters; long SMS bodies are cut to fit with an ellipsis.
 */

export const MAX_MESSAGE_LENGTH = 4096

/** Escapes the three characters Telegram's HTML parse mode treats as markup. */
export const escapeHtml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

const escapedLength = (ch: string) => (ch === "&" ? 5 : ch === "<" || ch === ">" ? 4 : ch.length)

/**
 * Escapes `raw`, cutting it (at a code point, with "…") so the escaped result is at most
 * `budget` characters. Never splits an entity or a surrogate pair.
 */
export const escapeToFit = (raw: string, budget: number): string => {
  const escaped = escapeHtml(raw)
  if (escaped.length <= budget) return escaped
  const room = Math.max(budget - 1, 0)
  let used = 0
  let out = ""
  for (const ch of raw) {
    const n = escapedLength(ch)
    if (used + n > room) break
    used += n
    out += ch
  }
  return `${escapeHtml(out)}…`
}

/** "+1 212 555 0142" for North American numbers; other numbers and names as they are. */
export const formatPhone = (contact: string): string => {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(contact)
  return m ? `+1 ${m[1]} ${m[2]} ${m[3]}` : contact
}

/** "14:32" in the workspace's time zone (UTC if it is unknown). */
export const formatTime = (ms: number, timeZone: string): string => {
  const options: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }
  try {
    return new Intl.DateTimeFormat("en-GB", { ...options, timeZone }).format(ms)
  } catch {
    return `${new Intl.DateTimeFormat("en-GB", { ...options, timeZone: "UTC" }).format(ms)} UTC`
  }
}

/** A SIM as people know it: its label, else its number, else phone name + slot. */
export interface SimInfo {
  readonly label: string | null
  readonly phoneNumber: string | null
  readonly slot: number | null
  readonly deviceName: string | null
}

export const simLabel = (sim: SimInfo): string => {
  if (sim.label) return sim.label
  if (sim.phoneNumber) return formatPhone(sim.phoneNumber)
  const device = sim.deviceName ?? "Phone"
  return sim.slot === null ? device : `${device} · SIM ${sim.slot + 1}`
}

/** Builds a message from escaped parts, fitting the one free-text part into what is left. */
const assemble = (before: string, raw: string, after: string, wrap: (escaped: string) => string = (s) => s): string => {
  const shell = before + wrap("") + after
  return before + wrap(escapeToFit(raw, MAX_MESSAGE_LENGTH - shell.length)) + after
}

// ── Inbound texts ────────────────────────────────────────────────────────────

export interface InboundView {
  readonly contact: string
  readonly sim: string
  /** null: "include message text" is off. */
  readonly body: string | null
  readonly at: number
  readonly timeZone: string
  /** Set when this text opted the contact out (STOP) or back in (START). */
  readonly optKeyword?: { readonly kind: "stop" | "start"; readonly keyword: string } | null
}

/** "+1 212 555 0142 → Support line", the text, then time and a hint. */
export const inboundMessage = (v: InboundView): string => {
  const head = `<b>${escapeHtml(formatPhone(v.contact))}</b> → ${escapeHtml(v.sim)}\n`
  const notes: Array<string> = []
  if (v.optKeyword?.kind === "stop") notes.push(`They texted ${escapeHtml(v.optKeyword.keyword)} and won't get texts from you until they text START.`)
  if (v.optKeyword?.kind === "start") notes.push("They texted START and can get texts from you again.")
  const canReply = v.contact.startsWith("+") && v.optKeyword?.kind !== "stop"
  const foot =
    (notes.length > 0 ? `\n\n${notes.join("\n")}` : "") +
    `\n\n<i>${escapeHtml(formatTime(v.at, v.timeZone))}${canReply ? " · Reply to this message to answer by SMS" : ""}</i>`
  if (v.body === null) return `${head}<i>New text. Message text is hidden for this bot; read it in Simline.</i>${foot}`
  return assemble(head, v.body, foot)
}

// ── Texts sent from Telegram ─────────────────────────────────────────────────

export type SendStatus = "sending" | "sent" | "delivered" | "failed"

/** Order of what the status message shows; it only moves forward. */
export const SEND_STATUS_RANK: Record<SendStatus, number> = { sending: 0, sent: 1, delivered: 2, failed: 2 }

/** A message status as the bot shows it. */
export const sendStatusOf = (status: string): SendStatus =>
  status === "sent" ? "sent" : status === "delivered" ? "delivered" : status === "failed" ? "failed" : "sending"

const FAILURE_REASONS: Record<string, string> = {
  RESULT_ERROR_NO_SERVICE: "No signal",
  RESULT_ERROR_RADIO_OFF: "Phone radio off",
  RESULT_ERROR_GENERIC_FAILURE: "Carrier error",
  RESULT_ERROR_NULL_PDU: "Couldn't encode",
  RESULT_ERROR_LIMIT_EXCEEDED: "Phone's SMS limit reached",
  RESULT_ERROR_SHORT_CODE_NOT_ALLOWED: "Short code blocked",
  RESULT_ERROR_SHORT_CODE_NEVER_ALLOWED: "Short code blocked",
  RESULT_ERROR_UNKNOWN: "Unknown phone error",
  SIM_DISABLED: "SIM sending off",
  SIM_UNAVAILABLE: "SIM not available",
  EXPIRED: "Expired before sending",
  DISPATCH_FAILED: "Phone unreachable",
  DELIVERY_FAILED: "Not delivered",
  CANCELLED: "Cancelled",
  BODY_TOO_LONG: "Too long",
  EMPTY_BODY: "Empty message",
  RADIO_RESULT_TIMEOUT: "Phone didn't confirm",
  RADIO_RESULT_LOST: "Phone didn't confirm"
}

/** The dashboard's words for a failure code (src/app `failureReason`). */
export const failureReason = (code: string | null): string => {
  if (!code) return "Not sent"
  const hit = FAILURE_REASONS[code]
  if (hit) return hit
  if (code.startsWith("RESULT_ERROR_") || code.startsWith("RADIO_EXCEPTION_")) return "Phone error"
  if (code.startsWith("TP_STATUS_")) return "Not delivered"
  const words = code.toLowerCase().replace(/_/g, " ")
  return words.charAt(0).toUpperCase() + words.slice(1)
}

const STATUS_LINE: Record<SendStatus, string> = {
  sending: "Sending…",
  sent: "Sent ✓",
  delivered: "Delivered ✓✓",
  failed: "Failed"
}

/** "Delivered ✓✓" over "To +1 212 555 0142 from Support line". */
export const sendStatusMessage = (v: {
  readonly contact: string
  readonly sim: string | null
  readonly status: SendStatus
  readonly errorCode?: string | null
}): string => {
  const line = v.status === "failed" ? `<b>Failed</b> · ${escapeHtml(failureReason(v.errorCode ?? null))}` : `<b>${STATUS_LINE[v.status]}</b>`
  const to = `To ${escapeHtml(formatPhone(v.contact))}${v.sim === null ? "" : ` from ${escapeHtml(v.sim)}`}`
  return `${line}\n${to}`
}

/** A send refused before it reached a phone (opted out, limit, no phone…). */
export const notSentMessage = (contact: string, reason: string): string =>
  `<b>Not sent</b> · ${escapeHtml(reason)}\nTo ${escapeHtml(formatPhone(contact))}`

// ── Approvals ────────────────────────────────────────────────────────────────

export interface ApprovalView {
  readonly agentName: string
  readonly contact: string
  /** null: "include message text" is off. */
  readonly body: string | null
  readonly sim: string | null
  readonly reasons: ReadonlyArray<string>
  readonly expiresAt: number
  readonly timeZone: string
  readonly status: "pending" | "approved" | "denied" | "expired" | "failed"
  /** Who decided, as shown ("Maya Okafor"). */
  readonly decidedBy: string | null
  /** "Telegram" or "the dashboard". */
  readonly decidedIn: string | null
  readonly error: string | null
}

export const approvalMessage = (v: ApprovalView): string => {
  const head =
    `<b>${escapeHtml(v.agentName)}</b> wants to text <b>${escapeHtml(formatPhone(v.contact))}</b>` +
    (v.sim === null ? "" : ` from ${escapeHtml(v.sim)}`) +
    "\n"
  const reasons = v.reasons.length > 0 ? `\n${v.reasons.map((r) => `• ${escapeHtml(r)}`).join("\n")}` : ""
  const by = v.decidedBy === null ? "" : ` by ${escapeHtml(v.decidedBy)}`
  const where = v.decidedIn === null ? "" : ` in ${escapeHtml(v.decidedIn)}`
  const outcome = (() => {
    switch (v.status) {
      case "pending":
        return `<i>Waiting for approval · expires ${escapeHtml(formatTime(v.expiresAt, v.timeZone))}</i>`
      case "approved":
        return `<b>Approved</b>${by}${where} · sent`
      case "denied":
        return `<b>Denied</b>${by}${where}`
      case "expired":
        return "<b>Expired</b> · nobody decided within an hour"
      case "failed":
        return `<b>Approved</b>${by}${where} · not sent: ${escapeHtml(v.error ?? "Simline could not send it.")}`
    }
  })()
  const foot = `${reasons}\n\n${outcome}`
  if (v.body === null) return `${head}<i>Message text is hidden for this bot.</i>${foot}`
  return assemble(head, v.body, foot, (s) => `<blockquote>${s}</blockquote>`)
}

// ── Alerts, status, help ─────────────────────────────────────────────────────

/** Sent once a phone turned unreachable: it didn't answer a wake-up, not merely asleep. */
export const offlineAlert = (deviceName: string): string =>
  `<b>${escapeHtml(deviceName)} is offline</b>\nIt didn't answer when Simline tried to wake it. Texts to and from it wait until it is back. On the phone, open Simline and set its battery use to Unrestricted.`

/** Sent right away when a device's app was refused as below the minimum version. */
export const updateRequiredAlert = (deviceName: string): string =>
  `<b>${escapeHtml(deviceName)} needs an app update</b>\nIts Simline app is too old, so it stopped sending and receiving texts. Texts to it wait until it is updated. On the device, update the Simline app (Simline for Mac: the command that updates it is on the Mac's page under Devices in the dashboard).`

export const backOnlineAlert = (deviceName: string): string => `<b>${escapeHtml(deviceName)} is back online</b>`

export const webhookDisabledAlert = (url: string): string =>
  `<b>Webhook turned off</b>\n${escapeHtml(url)} failed for 3 days, so Simline stopped sending events to it. Turn it back on in Developers → Webhooks.`

export const usageAlert = (sent: number, limit: number): string =>
  `<b>${Math.floor((sent / limit) * 100)}% of today's texts used</b>\n${sent} of ${limit} sent today. Sending stops at the limit and resets at 00:00 UTC.`

export interface PhoneStatus {
  readonly name: string
  readonly online: boolean
  /** An asleep phone is fine (it wakes when a text arrives); unreachable is not. */
  readonly presence?: "connected" | "asleep" | "unreachable" | "update_required" | "unpaired"
  readonly lastSeenAt: number | null
  readonly sims: ReadonlyArray<string>
}

export const statusMessage = (phones: ReadonlyArray<PhoneStatus>, timeZone: string): string => {
  if (phones.length === 0) return "No phones are paired with this workspace yet."
  return phones
    .map((p) => {
      const since = p.lastSeenAt === null ? "" : `, last seen ${formatTime(p.lastSeenAt, timeZone)}`
      const state = p.online
        ? "online"
        : p.presence === "asleep"
          ? `asleep, wakes when a text arrives${since}`
          : p.presence === "update_required"
            ? "update required: its Simline app is too old to send or receive. Update it on the device"
          : p.lastSeenAt === null
            ? "offline"
            : `offline since ${formatTime(p.lastSeenAt, timeZone)}`
      const sims = p.sims.length > 0 ? `\n${p.sims.map((s) => `   ${escapeHtml(s)}`).join("\n")}` : ""
      return `${p.online ? "●" : "○"} <b>${escapeHtml(p.name)}</b> · ${state}${sims}`
    })
    .join("\n")
}

export const HELP_MESSAGE = [
  "<b>Simline</b> posts new texts here.",
  "",
  "Reply to a text to answer by SMS from the same phone and SIM.",
  "/send +15555550142 Your order is ready · text someone new",
  "/status · which phones are online",
  "/unlink · stop getting texts in this chat"
].join("\n")

export const linkedMessage = (workspaceName: string, kind: string): string =>
  `<b>Linked to ${escapeHtml(workspaceName)}</b>\nNew texts will show up in this ${kind === "private" ? "chat" : "group"}. Reply to one to answer by SMS.\n\n/help for commands.`

export const BAD_CODE_MESSAGE = "That link has expired or was already used. Make a new one in Simline under Integrations → Telegram."
