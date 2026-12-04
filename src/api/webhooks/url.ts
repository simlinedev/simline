/**
 * SSRF guard for endpoint URLs. Checked when an endpoint is saved and again before every
 * delivery; deliveries never follow redirects (`redirect: "manual"`, a 3xx is a failure).
 *
 * - `https:` only, no credentials in the URL.
 * - No IP literals (v4 in any notation the URL parser normalises, v6), no `localhost`,
 *   single-label hosts or internal suffixes (`.local`, `.internal`, `.localhost`, …), and not
 *   this API's own host.
 * - Production also resolves the host (DNS over HTTPS) and refuses private, loopback,
 *   link-local, CGNAT, multicast and reserved addresses.
 * - Outside production (`development`, `test`) `http://localhost` / `127.0.0.1` / `[::1]` are
 *   allowed so a local receiver works with `wrangler dev`.
 */

export type UrlCheck = { readonly ok: true; readonly url: URL } | { readonly ok: false; readonly reason: string }

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"])
const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".intranet", ".lan", ".home.arpa", ".corp", ".private"]
export const MAX_URL_LENGTH = 2048

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/

export const validateWebhookUrl = (
  raw: string,
  options: { readonly allowLoopbackHttp: boolean; readonly blockedHosts?: ReadonlyArray<string> }
): UrlCheck => {
  if (raw.length > MAX_URL_LENGTH) return { ok: false, reason: "url is too long" }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return { ok: false, reason: "url is not a valid URL" }
  }
  if (url.username !== "" || url.password !== "") return { ok: false, reason: "url must not contain credentials" }
  const host = url.hostname.toLowerCase()
  if (options.allowLoopbackHttp && LOOPBACK_HOSTS.has(host) && url.protocol === "http:") {
    return { ok: true, url }
  }
  if (url.protocol !== "https:") return { ok: false, reason: "url must use https" }
  if (host.startsWith("[") || IPV4.test(host)) return { ok: false, reason: "url must use a domain name, not an IP address" }
  if (host === "localhost" || !host.includes(".") || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
    return { ok: false, reason: "url must be a public host" }
  }
  if ((options.blockedHosts ?? []).some((blocked) => host === blocked || host.endsWith(`.${blocked}`))) {
    return { ok: false, reason: "url must not point at the Simline API" }
  }
  return { ok: true, url }
}

const v4ToInt = (ip: string): number | null => {
  const parts = ip.split(".").map(Number)
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return null
  return ((parts[0]! << 24) >>> 0) + (parts[1]! << 16) + (parts[2]! << 8) + parts[3]!
}

const V4_BLOCKED: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4]
]

const inV4Range = (ip: number, base: string, bits: number) => {
  const b = v4ToInt(base) ?? 0
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0
  return ((ip & mask) >>> 0) === ((b & mask) >>> 0)
}

/** Expands an IPv6 address to 8 16-bit groups (embedded IPv4 tail supported), or null. */
const v6Groups = (ip: string): Array<number> | null => {
  let addr = ip.replace(/^\[|\]$/g, "").toLowerCase()
  const zone = addr.indexOf("%")
  if (zone >= 0) addr = addr.slice(0, zone)
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(addr)
  if (tail?.[1]) {
    const n = v4ToInt(tail[1])
    if (n === null) return null
    addr = `${addr.slice(0, -tail[1].length)}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`
  }
  const halves = addr.split("::")
  if (halves.length > 2) return null
  const head = halves[0] ? halves[0].split(":") : []
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : []
  const missing = 8 - head.length - rest.length
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...rest].map((g) => parseInt(g, 16))
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null
}

/** True for any address a webhook must not reach (private, loopback, link-local, reserved…). */
export const isBlockedIp = (ip: string): boolean => {
  const v4 = v4ToInt(ip)
  if (v4 !== null) return V4_BLOCKED.some(([base, bits]) => inV4Range(v4, base, bits))
  const g = v6Groups(ip)
  if (g === null) return true // unparseable: refuse
  const [a = 0, b = 0, , , , f = 0, g6 = 0, h = 0] = g
  if (g.every((x) => x === 0)) return true // ::
  if (g.slice(0, 7).every((x) => x === 0) && h === 1) return true // ::1
  // IPv4-mapped (::ffff:a.b.c.d) and NAT64 (64:ff9b::/96): judge the embedded IPv4.
  if (g.slice(0, 5).every((x) => x === 0) && f === 0xffff) return isBlockedIp(`${g6 >> 8}.${g6 & 255}.${h >> 8}.${h & 255}`)
  if (a === 0x64 && b === 0xff9b) return isBlockedIp(`${g6 >> 8}.${g6 & 255}.${h >> 8}.${h & 255}`)
  if ((a & 0xfe00) === 0xfc00) return true // fc00::/7 unique local
  if ((a & 0xffc0) === 0xfe80) return true // fe80::/10 link-local
  if ((a & 0xff00) === 0xff00) return true // multicast
  if (a === 0x2001 && b === 0x0db8) return true // documentation
  return false
}
