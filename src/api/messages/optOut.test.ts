import { describe, expect, it } from "vitest"
import { classifyOptKeyword } from "./optOut.js"

describe("classifyOptKeyword", () => {
  it("recognises every stop word as the whole message, any case", () => {
    for (const body of ["STOP", "stop", " Stop ", "Stop.", "UNSUBSCRIBE", "end", "Quit", "cancel", "STOPALL", "arret", "ARRÊT", "Arrêt !", "SAIR", "sair", "Parar.", "cancelar", "Descadastrar"]) {
      expect(classifyOptKeyword(body), body).toMatchObject({ kind: "stop" })
    }
  })

  it("normalises the keyword it records", () => {
    expect(classifyOptKeyword("arrêt")).toEqual({ kind: "stop", keyword: "ARRÊT" })
    expect(classifyOptKeyword("Unsubscribe")).toEqual({ kind: "stop", keyword: "UNSUBSCRIBE" })
    expect(classifyOptKeyword("Sair!")).toEqual({ kind: "stop", keyword: "SAIR" })
  })

  it("recognises START and UNSTOP", () => {
    expect(classifyOptKeyword("start")).toEqual({ kind: "start", keyword: "START" })
    expect(classifyOptKeyword("UNSTOP")).toEqual({ kind: "start", keyword: "UNSTOP" })
  })

  it("ignores the words inside a longer message", () => {
    for (const body of ["Please stop by tomorrow", "Don't cancel my order", "stop it", "The end?", "START time is 9", ""]) {
      expect(classifyOptKeyword(body), body).toBeNull()
    }
  })
})
