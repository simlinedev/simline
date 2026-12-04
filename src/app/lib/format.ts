const dateFormat = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric" })
const dateTimeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" })

export const formatDate = (epochMs: number) => dateFormat.format(epochMs)
export const formatDateTime = (epochMs: number) => dateTimeFormat.format(epochMs)

/** "4:07" for a remaining duration. */
export const formatCountdown = (remainingMs: number) => {
  const total = Math.max(0, Math.ceil(remainingMs / 1000))
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return `${minutes}:${String(seconds).padStart(2, "0")}`
}

/** "MO" for "Maya Okafor", "MA" for "maya@example.com". */
export const initials = (name: string | null, email: string) => {
  const source = name?.trim() || email.split("@")[0] || "?"
  const parts = source.split(/[\s._-]+/).filter(Boolean)
  const letters = parts.length >= 2 ? `${parts[0]?.[0] ?? ""}${parts[1]?.[0] ?? ""}` : source.slice(0, 2)
  return letters.toUpperCase()
}

/** "+12125550142" → "+1 212 555 0142" (NANP); other numbers stay E.164. */
export const formatPhoneNumber = (e164: string) => {
  const nanp = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164)
  return nanp ? `+1 ${nanp[1]} ${nanp[2]} ${nanp[3]}` : e164
}

/** "+1 (212) 555-0142" → "+12125550142", the form the API stores. */
export const normalizePhoneNumber = (input: string) => input.replace(/[\s().-]/g, "")

export const isE164 = (value: string) => /^\+[1-9]\d{6,14}$/.test(value)

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" })

/** "just now", "5 minutes ago", "3 hours ago", "2 days ago". */
export const formatAgo = (epochMs: number, now = Date.now()) => {
  const seconds = Math.round((epochMs - now) / 1000)
  if (seconds > -60) return "just now"
  const minutes = Math.round(seconds / 60)
  if (minutes > -60) return relative.format(minutes, "minute")
  const hours = Math.round(minutes / 60)
  if (hours > -24) return relative.format(hours, "hour")
  return relative.format(Math.round(hours / 24), "day")
}

/** "Google Pixel 8", without "Google Google Pixel". */
export const deviceModel = (manufacturer: string, model: string) =>
  model.toLowerCase().startsWith(manufacturer.toLowerCase()) ? model : `${manufacturer} ${model}`
