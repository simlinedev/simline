import { describe, expect, it } from "vitest"
import { canReply, contactBadge, defaultCountry, formatContact, parseRecipient } from "./phone"

describe("defaultCountry", () => {
  it("reads the region from the browser language", () => {
    expect(defaultCountry(["en-US"])).toBe("US")
    expect(defaultCountry(["am-ET", "en"])).toBe("ET")
    expect(defaultCountry(["en-GB"])).toBe("GB")
  })

  it("falls back to the likely region of a bare language", () => {
    expect(defaultCountry(["en"])).toBe("US")
  })

  it("is undefined without a usable language", () => {
    expect(defaultCountry([])).toBeUndefined()
    expect(defaultCountry(["not a tag!"])).toBeUndefined()
  })
})

describe("parseRecipient", () => {
  it("normalises any formatting to E.164", () => {
    expect(parseRecipient("+1 (212) 555-0142", "US")).toEqual({ ok: true, e164: "+12125550142", display: "+1 212 555 0142" })
    expect(parseRecipient("00 44 20 7946 0958", "US")).toMatchObject({ ok: true, e164: "+442079460958" })
  })

  it("reads national numbers in the default country", () => {
    expect(parseRecipient("212 555 0142", "US")).toMatchObject({ ok: true, e164: "+12125550142" })
    expect(parseRecipient("0911 234 567", "ET")).toMatchObject({ ok: true, e164: "+251911234567" })
  })

  it("needs a country code when the country is unknown", () => {
    expect(parseRecipient("212 555 0142", undefined)).toEqual({ ok: false, reason: "invalid" })
    expect(parseRecipient("+1 212 555 0142", undefined)).toMatchObject({ ok: true })
  })

  it("refuses empty, too short and non-numbers", () => {
    expect(parseRecipient("  ", "US")).toEqual({ ok: false, reason: "empty" })
    expect(parseRecipient("555 0142", "US")).toEqual({ ok: false, reason: "invalid" })
    expect(parseRecipient("maya@example.com", "US")).toEqual({ ok: false, reason: "invalid" })
  })
})

describe("contacts", () => {
  it("formats numbers and leaves sender names alone", () => {
    expect(formatContact("+12125550142")).toBe("+1 212 555 0142")
    expect(formatContact("ACME")).toBe("ACME")
  })

  it("only lets numbers be replied to", () => {
    expect(canReply("+12125550142")).toBe(true)
    expect(canReply("ACME")).toBe(false)
  })

  it("badges a number with its calling code", () => {
    expect(contactBadge("+12125550142")).toBe("+1")
    expect(contactBadge("+442079460958")).toBe("+44")
    expect(contactBadge("acme")).toBe("AC")
  })
})
