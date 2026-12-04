import { describe, expect, it } from "vitest"
import { renderEmail } from "./render.js"
import { firstDeliveredEmail, phoneUnreachableEmail, weeklySummaryEmail, welcomeEmail } from "./templates.js"

const footer = {
  reason: "You're getting this because you created a Simline account.",
  unsubscribe: { label: "Unsubscribe", url: "https://api.simline.dev/v1/notifications/unsubscribe?t=a&b" },
  preferencesUrl: "https://app.simline.dev/account/notifications"
}

const all = [
  welcomeEmail({ name: "Maya Okafor", appUrl: "https://app.simline.dev" }),
  phoneUnreachableEmail({ name: "Maya Okafor", deviceName: "Front desk", platform: "android", since: Date.parse("2026-11-28T10:00:00Z"), deviceUrl: "https://app.simline.dev/devices/dev_1" }),
  phoneUnreachableEmail({ name: null, deviceName: "Maya's MacBook", platform: "macos", since: Date.parse("2026-11-28T10:00:00Z"), deviceUrl: "https://app.simline.dev/devices/dev_2" }),
  firstDeliveredEmail({ name: "Maya", contact: "+15550100142", deviceName: "Front desk", delivered: true, appUrl: "https://app.simline.dev", workspaceQuery: "" }),
  weeklySummaryEmail({
    name: "Maya",
    from: Date.parse("2026-11-23T00:00:00Z"),
    to: Date.parse("2026-11-30T00:00:00Z"),
    workspaces: [
      { name: "Shop", sent: 12, delivered: 11, failed: 1, received: 4, phones: 1, extraFacts: [["This month", "140 texts"]], url: "https://app.simline.dev/messages" }
    ]
  })
]

describe("email templates", () => {
  it("render every email as text and HTML with the same links and the footer", () => {
    for (const content of all) {
      const email = renderEmail(content, footer)
      expect(email.subject.length).toBeGreaterThan(5)
      expect(email.text).toContain(footer.reason)
      expect(email.text).toContain(footer.unsubscribe.url)
      expect(email.html).toContain(footer.unsubscribe.url.replace("&", "&amp;"))
      for (const [, url] of email.text.matchAll(/(https:\/\/\S+)/g)) expect(email.html).toContain((url ?? "").replace(/&/g, "&amp;"))
      expect(email.html).not.toMatch(/<img|<script|gradient/i)
      expect(email.text).not.toMatch(/undefined|null|NaN/)
    }
  })

  it("escape names and device names in HTML", () => {
    const email = renderEmail(
      phoneUnreachableEmail({ name: "<b>x</b>", deviceName: `Bob's "phone" <script>`, platform: "android", since: 0, deviceUrl: "https://app.simline.dev/d?a=1&b=2" }),
      footer
    )
    expect(email.html).not.toContain("<script>")
    expect(email.html).toContain("Bob&#39;s &quot;phone&quot; &lt;script&gt;")
    expect(email.html).toContain('href="https://app.simline.dev/d?a=1&amp;b=2"')
    expect(email.text).toContain(`Bob's "phone" <script> stopped answering`)
  })

  it("greet by first name, or plainly without one", () => {
    expect(renderEmail(all[0]!, footer).text.startsWith("Hi Maya,")).toBe(true)
    expect(renderEmail(all[2]!, footer).text.startsWith("Hi,")).toBe(true)
  })
})
