import { useEffect, useRef, useState } from "react"

interface TurnstileOptions {
  readonly sitekey: string
  readonly action?: string
  readonly theme?: "auto" | "light" | "dark"
  readonly size?: "normal" | "flexible" | "compact"
  readonly callback: (token: string) => void
  readonly "expired-callback": () => void
  readonly "error-callback": () => void
}

interface TurnstileApi {
  render(container: HTMLElement, options: TurnstileOptions): string
  reset(widgetId: string): void
  remove(widgetId: string): void
}

declare global {
  interface Window {
    turnstile?: TurnstileApi
  }
}

const SCRIPT_URL = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"
let scriptPromise: Promise<TurnstileApi> | null = null

const loadTurnstile = (): Promise<TurnstileApi> => {
  if (window.turnstile) return Promise.resolve(window.turnstile)
  scriptPromise ??= new Promise<TurnstileApi>((resolve, reject) => {
    const script = document.createElement("script")
    script.src = SCRIPT_URL
    script.async = true
    script.onload = () => (window.turnstile ? resolve(window.turnstile) : reject(new Error("turnstile missing")))
    script.onerror = () => {
      scriptPromise = null
      reject(new Error("turnstile failed to load"))
    }
    document.head.appendChild(script)
  })
  return scriptPromise
}

/**
 * Cloudflare Turnstile, rendered explicitly. Reports the current token (null when it
 * expires or fails). Bump `resetKey` to ask for a fresh token after a failed submit:
 * tokens are single use.
 */
export const Turnstile = ({
  siteKey,
  onToken,
  resetKey
}: {
  readonly siteKey: string
  readonly onToken: (token: string | null) => void
  readonly resetKey: number
}) => {
  const container = useRef<HTMLDivElement>(null)
  const widgetId = useRef<string | null>(null)
  const onTokenRef = useRef(onToken)
  onTokenRef.current = onToken
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let cancelled = false
    loadTurnstile().then(
      (turnstile) => {
        if (cancelled || !container.current) return
        widgetId.current = turnstile.render(container.current, {
          sitekey: siteKey,
          action: "sign-in",
          theme: "auto",
          size: "flexible",
          callback: (token) => onTokenRef.current(token),
          "expired-callback": () => onTokenRef.current(null),
          "error-callback": () => onTokenRef.current(null)
        })
      },
      () => {
        if (!cancelled) setFailed(true)
      }
    )
    return () => {
      cancelled = true
      if (widgetId.current && window.turnstile) window.turnstile.remove(widgetId.current)
      widgetId.current = null
    }
  }, [siteKey])

  useEffect(() => {
    if (resetKey > 0 && widgetId.current && window.turnstile) {
      onTokenRef.current(null)
      window.turnstile.reset(widgetId.current)
    }
  }, [resetKey])

  if (failed) {
    return (
      <p className="hint" role="alert">
        The bot check (Cloudflare Turnstile) didn't load. Allow challenges.cloudflare.com and reload, or use Google or
        GitHub.
      </p>
    )
  }
  return <div ref={container} className="turnstile" />
}
