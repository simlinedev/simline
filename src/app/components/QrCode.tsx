import { useMemo } from "react"
import { encode } from "uqr"

/** A QR code as one crisp SVG path (no canvas, scales to its box). */
export const QrCode = ({ value, label }: { readonly value: string; readonly label: string }) => {
  const { size, path } = useMemo(() => {
    const qr = encode(value, { ecc: "M", border: 0 })
    let d = ""
    qr.data.forEach((row, y) =>
      row.forEach((dark, x) => {
        if (dark) d += `M${x} ${y}h1v1h-1z`
      })
    )
    return { size: qr.size, path: d }
  }, [value])
  return (
    <svg viewBox={`0 0 ${size} ${size}`} role="img" aria-label={label} shapeRendering="crispEdges">
      <path d={path} fill="var(--qr-ink)" />
    </svg>
  )
}
