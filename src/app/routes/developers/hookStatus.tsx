import type { Webhook } from "../../api/webhooks"
import { formatAgo } from "../../lib/format"

export type HookTone = "ok" | "failing" | "off"

/** "Active", "Failing since 2 hours ago", "Disabled", "Disabled · kept failing". */
export const webhookStatus = (hook: Webhook, now = Date.now()): { readonly tone: HookTone; readonly text: string } => {
  if (!hook.enabled) {
    return hook.disabledReason === "failing" ? { tone: "failing", text: "Disabled · kept failing" } : { tone: "off", text: "Disabled" }
  }
  if (hook.failingSince) return { tone: "failing", text: `Failing since ${formatAgo(Date.parse(hook.failingSince), now)}` }
  return { tone: "ok", text: "Active" }
}

export const HookStatus = ({ hook }: { readonly hook: Webhook }) => {
  const status = webhookStatus(hook)
  return (
    <span className="hook-status" data-tone={status.tone}>
      <span className="hook-status-dot" aria-hidden />
      {status.text}
    </span>
  )
}
