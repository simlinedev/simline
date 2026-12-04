import { useEffect, useState } from "react"
import { formatCountdown } from "../lib/format"

/** Pairing codes live 5 minutes (docs/protocol.md "Pairing"). */
export const PAIRING_CODE_TTL_MS = 5 * 60 * 1000

/**
 * When the code expires on this browser's clock. The server's `expiresAt` is on its clock;
 * if the two disagree by more than a few seconds, trust the known TTL from when the code
 * arrived instead, so a skewed laptop clock can't show "expired" for a live code.
 */
export const pairingDeadline = (expiresAt: string, receivedAt: number): number => {
  const ttl = Date.parse(expiresAt) - receivedAt
  return Number.isFinite(ttl) && ttl > 0 && ttl <= PAIRING_CODE_TTL_MS + 5_000 ? receivedAt + ttl : receivedAt + PAIRING_CODE_TTL_MS
}

/** Milliseconds left until `deadline`, ticking every second; 0 once it passes. */
export const useRemaining = (deadline: number): number => {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    setNow(Date.now())
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [deadline])
  return Math.max(0, deadline - now)
}

export const PairingCountdown = ({ remainingMs }: { readonly remainingMs: number }) =>
  remainingMs > 0 ? (
    <p className="countdown" data-urgent={remainingMs <= 30_000}>
      Code expires in <span className="num">{formatCountdown(remainingMs)}</span>
    </p>
  ) : (
    <p className="countdown" data-urgent="true" role="status">
      Code expired
    </p>
  )
