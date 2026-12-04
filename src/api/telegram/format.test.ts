import { describe, expect, it } from "vitest"
import {
  approvalMessage,
  escapeHtml,
  escapeToFit,
  failureReason,
  formatPhone,
  formatTime,
  inboundMessage,
  MAX_MESSAGE_LENGTH,
  sendStatusMessage,
  simLabel,
  statusMessage,
  updateRequiredAlert
} from "./format.js"

const AT = Date.parse("2026-11-28T19:32:00Z")

describe("escaping", () => {
  it("escapes the characters HTML parse mode cares about", () => {
    expect(escapeHtml(`<b>Tom & Jerry</b> "quoted"`)).toBe(`&lt;b&gt;Tom &amp; Jerry&lt;/b&gt; "quoted"`)
  })

  it("cuts to fit without splitting an entity or an emoji", () => {
    expect(escapeToFit("a&b", 100)).toBe("a&amp;b")
    // "a&amp;" is 6 characters; with room for 6 including the ellipsis only "a" fits.
    expect(escapeToFit("a&bcdef", 6)).toBe("a…")
    const cut = escapeToFit("🍞".repeat(10), 7)
    expect(cut).toBe("🍞🍞🍞…")
    expect(cut.length).toBeLessThanOrEqual(7)
  })
})

describe("inbound texts", () => {
  const base = { contact: "+12125550142", sim: "Support line", at: AT, timeZone: "America/New_York" }

  it("names the sender, the SIM and the time, and escapes the text", () => {
    expect(inboundMessage({ ...base, body: "Is the <rye> & sourdough in?" })).toBe(
      "<b>+1 212 555 0142</b> → Support line\nIs the &lt;rye&gt; &amp; sourdough in?\n\n<i>14:32 · Reply to this message to answer by SMS</i>"
    )
  })

  it("leaves the words out when include text is off", () => {
    const html = inboundMessage({ ...base, body: null })
    expect(html).toContain("hidden")
    expect(html).not.toContain("sourdough")
  })

  it("stays under Telegram's 4096 characters for very long texts", () => {
    const html = inboundMessage({ ...base, body: "&".repeat(5000) })
    expect(html.length).toBeLessThanOrEqual(MAX_MESSAGE_LENGTH)
    expect(html).toContain("&amp;…")
    expect(html).toMatch(/<\/i>$/)
  })

  it("says when the text opted the contact out, and doesn't invite a reply", () => {
    const html = inboundMessage({ ...base, body: "STOP", optKeyword: { kind: "stop", keyword: "STOP" } })
    expect(html).toContain("texted STOP")
    expect(html).not.toContain("Reply to this message")
  })

  it("doesn't offer replies to alphanumeric senders", () => {
    expect(inboundMessage({ ...base, contact: "BANK", body: "Code 1234" })).not.toContain("Reply to this message")
  })
})

describe("labels", () => {
  it("formats North American numbers and leaves others alone", () => {
    expect(formatPhone("+15555550142")).toBe("+1 555 555 0142")
    expect(formatPhone("+251911234567")).toBe("+251911234567")
  })

  it("prefers the SIM label, then its number, then phone + slot", () => {
    expect(simLabel({ label: "Support line", phoneNumber: "+15555550142", slot: 1, deviceName: "Pixel 8" })).toBe("Support line")
    expect(simLabel({ label: null, phoneNumber: "+15555550142", slot: 1, deviceName: "Pixel 8" })).toBe("+1 555 555 0142")
    expect(simLabel({ label: null, phoneNumber: null, slot: 1, deviceName: "Pixel 8" })).toBe("Pixel 8 · SIM 2")
  })

  it("falls back to UTC for an unknown time zone", () => {
    expect(formatTime(AT, "Mars/Olympus")).toBe("19:32 UTC")
  })
})

describe("status and approvals", () => {
  it("shows send status in the dashboard's words", () => {
    expect(sendStatusMessage({ contact: "+15555550142", sim: "Support line", status: "delivered" })).toBe(
      "<b>Delivered ✓✓</b>\nTo +1 555 555 0142 from Support line"
    )
    expect(sendStatusMessage({ contact: "+15555550142", sim: null, status: "failed", errorCode: "RESULT_ERROR_NO_SERVICE" })).toBe(
      "<b>Failed</b> · No signal\nTo +1 555 555 0142"
    )
    expect(failureReason("TP_STATUS_SOMETHING")).toBe("Not delivered")
    expect(failureReason("WEIRD_THING")).toBe("Weird thing")
  })

  const approval = {
    agentName: "Claude <Desktop>",
    contact: "+15555550142",
    body: "Your order is ready",
    sim: "Support line",
    reasons: ["Outside quiet hours"],
    expiresAt: AT,
    timeZone: "UTC",
    status: "pending" as const,
    decidedBy: null,
    decidedIn: null,
    error: null
  }

  it("renders an approval card and its outcome", () => {
    const pending = approvalMessage(approval)
    expect(pending).toContain("<b>Claude &lt;Desktop&gt;</b> wants to text <b>+1 555 555 0142</b> from Support line")
    expect(pending).toContain("<blockquote>Your order is ready</blockquote>")
    expect(pending).toContain("• Outside quiet hours")
    expect(pending).toContain("expires 19:32")
    expect(approvalMessage({ ...approval, status: "approved", decidedBy: "Maya Okafor", decidedIn: "Telegram" })).toContain(
      "<b>Approved</b> by Maya Okafor in Telegram · sent"
    )
    expect(
      approvalMessage({ ...approval, status: "failed", decidedBy: "Maya Okafor", decidedIn: "the dashboard", error: "They opted out." })
    ).toContain("not sent: They opted out.")
    expect(approvalMessage({ ...approval, body: null })).not.toContain("order")
    const long = approvalMessage({ ...approval, body: "x".repeat(6000) })
    expect(long.length).toBeLessThanOrEqual(MAX_MESSAGE_LENGTH)
    expect(long).toContain("…</blockquote>")
  })

  it("lists phones for /status", () => {
    const html = statusMessage(
      [
        { name: "Pixel 8", online: true, lastSeenAt: AT, sims: ["Support line (+1 555 555 0142)", "SIM 1"] },
        { name: "Galaxy A15", online: false, lastSeenAt: AT, sims: [] }
      ],
      "UTC"
    )
    expect(html).toBe("● <b>Pixel 8</b> · online\n   Support line (+1 555 555 0142)\n   SIM 1\n○ <b>Galaxy A15</b> · offline since 19:32")
    expect(statusMessage([], "UTC")).toMatch(/No phones/)
    expect(statusMessage([{ name: "Tecno", online: false, presence: "asleep", lastSeenAt: AT, sims: [] }], "UTC")).toBe(
      "○ <b>Tecno</b> · asleep, wakes when a text arrives, last seen 19:32"
    )
  })

  it("says when a phone needs an app update", () => {
    expect(statusMessage([{ name: "Old Galaxy", online: false, presence: "update_required", lastSeenAt: AT, sims: [] }], "UTC")).toBe(
      "○ <b>Old Galaxy</b> · update required: its Simline app is too old to send or receive. Update it on the device"
    )
    expect(updateRequiredAlert("Old <Galaxy>")).toMatch(/^<b>Old &lt;Galaxy&gt; needs an app update<\/b>\n.*update the Simline app/)
  })
})
