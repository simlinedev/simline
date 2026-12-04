import { describe, expect, it } from "vitest"
import { backOffice, frontDesk } from "./fixtures"
import { defaultFrom, fromOptions, sendSnippet, webhookUrlProblem } from "./snippets"

describe("webhookUrlProblem", () => {
  it("accepts https URLs", () => {
    expect(webhookUrlProblem("https://api.acme.dev/simline")).toBeNull()
    expect(webhookUrlProblem("  https://hooks.acme.dev/sms?x=1 ")).toBeNull()
  })

  it("refuses http, credentials, garbage and localhost", () => {
    expect(webhookUrlProblem("")).toMatch(/Enter the URL/)
    expect(webhookUrlProblem("acme.dev/hook")).toMatch(/full URL/)
    expect(webhookUrlProblem("http://acme.dev/hook")).toBe("Use an https:// URL.")
    expect(webhookUrlProblem("https://user:pw@acme.dev/hook")).toMatch(/credentials/)
    expect(webhookUrlProblem("https://localhost/hook")).toMatch(/localhost/)
  })

  it("allows local receivers when the API does (outside production)", () => {
    expect(webhookUrlProblem("http://localhost:8788/hook", true)).toBeNull()
    expect(webhookUrlProblem("http://127.0.0.1:8788/hook", true)).toBeNull()
    expect(webhookUrlProblem("http://acme.dev/hook", true)).toBe("Use an https:// URL.")
  })
})

describe("senders", () => {
  it("defaults to the first phone's default sender SIM", () => {
    expect(defaultFrom([frontDesk, backOffice])).toBe("sim_support")
    expect(defaultFrom([backOffice])).toBe("sim_back")
    expect(defaultFrom([])).toBe("auto")
    expect(defaultFrom([{ ...frontDesk, sims: [] }])).toBe("dev_front")
  })

  it("offers SIMs that can send, then auto", () => {
    expect(fromOptions([frontDesk, backOffice]).map((o) => o.value)).toEqual(["sim_support", "sim_back", "auto"])
    expect(fromOptions([frontDesk])[0]?.label).toBe("Front desk · Support line · SIM 1 (+1 212 555 0142)")
  })
})

describe("sendSnippet", () => {
  const example = { from: "sim_support", to: "+12125550142", body: "It's ready" }

  it("quotes values safely for the shell", () => {
    const curl = sendSnippet("curl", example)
    expect(curl).toContain(`"body": "It\\u0027s ready"`)
    expect(curl).not.toMatch(/It's/)
  })

  it("puts the sender in every language", () => {
    for (const language of ["curl", "node", "python"] as const) expect(sendSnippet(language, example)).toContain(`"sim_support"`)
  })
})
