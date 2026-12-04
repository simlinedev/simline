#!/usr/bin/env node
// A local webhook receiver for `wrangler dev`: verifies `Simline-Signature` on every POST, logs
// the event and answers 200 (or 500 with --fail). Point an endpoint at http://localhost:8788/hook
// (http://localhost is only accepted outside production).
//
//   SIMLINE_WEBHOOK_SECRET=whsec_… node scripts/webhook-receiver.mjs [--port 8788] [--fail]

import { createHmac, timingSafeEqual } from "node:crypto"
import { createServer } from "node:http"

const args = process.argv.slice(2)
const port = Number(args[args.indexOf("--port") + 1] || 8788)
const fail = args.includes("--fail")
const secret = process.env.SIMLINE_WEBHOOK_SECRET ?? ""
const seen = new Set()

/** The README's verification snippet. */
function verify(secret, header, body, toleranceSeconds = 300) {
  const parts = header.split(",").map((p) => p.trim().split("="))
  const t = Number(parts.find(([k]) => k === "t")?.[1])
  const signatures = parts.filter(([k]) => k === "v1").map(([, v]) => v)
  if (!Number.isInteger(t) || Math.abs(Date.now() / 1000 - t) > toleranceSeconds) return false
  const expected = createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")
  return signatures.some((s) => s.length === expected.length && timingSafeEqual(Buffer.from(s), Buffer.from(expected)))
}

createServer((req, res) => {
  let body = ""
  req.on("data", (chunk) => (body += chunk))
  req.on("end", () => {
    const ok = secret !== "" && verify(secret, String(req.headers["simline-signature"] ?? ""), body)
    const event = JSON.parse(body || "{}")
    const duplicate = seen.has(event.id)
    seen.add(event.id)
    console.log(
      new Date().toISOString().slice(11, 23),
      ok ? "signature OK " : "signature BAD",
      `attempt ${req.headers["simline-attempt"]}`,
      duplicate ? "(duplicate id)" : "",
      event.type,
      event.id,
      JSON.stringify(event.data)
    )
    res.writeHead(fail ? 500 : ok ? 200 : 401).end(fail ? "failing on purpose" : ok ? "ok" : "bad signature")
  })
}).listen(port, () => console.log(`webhook receiver on http://localhost:${port}/hook`))
