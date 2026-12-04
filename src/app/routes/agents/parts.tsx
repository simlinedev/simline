import { Check, Copy, TriangleAlert } from "lucide-react"
import { useEffect, useId, useState } from "react"
import { type ClientId, MCP_URL, SNIPPETS } from "./snippets"

/** Copy-to-clipboard with a short "Copied" confirmation. */
export const CopyButton = ({
  value,
  label,
  variant = "secondary"
}: {
  readonly value: string
  readonly label: string
  readonly variant?: "secondary" | "ghost" | "on-ink"
}) => {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const id = window.setTimeout(() => setCopied(false), 1500)
    return () => window.clearTimeout(id)
  }, [copied])
  return (
    <button
      type="button"
      className={`btn btn-sm ${variant === "on-ink" ? "btn-on-ink" : variant === "ghost" ? "btn-ghost" : "btn-secondary"}`}
      aria-label={copied ? "Copied" : label}
      onClick={() => {
        void navigator.clipboard?.writeText(value).then(() => setCopied(true))
      }}
    >
      {copied ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
      {copied ? "Copied" : "Copy"}
    </button>
  )
}

/** The agent's key, shown once after create / rotate. */
export const KeyReveal = ({ agentKey }: { readonly agentKey: string }) => (
  <div className="key-reveal">
    <div className="key-reveal-row">
      <code className="key-value" data-testid="agent-key">
        {agentKey}
      </code>
      <CopyButton value={agentKey} label="Copy key" />
    </div>
    <p className="key-reveal-note">
      <TriangleAlert size={14} aria-hidden />
      Copy it now. Simline only stores a hash, so this key can't be shown again.
    </p>
  </div>
)

/** Config for Claude Desktop / Claude Code / Cursor, with the key filled in when we have it. */
export const ConnectSnippets = ({ agentKey }: { readonly agentKey: string }) => {
  const [active, setActive] = useState<ClientId>("claude-desktop")
  const baseId = useId()
  const snippet = SNIPPETS.find((s) => s.id === active) ?? SNIPPETS[0]
  if (!snippet) return null
  const code = snippet.code(agentKey)
  return (
    <div className="snippets">
      <div className="tabs" role="tablist" aria-label="MCP client">
        {SNIPPETS.map((s) => (
          <button
            key={s.id}
            type="button"
            role="tab"
            id={`${baseId}-${s.id}`}
            aria-selected={s.id === active}
            aria-controls={`${baseId}-panel`}
            className="tab"
            onClick={() => setActive(s.id)}
          >
            {s.label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`${baseId}-panel`} aria-labelledby={`${baseId}-${active}`} className="snippet">
        <div className="snippet-head">
          <span className="snippet-where">{snippet.where}</span>
          <CopyButton value={code} label={`Copy ${snippet.label} config`} variant="ghost" />
        </div>
        <pre className="code-block" data-testid="snippet-code">
          <code>{code}</code>
        </pre>
      </div>
    </div>
  )
}

/** The MCP URL on a dark panel (Paper 13), with copy. */
export const McpUrl = () => (
  <div className="mcp-url">
    <code>{MCP_URL}</code>
    <CopyButton value={MCP_URL} label="Copy MCP server URL" variant="on-ink" />
  </div>
)

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" })

/** "3 minutes ago", "in 52 minutes". */
export const fromNow = (iso: string, now = Date.now()): string => {
  const diff = Date.parse(iso) - now
  const abs = Math.abs(diff)
  if (abs < 45_000) return diff < 0 ? "just now" : "in a moment"
  if (abs < 3_600_000) return relative.format(Math.round(diff / 60_000), "minute")
  if (abs < 86_400_000) return relative.format(Math.round(diff / 3_600_000), "hour")
  return relative.format(Math.round(diff / 86_400_000), "day")
}
