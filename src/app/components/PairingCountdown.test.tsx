import { act, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { PAIRING_CODE_TTL_MS, pairingDeadline, PairingCountdown, useRemaining } from "./PairingCountdown"

const Harness = ({ deadline }: { readonly deadline: number }) => <PairingCountdown remainingMs={useRemaining(deadline)} />

describe("pairingDeadline", () => {
  const receivedAt = Date.parse("2026-11-27T12:00:00Z")

  it("uses the server's expiry when the clocks agree", () => {
    expect(pairingDeadline("2026-11-27T12:04:58Z", receivedAt)).toBe(Date.parse("2026-11-27T12:04:58Z"))
  })

  it("falls back to the 5-minute TTL when the clocks are skewed", () => {
    expect(pairingDeadline("2026-11-27T11:58:00Z", receivedAt)).toBe(receivedAt + PAIRING_CODE_TTL_MS)
    expect(pairingDeadline("2026-11-27T13:00:00Z", receivedAt)).toBe(receivedAt + PAIRING_CODE_TTL_MS)
    expect(pairingDeadline("not a date", receivedAt)).toBe(receivedAt + PAIRING_CODE_TTL_MS)
  })
})

describe("PairingCountdown", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse("2026-11-27T12:00:00Z"))
  })
  afterEach(() => vi.useRealTimers())

  it("counts down every second and says when the code expired", () => {
    render(<Harness deadline={Date.now() + PAIRING_CODE_TTL_MS} />)
    expect(screen.getByText(/Code expires in/).textContent).toBe("Code expires in 5:00")

    act(() => vi.advanceTimersByTime(1_000))
    expect(screen.getByText(/Code expires in/).textContent).toBe("Code expires in 4:59")

    act(() => vi.advanceTimersByTime(4 * 60_000 + 40_000))
    const urgent = screen.getByText(/Code expires in/)
    expect(urgent.textContent).toBe("Code expires in 0:19")
    expect(urgent.getAttribute("data-urgent")).toBe("true")

    act(() => vi.advanceTimersByTime(20_000))
    expect(screen.getByRole("status").textContent).toBe("Code expired")
  })
})
