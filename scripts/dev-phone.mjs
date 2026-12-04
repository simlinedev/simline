#!/usr/bin/env node
// A fake phone for `wrangler dev`: connects as the dev device (token sdt_dev_dev_local), says
// hello, and answers every `send` frame with ack → status sent → status delivered, like a real
// phone whose SMS went through. Optional: `--inbound "+251911234567:Hi there"` sends one
// inbound text after connecting. Node 22+ (global WebSocket). Ctrl-C to stop.
//
//   node scripts/dev-phone.mjs [--url http://localhost:8787] [--token sdt_…] [--fail] [--mac] [--inbound "+2519…:text"]
//
// --fail answers with status failed (GENERIC_FAILURE) instead of sent/delivered.
// --mac acts like Simline for Mac (an iPhone through the Mac): hello with platform macos, no
// SIMs and capabilities { deliveryReports: false, channels: [sms, imessage] }; sends stop at
// `sent` (final for an iPhone) and --inbound arrives as an iMessage. Pair a Mac with a real
// code and pass its token with --token to see it as an iPhone in the dashboard.

const args = process.argv.slice(2)
const flag = (name) => {
  const i = args.indexOf(name)
  return i >= 0 ? (args[i + 1] ?? "") : undefined
}
const base = flag("--url") ?? "http://localhost:8787"
const token = flag("--token") ?? "sdt_dev_dev_local"
const fail = args.includes("--fail")
const inbound = flag("--inbound")
const mac = args.includes("--mac")

const now = () => new Date().toISOString()
const log = (...parts) => console.log(new Date().toISOString().slice(11, 23), ...parts)

const ws = new WebSocket(`${base.replace(/^http/, "ws")}/v1/device/connect`, { headers: { Authorization: `Bearer ${token}` } })
const send = (frame) => {
  log("→", JSON.stringify(frame))
  ws.send(JSON.stringify(frame))
}

ws.addEventListener("open", () => {
  log("connected")
  send({
    type: "hello",
    protocolVersion: 1,
    appVersionCode: 1,
    sims: mac ? [] : [{ slot: 0, carrier: "Dev Carrier", isDefault: true }],
    battery: { level: 77, charging: true },
    network: "wifi",
    ...(mac ? { platform: "macos", capabilities: { deliveryReports: false, channels: ["sms", "imessage"] } } : {})
  })
  if (inbound) {
    const at = inbound.indexOf(":")
    send({ type: "inbound", localId: `in_${Date.now()}`, from: inbound.slice(0, at), body: inbound.slice(at + 1), simSlot: 0, receivedAt: now(), ...(mac ? { channel: "imessage" } : {}) })
  }
})

ws.addEventListener("message", (event) => {
  const frame = JSON.parse(String(event.data))
  log("←", JSON.stringify(frame))
  if (frame.type === "ping") send({ type: "pong", t: frame.t })
  if (frame.type !== "send") return
  send({ type: "ack", id: frame.id })
  setTimeout(() => {
    if (fail) {
      send({ type: "status", id: frame.id, attempt: frame.attempt, state: "failed", parts: 1, errorCode: "GENERIC_FAILURE", at: now() })
      return
    }
    send({ type: "status", id: frame.id, attempt: frame.attempt, state: "sent", parts: 1, at: now() })
    if (mac) return // no delivery reports on an iPhone
    setTimeout(() => send({ type: "status", id: frame.id, attempt: frame.attempt, state: "delivered", parts: 1, at: now() }), 300)
  }, 300)
})

ws.addEventListener("close", (event) => {
  log("closed", event.code, event.reason)
  process.exit(event.code === 1000 ? 0 : 1)
})
ws.addEventListener("error", () => log("socket error"))
