/**
 * Copy-paste code for the Developers page: sending a text (curl / Node / Python) and
 * verifying a webhook signature. Pure functions, so
 * the page and the tests render the same strings.
 */
import type { Device, Sim } from "../../api/schemas"
import { simName, simSlotName } from "../../components/DeviceBits"
import { formatPhoneNumber } from "../../lib/format"

/** Snippets always show production; a local build still points people at the real API. */
export const PUBLIC_API_BASE = "https://api.simline.dev"
/** Developer docs: guides and the API reference (generated from /v1/openapi.json). */
export const DOCS_URL = "https://simline.dev/docs/"

export type Language = "curl" | "node" | "python"
export const LANGUAGES: ReadonlyArray<{ readonly id: Language; readonly label: string }> = [
  { id: "curl", label: "curl" },
  { id: "node", label: "Node" },
  { id: "python", label: "Python" }
]

export const EXAMPLE_TO = "+12125550142"
export const EXAMPLE_BODY = "Your code is 482913"

export interface SendExample {
  /** `from`: "auto", a `sim_…` id or a `dev_…` id. */
  readonly from: string
  readonly to: string
  readonly body: string
}

/** JSON string literal, safe inside the single-quoted shell argument too. */
const str = (value: string) => JSON.stringify(value).replace(/'/g, "\\u0027")

export const sendSnippet = (language: Language, example: SendExample): string => {
  const { from, to, body } = example
  switch (language) {
    case "curl":
      return [
        `curl ${PUBLIC_API_BASE}/v1/messages \\`,
        `  -H "Authorization: Bearer $SIMLINE_API_KEY" \\`,
        `  -H "Content-Type: application/json" \\`,
        `  -d '{`,
        `    "to": ${str(to)},`,
        `    "body": ${str(body)},`,
        `    "from": ${str(from)}`,
        `  }'`
      ].join("\n")
    case "node":
      return [
        `const response = await fetch("${PUBLIC_API_BASE}/v1/messages", {`,
        `  method: "POST",`,
        `  headers: {`,
        "    Authorization: `Bearer ${process.env.SIMLINE_API_KEY}`,",
        `    "Content-Type": "application/json"`,
        `  },`,
        `  body: JSON.stringify({`,
        `    to: ${str(to)},`,
        `    body: ${str(body)},`,
        `    from: ${str(from)}`,
        `  })`,
        `})`,
        `const message = await response.json()`,
        `console.log(message.id, message.status)`
      ].join("\n")
    case "python":
      return [
        `import os, requests`,
        ``,
        `response = requests.post(`,
        `    "${PUBLIC_API_BASE}/v1/messages",`,
        `    headers={"Authorization": f"Bearer {os.environ['SIMLINE_API_KEY']}"},`,
        `    json={`,
        `        "to": ${str(to)},`,
        `        "body": ${str(body)},`,
        `        "from": ${str(from)},`,
        `    },`,
        `)`,
        `message = response.json()`,
        `print(message["id"], message["status"])`
      ].join("\n")
  }
}

export type VerifyLanguage = "node" | "python"

export const VERIFY_SNIPPETS: Readonly<Record<VerifyLanguage, string>> = {
  node: `import { createHmac, timingSafeEqual } from "node:crypto"

export function verifySimline(secret, header, rawBody, toleranceSeconds = 300) {
  const parts = header.split(",").map((p) => p.trim().split("="))
  const t = Number(parts.find(([k]) => k === "t")?.[1])
  if (!Number.isInteger(t) || Math.abs(Date.now() / 1000 - t) > toleranceSeconds) return false
  const expected = createHmac("sha256", secret).update(\`\${t}.\${rawBody}\`).digest("hex")
  return parts
    .filter(([k]) => k === "v1")
    .some(([, v]) => v.length === expected.length && timingSafeEqual(Buffer.from(v), Buffer.from(expected)))
}

// verifySimline(process.env.SIMLINE_WEBHOOK_SECRET, req.get("Simline-Signature") ?? "", rawBody)`,
  python: `import hashlib, hmac, time

def verify_simline(secret: str, header: str, raw_body: bytes, tolerance_seconds: int = 300) -> bool:
    parts = [p.strip().split("=", 1) for p in header.split(",") if "=" in p]
    t = next((v for k, v in parts if k == "t"), "")
    if not t.isdigit() or abs(time.time() - int(t)) > tolerance_seconds:
        return False
    expected = hmac.new(secret.encode(), f"{t}.".encode() + raw_body, hashlib.sha256).hexdigest()
    return any(hmac.compare_digest(v, expected) for k, v in parts if k == "v1")

# verify_simline(os.environ["SIMLINE_WEBHOOK_SECRET"], request.headers.get("Simline-Signature", ""), request.get_data())`
}

// ── Senders ──────────────────────────────────────────────────────────────────

export interface FromOption {
  /** The `from` value. */
  readonly value: string
  /** "Front desk · Support line (+1 212 555 0142)". */
  readonly label: string
}

const simLabel = (sim: Sim) => {
  const name = simName(sim)
  const slot = simSlotName(sim)
  const number = sim.phoneNumber ? ` (${formatPhoneNumber(sim.phoneNumber)})` : ""
  return name === slot ? `${slot}${number}` : `${name} · ${slot}${number}`
}

/**
 * Every SIM that can send (present, sending on), phone by phone in slot order; a phone that
 * hasn't reported SIMs is one option (its `dev_` id). "auto" is always last.
 */
export const fromOptions = (devices: ReadonlyArray<Device>): ReadonlyArray<FromOption> => {
  const options: Array<FromOption> = []
  for (const device of devices) {
    if (device.sims.length === 0) {
      options.push({ value: device.id, label: `${device.name} · default SIM` })
      continue
    }
    const sims = device.sims.filter((s) => s.present && s.sendingEnabled).sort((a, b) => a.slot - b.slot)
    for (const sim of sims) options.push({ value: sim.id, label: `${device.name} · ${simLabel(sim)}` })
  }
  options.push({ value: "auto", label: "Automatic (any online phone)" })
  return options
}

/** The workspace's first phone, on its default sender SIM if it has one, else its first usable SIM. */
export const defaultFrom = (devices: ReadonlyArray<Device>): string => {
  const first = devices[0]
  if (!first) return "auto"
  if (first.sims.length === 0) return first.id
  const usable = first.sims.filter((s) => s.present && s.sendingEnabled).sort((a, b) => a.slot - b.slot)
  return (usable.find((s) => s.isDefaultSender) ?? usable[0])?.id ?? "auto"
}

// ── Webhook form ─────────────────────────────────────────────────────────────

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"])

/**
 * Why a webhook URL won't be accepted, or null. The API runs the full SSRF check; this
 * catches the common mistakes before a round trip. `allowLocal` mirrors the API outside
 * production (`http://localhost` receivers).
 */
export const webhookUrlProblem = (raw: string, allowLocal = false): string | null => {
  const value = raw.trim()
  if (!value) return "Enter the URL Simline should POST events to."
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return "Enter a full URL, like https://example.com/simline."
  }
  const local = LOCAL_HOSTS.has(url.hostname)
  if (url.protocol !== "https:" && !(allowLocal && local && url.protocol === "http:")) return "Use an https:// URL."
  if (url.username || url.password) return "Leave credentials out of the URL; verify the signature instead."
  if (local && !allowLocal) return "Use a public host; Simline can't reach localhost."
  return null
}
