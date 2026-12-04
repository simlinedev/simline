import type { CountryCode } from "libphonenumber-js/min"
import { parsePhoneNumberFromString } from "libphonenumber-js/min"

/**
 * The country a number without `+` belongs to, from the browser's language: `en-US` → US,
 * `am-ET` → ET, plain `en` → its likely region (US). Undefined when it can't be told, and
 * then numbers need their country code.
 */
export const defaultCountry = (languages: ReadonlyArray<string> = browserLanguages()): CountryCode | undefined => {
  for (const tag of languages) {
    try {
      const region = new Intl.Locale(tag).maximize().region
      if (region && /^[A-Z]{2}$/.test(region)) return region as CountryCode
    } catch {
      // Malformed tag: try the next.
    }
  }
  return undefined
}

const browserLanguages = (): ReadonlyArray<string> =>
  typeof navigator === "undefined" ? [] : navigator.languages?.length ? navigator.languages : [navigator.language]

export type ParsedRecipient =
  | { readonly ok: true; readonly e164: string; readonly display: string }
  | { readonly ok: false; readonly reason: "empty" | "invalid" }

/**
 * What someone typed in "To" → E.164. Accepts any formatting, and a national number in the
 * default country. Checks the number is a possible length for its country (the bundled
 * metadata is the small one, so it doesn't police number ranges).
 */
export const parseRecipient = (input: string, country: CountryCode | undefined): ParsedRecipient => {
  const trimmed = input.trim()
  if (!trimmed) return { ok: false, reason: "empty" }
  const cleaned = trimmed.startsWith("00") ? `+${trimmed.slice(2)}` : trimmed
  const parsed = parsePhoneNumberFromString(cleaned, country)
  if (!parsed || !parsed.isPossible() || !/^\+[1-9]\d{6,14}$/.test(parsed.number)) return { ok: false, reason: "invalid" }
  return { ok: true, e164: parsed.number, display: parsed.formatInternational() }
}

/** "+12125550142" → "+1 212 555 0142"; alphanumeric senders ("ACME") stay as they are. */
export const formatContact = (contact: string): string => {
  if (!contact.startsWith("+")) return contact
  return parsePhoneNumberFromString(contact)?.formatInternational() ?? contact
}

/** Only phone numbers can be replied to; alphanumeric senders can't receive texts. */
export const canReply = (contact: string) => /^\+[1-9]\d{6,14}$/.test(contact)

/** Avatar text: "+1" for a number, the first two letters of a sender name. */
export const contactBadge = (contact: string): string => {
  if (contact.startsWith("+")) {
    const parsed = parsePhoneNumberFromString(contact)
    return parsed ? `+${parsed.countryCallingCode}` : "#"
  }
  return contact.slice(0, 2).toUpperCase()
}
