import { describe, expect, it } from "vitest"
import { countSms } from "./sms"

describe("countSms", () => {
  it("counts an empty text as zero parts", () => {
    expect(countSms("")).toMatchObject({ encoding: "GSM-7", units: 0, parts: 0, perPart: 160 })
  })

  it("fits 160 GSM-7 characters in one SMS and splits at 153 after that", () => {
    expect(countSms("a".repeat(160))).toMatchObject({ encoding: "GSM-7", parts: 1, perPart: 160, remaining: 0 })
    expect(countSms("a".repeat(161))).toMatchObject({ parts: 2, perPart: 153, remaining: 306 - 161 })
    expect(countSms("a".repeat(306))).toMatchObject({ parts: 2 })
    expect(countSms("a".repeat(307))).toMatchObject({ parts: 3 })
  })

  it("counts extension characters as two septets", () => {
    expect(countSms("€")).toMatchObject({ encoding: "GSM-7", units: 2 })
    expect(countSms("{}".repeat(40))).toMatchObject({ units: 160, parts: 1 })
    expect(countSms(`${"[".repeat(80)}a`)).toMatchObject({ units: 161, parts: 2 })
  })

  it("keeps GSM accents like é and ñ in GSM-7", () => {
    expect(countSms("Café mañana à 9h").encoding).toBe("GSM-7")
  })

  it("switches to UCS-2 for emoji or non-GSM letters: 70 single, 67 per part", () => {
    expect(countSms("Thanks 👋")).toMatchObject({ encoding: "UCS-2", units: 9, parts: 1, perPart: 70 })
    expect(countSms("ሰላም".repeat(23) + "ሰ")).toMatchObject({ encoding: "UCS-2", units: 70, parts: 1 })
    expect(countSms("ሰ".repeat(71))).toMatchObject({ parts: 2, perPart: 67 })
    expect(countSms("ç".repeat(135))).toMatchObject({ encoding: "UCS-2", parts: 3 })
  })
})
