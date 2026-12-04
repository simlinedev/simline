import { PhoneNumber } from "../../protocol/index.js"
import { Schema } from "effect"
import { type From, SimSlot } from "../messages/sender.js"

/**
 * An agent's sending policy and its evaluation. Pure: the caller gathers the facts (recent
 * sends, whether the contact texted first, the time) and acts on the decision.
 *
 * - `approval: "always"`: every text waits for a person in the dashboard's Approvals inbox.
 * - `approval: "rules"`: texts inside the rules send right away; anything outside them waits
 *   for a person (who sees which rule it broke).
 * - `approval: "never"`: texts inside the rules send right away; anything outside them is
 *   refused, and the agent is told why.
 *
 * Rules: who may be texted (anyone / a list / only people who texted first), how many texts
 * per hour, quiet hours in the agent's time zone. Allowed devices/SIMs are a hard limit in
 * every mode: a text from another SIM is refused, never queued for approval.
 */

const HHMM = Schema.String.pipe(Schema.check(Schema.isPattern(/^([01]\d|2[0-3]):[0-5]\d$/)))

const isTimeZone = (tz: string) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz })
    return true
  } catch {
    return false
  }
}
export const TimeZone = Schema.String.pipe(
  Schema.check(Schema.isMaxLength(64), Schema.makeFilter((tz: string) => isTimeZone(tz) || `unknown time zone ${tz}`))
)

export const ApprovalMode = Schema.Literals(["always", "rules", "never"])
export type ApprovalMode = typeof ApprovalMode.Type

export const ContactsMode = Schema.Literals(["anyone", "list", "texted_first"])
export type ContactsMode = typeof ContactsMode.Type

/** A device, optionally pinned to one SIM slot (`null` = any SIM on it). */
export const AllowedSender = Schema.Struct({ deviceId: Schema.String, simSlot: Schema.NullOr(SimSlot) })
export type AllowedSender = typeof AllowedSender.Type

export const QuietHours = Schema.Struct({ start: HHMM, end: HHMM, timezone: TimeZone })
export type QuietHours = typeof QuietHours.Type

export const PolicyRules = Schema.Struct({
  contacts: ContactsMode,
  /** Used when `contacts` is `list`. */
  allowedContacts: Schema.Array(PhoneNumber).pipe(Schema.check(Schema.isMaxLength(500))),
  /** Texts this agent may send in any rolling hour; null = no agent limit. */
  maxPerHour: Schema.NullOr(Schema.Number.pipe(Schema.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 10_000 })))),
  /** Empty = any of the workspace's phones. */
  senders: Schema.Array(AllowedSender).pipe(Schema.check(Schema.isMaxLength(20))),
  quietHours: Schema.NullOr(QuietHours)
})
export type PolicyRules = typeof PolicyRules.Type

export const Policy = Schema.Struct({ approval: ApprovalMode, rules: PolicyRules })
export type Policy = typeof Policy.Type

/** New agents ask before every text, at most 20 an hour. */
export const DEFAULT_POLICY: Policy = {
  approval: "always",
  rules: { contacts: "anyone", allowedContacts: [], maxPerHour: 20, senders: [], quietHours: null }
}

/** What the caller knows about this send. */
export interface SendFacts {
  readonly to: string
  readonly from: From | undefined
  /** Epoch ms. */
  readonly now: number
  /** Outbound texts this agent sent in the last hour. */
  readonly sentLastHour: number
  /** The contact has texted this workspace before (only needed for `texted_first`). */
  readonly contactTextedFirst: boolean
}

export type Decision =
  /** Send now, from `from` (the policy may have filled it in from the allowed senders). */
  | { readonly _tag: "send"; readonly from: From | undefined }
  /** Wait for a person. `reasons` says which rules it broke (empty for `always`). */
  | { readonly _tag: "approval"; readonly from: From | undefined; readonly reasons: ReadonlyArray<string> }
  | { readonly _tag: "deny"; readonly reasons: ReadonlyArray<string> }

const senderLabel = (s: AllowedSender) => (s.simSlot === null ? s.deviceId : `${s.deviceId} SIM slot ${s.simSlot}`)

/** `from` checked against the allowed senders; an omitted / auto `from` becomes the first one. */
const resolveSender = (
  senders: ReadonlyArray<AllowedSender>,
  from: From | undefined
): { readonly ok: true; readonly from: From | undefined } | { readonly ok: false; readonly reason: string } => {
  if (senders.length === 0) return { ok: true, from }
  const first = senders[0] as AllowedSender
  if (from === undefined || from === "auto") {
    return { ok: true, from: first.simSlot === null ? first.deviceId : { deviceId: first.deviceId, simSlot: first.simSlot } }
  }
  const allowed = senders.map(senderLabel).join(", ")
  if (typeof from === "object") {
    if (senders.some((s) => s.deviceId === from.deviceId && (s.simSlot === null || s.simSlot === from.simSlot))) {
      return { ok: true, from }
    }
    return { ok: false, reason: `this agent may only send from ${allowed}` }
  }
  if (from.startsWith("dev_")) {
    const match = senders.find((s) => s.deviceId === from)
    if (match === undefined) return { ok: false, reason: `this agent may only send from ${allowed}` }
    return { ok: true, from: match.simSlot === null ? from : { deviceId: from, simSlot: match.simSlot } }
  }
  return {
    ok: false,
    reason: `this agent may only send from ${allowed}; pass from as one of those device ids or { deviceId, simSlot }`
  }
}

const minutesOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5))

/** Minutes since local midnight in `timezone`. */
export const localMinutes = (now: number, timezone: string): number => {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now)
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0)
  return get("hour") * 60 + get("minute")
}

/** `start` inclusive, `end` exclusive; wraps past midnight when start > end; empty when equal. */
export const inQuietHours = (quiet: QuietHours, now: number): boolean => {
  const m = localMinutes(now, quiet.timezone)
  const start = minutesOf(quiet.start)
  const end = minutesOf(quiet.end)
  if (start === end) return false
  return start < end ? m >= start && m < end : m >= start || m < end
}

/** Every rule the send breaks, worded for the person approving and for the model. */
export const ruleViolations = (rules: PolicyRules, facts: SendFacts): ReadonlyArray<string> => {
  const reasons: Array<string> = []
  if (rules.contacts === "list" && !rules.allowedContacts.includes(facts.to)) {
    reasons.push(`${facts.to} is not on this agent's contact list`)
  }
  if (rules.contacts === "texted_first" && !facts.contactTextedFirst) {
    reasons.push(`${facts.to} has never texted you; this agent may only reply to people who texted first`)
  }
  if (rules.maxPerHour !== null && facts.sentLastHour >= rules.maxPerHour) {
    reasons.push(`this agent already sent ${facts.sentLastHour} texts in the last hour (limit ${rules.maxPerHour})`)
  }
  if (rules.quietHours !== null && inQuietHours(rules.quietHours, facts.now)) {
    const q = rules.quietHours
    reasons.push(`it is quiet hours (${q.start}–${q.end} ${q.timezone})`)
  }
  return reasons
}

export const evaluatePolicy = (policy: Policy, facts: SendFacts): Decision => {
  const sender = resolveSender(policy.rules.senders, facts.from)
  if (!sender.ok) return { _tag: "deny", reasons: [sender.reason] }
  const reasons = ruleViolations(policy.rules, facts)
  switch (policy.approval) {
    case "always":
      return { _tag: "approval", from: sender.from, reasons }
    case "rules":
      return reasons.length === 0 ? { _tag: "send", from: sender.from } : { _tag: "approval", from: sender.from, reasons }
    case "never":
      return reasons.length === 0 ? { _tag: "send", from: sender.from } : { _tag: "deny", reasons }
  }
}
