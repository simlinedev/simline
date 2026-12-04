import { useQuery } from "@tanstack/react-query"
import { Check, Copy, RefreshCw } from "lucide-react"
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react"
import { devicesQuery, useCreatePairingCode } from "../api/queries"
import type { Device } from "../api/schemas"
import { Dialog } from "../components/Dialog"
import { IPHONE_DELIVERY_NOTE, isIphoneViaMac } from "../components/DeviceBits"
import { ErrorAlert } from "../components/ErrorAlert"
import { pairingDeadline, PairingCountdown, useRemaining } from "../components/PairingCountdown"
import { QrCode } from "../components/QrCode"
import { ANDROID_APP_NAME, ANDROID_APP_SOURCE, ANDROID_APP_URL, macPairCommand, pairingQrValue, pairingServer } from "../lib/config"
import { deviceModel } from "../lib/format"
import { extensions } from "../extensions"

export type PairKind = "android" | "iphone"

const KINDS: ReadonlyArray<{ readonly id: PairKind; readonly label: string }> = [
  { id: "android", label: "Android phone" },
  { id: "iphone", label: "iPhone (with a Mac)" }
]

const DESCRIPTIONS: Record<PairKind, string> = {
  android: "The phone's own SIM sends and receives your messages.",
  iphone: "Simline for Mac sends and receives your iPhone's texts from your Mac."
}

/**
 * Creates a pairing code as soon as it opens and watches the device list until a new device
 * shows up. Two tabs share the code: an Android phone (scan the QR code or type the code in
 * the app) and an iPhone through Simline for Mac (Text Message Forwarding + the Mac app).
 */
export const PairDialog = ({
  workspaceId,
  knownDeviceIds,
  onClose,
  initialKind = "android"
}: {
  readonly workspaceId: string
  readonly knownDeviceIds: ReadonlySet<string>
  readonly onClose: () => void
  readonly initialKind?: PairKind
}) => {
  const create = useCreatePairingCode(workspaceId)
  const server = pairingServer()
  const [receivedAt, setReceivedAt] = useState(0)
  const [kind, setKind] = useState<PairKind>(initialKind)
  const started = useRef(false)
  const tabsId = useId()

  const newCode = () => create.mutate(undefined, { onSuccess: () => setReceivedAt(Date.now()) })

  useEffect(() => {
    // Once per open, also under StrictMode's double effect run.
    if (started.current) return
    started.current = true
    newCode()
  }, [])

  const code = create.data
  const deadline = code ? pairingDeadline(code.expiresAt, receivedAt) : 0
  const remaining = useRemaining(deadline)
  const live = code !== undefined && remaining > 0

  // Poll while the code is live, until a device we hadn't seen shows up.
  const devices = useQuery({
    ...devicesQuery(workspaceId),
    refetchInterval: (query) => (live && !query.state.data?.some((d) => !knownDeviceIds.has(d.id)) ? 3000 : false)
  })
  const paired: Device | undefined = useMemo(
    () => devices.data?.find((d) => !knownDeviceIds.has(d.id)),
    [devices.data, knownDeviceIds]
  )

  const footer = (
    <>
      <span className="hint">Each code works once, for 5 minutes.</span>
      <button type="button" className={paired ? "btn btn-primary" : "btn btn-secondary"} onClick={onClose}>
        {paired ? "Done" : "Cancel"}
      </button>
    </>
  )

  const status = (
    <PairStatus
      kind={kind}
      paired={paired}
      live={live}
      hasCode={code !== undefined}
      pending={create.isPending}
      onNewCode={newCode}
    />
  )

  return (
    <Dialog title="Pair a phone" description={DESCRIPTIONS[kind]} onClose={onClose} footer={footer}>
      <KindTabs id={tabsId} value={kind} onChange={setKind} />
      <div role="tabpanel" id={`${tabsId}-panel`} aria-labelledby={`${tabsId}-${kind}`} className="pair-panel">
        {create.isError && extensions.errorNotice(create.error) ? (
          extensions.errorNotice(create.error)
        ) : create.isError ? (
          <div className="stack">
            <ErrorAlert error={create.error} />
            <div>
              <button type="button" className="btn btn-secondary" onClick={newCode}>
                <RefreshCw size={16} aria-hidden />
                Try again
              </button>
            </div>
          </div>
        ) : kind === "android" ? (
          <div className="pair">
            <div className="qr">
              <div className="qr-frame" data-expired={code !== undefined && !live}>
                {code ? <QrCode value={pairingQrValue(code)} label={`QR code for pairing code ${code.code}`} /> : <span className="faint">Creating code…</span>}
              </div>
              {code && !paired ? <PairingCountdown remainingMs={remaining} /> : null}
            </div>
            <div>
              <ol className="pair-steps">
                <Step n={1} title={`Install ${ANDROID_APP_NAME}`}>
                  Get it from{" "}
                  <a href={ANDROID_APP_URL} target="_blank" rel="noreferrer">
                    {ANDROID_APP_SOURCE}
                  </a>{" "}
                  on the phone with the SIM you want to use.
                </Step>
                <Step n={2} title="Scan this code in the app">
                  {server ? (
                    <>
                      Or type this server's address, <code>{server}</code>, and the code:
                    </>
                  ) : (
                    "Or type the code:"
                  )}
                  {code ? <CodeValue code={code.code} expired={!live} /> : <span className="skeleton" style={{ width: 160, height: 48, marginTop: 8 }} />}
                </Step>
                <Step n={3} title="Allow SMS permissions">
                  The app asks to send and receive SMS and to stay connected in the background.
                </Step>
              </ol>
              {status}
            </div>
          </div>
        ) : (
          <div className="pair pair-iphone">
            <div className="pair-code-card">
              <span className="pair-code-label">Pairing code</span>
              {code ? <CodeValue code={code.code} expired={!live} /> : <span className="skeleton" style={{ width: 160, height: 48 }} />}
              {code && !paired ? <PairingCountdown remainingMs={remaining} /> : null}
            </div>
            <div>
              <ol className="pair-steps">
                <Step n={1} title="Turn on Text Message Forwarding">
                  On your iPhone, open Settings → Apps → Messages → Text Message Forwarding and turn on your Mac. Your Mac and
                  iPhone need the same Apple Account.
                </Step>
                <Step n={2} title="Install Simline for Mac">
                  On the Mac, open Terminal and run:
                  {code ? (
                    <CommandValue command={macPairCommand(code.code)} expired={!live} />
                  ) : (
                    <span className="skeleton" style={{ width: 240, height: 40, marginTop: 8 }} />
                  )}
                </Step>
                <Step n={3} title="Keep the Mac awake">
                  Leave it on, online and signed in to Messages: your iPhone's texts go out and come in through it.
                </Step>
              </ol>
              <p className="pair-note">{IPHONE_DELIVERY_NOTE}</p>
              {status}
            </div>
          </div>
        )}
      </div>
    </Dialog>
  )
}

const KindTabs = ({ id, value, onChange }: { readonly id: string; readonly value: PairKind; readonly onChange: (kind: PairKind) => void }) => (
  <div className="pair-tabs" role="tablist" aria-label="What are you pairing?">
    {KINDS.map((k, i) => (
      <button
        key={k.id}
        id={`${id}-${k.id}`}
        type="button"
        role="tab"
        className="pair-tab"
        aria-selected={k.id === value}
        aria-controls={`${id}-panel`}
        tabIndex={k.id === value ? 0 : -1}
        onClick={() => onChange(k.id)}
        onKeyDown={(e) => {
          if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return
          e.preventDefault()
          const n = (i + (e.key === "ArrowRight" ? 1 : KINDS.length - 1)) % KINDS.length
          const next = KINDS[n]
          if (!next) return
          onChange(next.id)
          e.currentTarget.parentElement?.querySelectorAll<HTMLElement>("[role=tab]")[n]?.focus()
        }}
      >
        {k.label}
      </button>
    ))}
  </div>
)

const Step = ({ n, title, children }: { readonly n: number; readonly title: string; readonly children: ReactNode }) => (
  <li className="pair-step">
    <span className="pair-step-num" aria-hidden>
      {n}
    </span>
    <div>
      <p className="pair-step-title">{title}</p>
      <div className="pair-step-text">{children}</div>
    </div>
  </li>
)

/** `npx @simline/mac@latest pair CODE`, copyable. */
const CommandValue = ({ command, expired }: { readonly command: string; readonly expired: boolean }) => {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const id = window.setTimeout(() => setCopied(false), 1500)
    return () => window.clearTimeout(id)
  }, [copied])
  return (
    <div className="command" data-expired={expired}>
      <code className="command-text">{command}</code>
      {!expired ? (
        <button
          type="button"
          className="icon-btn"
          aria-label={copied ? "Copied" : "Copy command"}
          onClick={() => {
            void navigator.clipboard?.writeText(command).then(() => setCopied(true))
          }}
        >
          {copied ? <Check size={16} aria-hidden /> : <Copy size={16} aria-hidden />}
        </button>
      ) : null}
    </div>
  )
}

const CodeValue = ({ code, expired }: { readonly code: string; readonly expired: boolean }) => {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const id = window.setTimeout(() => setCopied(false), 1500)
    return () => window.clearTimeout(id)
  }, [copied])
  return (
    <div className="code">
      <span className="code-value" aria-label={`Pairing code ${code.split("").join(" ")}`} style={expired ? { opacity: 0.4, textDecoration: "line-through" } : undefined}>
        <span aria-hidden>{code.slice(0, 3)}</span>
        <span aria-hidden>{code.slice(3)}</span>
      </span>
      {!expired ? (
        <button
          type="button"
          className="icon-btn"
          aria-label={copied ? "Copied" : "Copy code"}
          onClick={() => {
            void navigator.clipboard?.writeText(code).then(() => setCopied(true))
          }}
        >
          {copied ? <Check size={16} aria-hidden /> : <Copy size={16} aria-hidden />}
        </button>
      ) : null}
    </div>
  )
}

const PairStatus = ({
  kind,
  paired,
  live,
  hasCode,
  pending,
  onNewCode
}: {
  readonly kind: PairKind
  readonly paired: Device | undefined
  readonly live: boolean
  readonly hasCode: boolean
  readonly pending: boolean
  readonly onNewCode: () => void
}) => {
  if (paired) {
    return (
      <div className="pair-status" data-state="paired" role="status">
        <Check size={16} aria-hidden style={{ color: "var(--accent-text)" }} />
        <span>
          {isIphoneViaMac(paired) ? (
            <>
              <strong>{paired.name}</strong> is paired. Your iPhone's texts now go through it.
            </>
          ) : (
            <>
              <strong>{paired.name}</strong> is paired ({deviceModel(paired.manufacturer, paired.model)}).
            </>
          )}
        </span>
      </div>
    )
  }
  if (hasCode && !live) {
    return (
      <div className="pair-status" role="status">
        <span>Codes work for 5 minutes and only once.</span>
        <button type="button" className="btn btn-secondary btn-sm" style={{ marginLeft: "auto" }} onClick={onNewCode} disabled={pending}>
          <RefreshCw size={14} aria-hidden />
          New code
        </button>
      </div>
    )
  }
  return (
    <div className="pair-status" role="status">
      <span className="dot dot-live" aria-hidden />
      <span>{hasCode ? (kind === "iphone" ? "Waiting for the Mac…" : "Waiting for the phone…") : "Creating a pairing code…"}</span>
    </div>
  )
}
