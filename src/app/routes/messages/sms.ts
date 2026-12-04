/**
 * SMS part counting (3GPP TS 23.038). A text that fits the GSM-7 alphabet uses 7-bit
 * septets: 160 per single SMS, 153 per part when concatenated (the header takes 7). The
 * extension table (`^{}\[~]|€` and form feed) costs two septets each. Anything else
 * switches the whole text to UCS-2: 70 code units single, 67 per part.
 */

/** Same limit as the API (`MAX_BODY_LENGTH`), counted in UTF-16 code units like `String.length`. */
export const MAX_BODY_LENGTH = 1600

const GSM7_BASIC =
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà"
const GSM7_EXTENSION = "\f^{}\\[~]|€"

const basic = new Set(GSM7_BASIC)
const extension = new Set(GSM7_EXTENSION)

export type SmsEncoding = "GSM-7" | "UCS-2"

export interface SmsCount {
  readonly encoding: SmsEncoding
  /** Septets (GSM-7) or UTF-16 code units (UCS-2). */
  readonly units: number
  /** Parts the phone will send; 0 for an empty text. */
  readonly parts: number
  /** Capacity of one part at the current size: 160/153 or 70/67. */
  readonly perPart: number
  /** Units left before the next part starts. */
  readonly remaining: number
}

export const countSms = (text: string): SmsCount => {
  let septets = 0
  let gsm = true
  for (const ch of text) {
    if (basic.has(ch)) septets += 1
    else if (extension.has(ch)) septets += 2
    else {
      gsm = false
      break
    }
  }
  const encoding: SmsEncoding = gsm ? "GSM-7" : "UCS-2"
  const units = gsm ? septets : text.length
  const single = gsm ? 160 : 70
  const multi = gsm ? 153 : 67
  const parts = units === 0 ? 0 : units <= single ? 1 : Math.ceil(units / multi)
  const perPart = parts <= 1 ? single : multi
  const remaining = parts === 0 ? single : parts * perPart - units
  return { encoding, units, parts, perPart, remaining }
}
