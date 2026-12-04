import { Check, Copy, TriangleAlert } from "lucide-react"
import { type ReactNode, useEffect, useId, useRef, useState } from "react"
import { Dialog } from "../../components/Dialog"
import { VERIFY_SNIPPETS, type VerifyLanguage } from "./snippets"

/** Copies `text`; says "Copied" for a moment. */
export const CopyButton = ({
  text,
  label = "Copy",
  what,
  variant = "secondary"
}: {
  readonly text: string
  readonly label?: string
  /** For screen readers: "Copy API key". */
  readonly what?: string
  readonly variant?: "secondary" | "ghost" | "on-code"
}) => {
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current)
  }, [])
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      if (timer.current) clearTimeout(timer.current)
      timer.current = setTimeout(() => setCopied(false), 1600)
    } catch {
      // Clipboard blocked (insecure context, permissions): the text stays selectable.
    }
  }
  const className = variant === "on-code" ? "code-copy" : `btn btn-sm ${variant === "ghost" ? "btn-ghost" : "btn-secondary"}`
  return (
    <button type="button" className={className} onClick={() => void copy()} aria-label={what ? `${copied ? "Copied" : label} ${what}` : undefined}>
      {copied ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
      <span aria-live="polite">{copied ? "Copied" : label}</span>
    </button>
  )
}

/** Segmented tabs over code samples. */
export const CodeTabs = <T extends string>({
  tabs,
  value,
  onChange,
  label
}: {
  readonly tabs: ReadonlyArray<{ readonly id: T; readonly label: string }>
  readonly value: T
  readonly onChange: (id: T) => void
  readonly label: string
}) => (
  <div className="seg" role="tablist" aria-label={label}>
    {tabs.map((t) => (
      <button
        key={t.id}
        type="button"
        role="tab"
        className="seg-item"
        aria-selected={t.id === value}
        tabIndex={t.id === value ? 0 : -1}
        onClick={() => onChange(t.id)}
        onKeyDown={(e) => {
          if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return
          const i = tabs.findIndex((x) => x.id === value)
          const n = (i + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length
          const next = tabs[n]
          if (!next) return
          onChange(next.id)
          e.currentTarget.parentElement?.querySelectorAll<HTMLElement>("[role=tab]")[n]?.focus()
        }}
      >
        {t.label}
      </button>
    ))}
  </div>
)

/** Dark code panel: a caption and copy button above the code. */
export const CodeBlock = ({ code, label, caption }: { readonly code: string; readonly label: string; readonly caption: string }) => (
  <div className="dev-code">
    <div className="code-bar">
      <span className="code-caption">{caption}</span>
      <CopyButton text={code} what={label} variant="on-code" />
    </div>
    <pre tabIndex={0} aria-label={label}>
      <code>{code}</code>
    </pre>
  </div>
)

/** The secret in a monospace field with a copy button. Selecting it is one click. */
export const SecretField = ({ value, label }: { readonly value: string; readonly label: string }) => {
  const id = useId()
  return (
    <div className="field">
      <label className="label" htmlFor={id}>
        {label}
      </label>
      <div className="secret-field">
        <input id={id} className="input mono" readOnly value={value} spellCheck={false} onFocus={(e) => e.currentTarget.select()} />
        <CopyButton text={value} what={label} />
      </div>
    </div>
  )
}

/** The one-time warning on every reveal. */
export const OnceWarning = ({ children }: { readonly children: ReactNode }) => (
  <div className="once-warning" role="note">
    <TriangleAlert size={16} aria-hidden />
    <div>
      <strong>You won't see this again.</strong> {children}
    </div>
  </div>
)

/**
 * Show-once dialog for an API key or webhook secret. The secret lives in the parent's state
 * only while this is mounted; closing it drops it.
 */
export const SecretDialog = ({
  title,
  description,
  secretLabel,
  secret,
  warning,
  children,
  onClose
}: {
  readonly title: string
  readonly description: ReactNode
  readonly secretLabel: string
  readonly secret: string
  readonly warning: ReactNode
  readonly children?: ReactNode
  readonly onClose: () => void
}) => (
  <Dialog
    title={title}
    description={description}
    onClose={onClose}
    footer={
      <button type="button" className="btn btn-primary" onClick={onClose}>
        Done
      </button>
    }
  >
    <div className="stack-lg">
      <OnceWarning>{warning}</OnceWarning>
      <SecretField value={secret} label={secretLabel} />
      {children}
    </div>
  </Dialog>
)

const VERIFY_TABS: ReadonlyArray<{ readonly id: VerifyLanguage; readonly label: string }> = [
  { id: "node", label: "Node" },
  { id: "python", label: "Python" }
]

/** How to check `Simline-Signature`, under a webhook secret. */
export const VerifySnippet = () => {
  const [language, setLanguage] = useState<VerifyLanguage>("node")
  return (
    <div className="stack">
      <div className="code-head">
        <div>
          <h3 className="subsection-title">Verify each request</h3>
          <p className="hint">
            Check <code className="mono">Simline-Signature</code> against the raw body before parsing it.
          </p>
        </div>
        <CodeTabs tabs={VERIFY_TABS} value={language} onChange={setLanguage} label="Verification language" />
      </div>
      <CodeBlock
        code={VERIFY_SNIPPETS[language]}
        label={`${language === "node" ? "Node" : "Python"} verification code`}
        caption={language === "node" ? "verify.mjs" : "verify.py"}
      />
    </div>
  )
}
