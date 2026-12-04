import { useQuery } from "@tanstack/react-query"
import { Check, CircleAlert, Send } from "lucide-react"
import { type FormEvent, useId, useMemo, useState } from "react"
import { Link } from "react-router"
import { type Message, messageQuery, type MessageStatus, useSendMessage } from "../../api/messages"
import { devicesQuery } from "../../api/queries"
import { ErrorAlert } from "../../components/ErrorAlert"
import { defaultCountry, formatContact, parseRecipient } from "../messages/phone"
import { failureReason } from "../messages/status"
import { CodeBlock, CodeTabs } from "./bits"
import { defaultFrom, EXAMPLE_BODY, EXAMPLE_TO, fromOptions, type Language, LANGUAGES, sendSnippet } from "./snippets"

/** How often the test text's status is polled until it settles. */
export const TEST_POLL_MS = 2_000

const FINAL: ReadonlyArray<MessageStatus> = ["delivered", "failed"]

/** Curl / Node / Python for `POST /v1/messages`, plus a "send a test text" form that uses the session. */
export const Quickstart = ({ workspaceId }: { readonly workspaceId: string }) => {
  const devices = useQuery(devicesQuery(workspaceId))
  const options = useMemo(() => fromOptions(devices.data ?? []), [devices.data])
  const [language, setLanguage] = useState<Language>("curl")
  const [chosenFrom, setChosenFrom] = useState<string | null>(null)
  const from = chosenFrom !== null && options.some((o) => o.value === chosenFrom) ? chosenFrom : defaultFrom(devices.data ?? [])
  const [to, setTo] = useState("")
  const [body, setBody] = useState("Hello from Simline")
  const country = useMemo(() => defaultCountry(), [])
  const recipient = parseRecipient(to, country)
  const fromId = useId()

  const code = sendSnippet(language, {
    from,
    to: recipient.ok ? recipient.e164 : EXAMPLE_TO,
    body: body.trim() ? body : EXAMPLE_BODY
  })

  return (
    <section className="card card-muted" aria-labelledby="quickstart-title">
      <div className="card-head">
        <div>
          <h2 className="card-title" id="quickstart-title">
            Send your first message
          </h2>
        </div>
        <CodeTabs tabs={LANGUAGES} value={language} onChange={setLanguage} label="Language" />
      </div>
      <div className="card-body stack">
        <div className="field">
          <label className="label" htmlFor={fromId}>
            From
          </label>
          <select id={fromId} className="select" value={from} onChange={(e) => setChosenFrom(e.target.value)} disabled={devices.isPending}>
            {options.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </div>
        <CodeBlock code={code} label={`${LANGUAGES.find((l) => l.id === language)?.label ?? ""} example`} caption="POST /v1/messages" />
        <p className="hint">
          {from === "auto" ? (
            <>
              <code className="mono">"from": "auto"</code> picks the least busy online phone.
            </>
          ) : (
            <>
              <code className="mono">from</code> pins the SIM; use <code className="mono">"auto"</code> to let Simline pick an online phone.
            </>
          )}{" "}
          {devices.data && devices.data.length === 0 ? (
            <>
              <Link to="/devices">Pair a phone</Link> to send.
            </>
          ) : null}
        </p>
      </div>
      <TestText
        workspaceId={workspaceId}
        from={from}
        to={to}
        onTo={setTo}
        body={body}
        onBody={setBody}
        recipientOk={recipient.ok}
        e164={recipient.ok ? recipient.e164 : null}
      />
    </section>
  )
}

const TestText = ({
  workspaceId,
  from,
  to,
  onTo,
  body,
  onBody,
  recipientOk,
  e164
}: {
  readonly workspaceId: string
  readonly from: string
  readonly to: string
  readonly onTo: (v: string) => void
  readonly body: string
  readonly onBody: (v: string) => void
  readonly recipientOk: boolean
  readonly e164: string | null
}) => {
  const send = useSendMessage(workspaceId)
  const [touched, setTouched] = useState(false)
  const [sentId, setSentId] = useState<string | null>(null)
  const toProblem = recipientOk ? null : to.trim() ? "Enter a number with its country code, like +1 212 555 0142." : "Enter a number to text."
  const bodyProblem = body.trim() ? null : "Write something to send."

  const submit = (e: FormEvent) => {
    e.preventDefault()
    setTouched(true)
    if (toProblem || bodyProblem || !e164) return
    setSentId(null)
    send.mutate(
      { to: e164, body: body.trim(), from, idempotencyKey: `dash_test_${crypto.randomUUID()}` },
      { onSuccess: (message) => setSentId(message.id) }
    )
  }

  return (
    <form className="test-text" onSubmit={submit} noValidate aria-labelledby="test-text-title">
      <h3 className="subsection-title" id="test-text-title">
        Send a test text
      </h3>
      <p className="hint">Sends from the SIM above with your dashboard session. It counts toward your usage like any text.</p>
      <div className="test-text-fields">
        <div className="field">
          <label className="label" htmlFor="test-to">
            To
          </label>
          <input
            id="test-to"
            className="input"
            type="tel"
            inputMode="tel"
            autoComplete="off"
            placeholder="+1 212 555 0142"
            value={to}
            aria-invalid={touched && toProblem !== null}
            onChange={(e) => onTo(e.target.value)}
          />
        </div>
        <div className="field">
          <label className="label" htmlFor="test-body">
            Message
          </label>
          <input id="test-body" className="input" maxLength={1600} value={body} aria-invalid={touched && bodyProblem !== null} onChange={(e) => onBody(e.target.value)} />
        </div>
        <button type="submit" className="btn btn-primary test-text-send" disabled={send.isPending}>
          <Send size={16} aria-hidden />
          {send.isPending ? "Sending…" : "Send"}
        </button>
      </div>
      {touched && (toProblem || bodyProblem) ? <p className="field-error">{toProblem ?? bodyProblem}</p> : null}
      {send.isError ? (
        <ErrorAlert
          error={send.error}
          overrides={{
            no_device: "No phone can send right now. Check that a paired phone is online with sending turned on.",
            usage_limit: "This workspace reached today's sending limit."
          }}
        />
      ) : null}
      {sentId ? <LiveStatus workspaceId={workspaceId} messageId={sentId} /> : null}
    </form>
  )
}

const STEPS: ReadonlyArray<{ readonly status: MessageStatus; readonly label: string }> = [
  { status: "queued", label: "Queued" },
  { status: "dispatched", label: "Sent to phone" },
  { status: "accepted", label: "Phone sending" },
  { status: "sent", label: "Sent" },
  { status: "delivered", label: "Delivered" }
]

const rank = (status: MessageStatus) => STEPS.findIndex((s) => s.status === status)

/** Polls `GET /v1/messages/{id}` until delivered or failed. */
export const LiveStatus = ({ workspaceId, messageId }: { readonly workspaceId: string; readonly messageId: string }) => {
  const detail = useQuery({
    ...messageQuery(workspaceId, messageId),
    refetchInterval: (q) => (q.state.data && (FINAL.includes(q.state.data.status) || q.state.data.finalStatus === true) ? false : TEST_POLL_MS)
  })
  const message: Message | undefined = detail.data
  const status = message?.status ?? "queued"
  const failed = status === "failed"
  // An iPhone (through Simline for Mac) gets no delivery reports: Sent is where it ends.
  const finalSent = status === "sent" && message?.finalStatus === true
  const steps = finalSent ? STEPS.filter((s) => s.status !== "delivered") : STEPS
  // A failure lands after the last step it reached.
  const reached = failed ? Math.max(0, ...(detail.data?.events ?? []).map((e) => rank(e.state as MessageStatus))) : rank(status)

  return (
    <div className="live-status" role="status" aria-live="polite" aria-label="Test text status">
      <p className="live-status-head">
        {failed ? <CircleAlert size={16} aria-hidden /> : status === "delivered" || finalSent ? <Check size={16} aria-hidden /> : <span className="dot dot-live" aria-hidden />}
        <span>
          {failed
            ? `Failed · ${failureReason(message?.errorCode ?? null)}`
            : status === "delivered"
              ? `Delivered to ${formatContact(message?.contact ?? "")}`
              : finalSent
                ? `Sent to ${formatContact(message?.contact ?? "")}`
                : (STEPS[rank(status)]?.label ?? "Queued")}
        </span>
        <span className="mono faint live-status-id">{messageId}</span>
      </p>
      <ol className="steps-line" data-failed={failed}>
        {steps.map((step, i) => (
          <li key={step.status} data-done={i <= reached} data-current={i === reached && !failed} data-stop={failed && i === reached}>
            <span className="steps-line-dot" aria-hidden />
            <span className="steps-line-label">{step.label}</span>
          </li>
        ))}
      </ol>
      {detail.isError ? <ErrorAlert error={detail.error} /> : null}
    </div>
  )
}
