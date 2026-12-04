import "../developers/developers.css"
import "./onboarding.css"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { ArrowRight, Bot, Check, KeyRound, Laptop, MessageCircle, RefreshCw, Send, Smartphone, UserPlus } from "lucide-react"
import { type FormEvent, type ReactNode, useCallback, useEffect, useId, useMemo, useState } from "react"
import { Link, useNavigate } from "react-router"
import { messageQuery, useSendMessage } from "../../api/messages"
import { devicesQuery } from "../../api/queries"
import { ErrorAlert } from "../../components/ErrorAlert"
import { ANDROID_APP_URL } from "../../lib/config"
import { useWorkspaceContext } from "../../lib/workspace"
import { LiveStatus } from "../developers/Quickstart"
import { defaultCountry, parseRecipient } from "../messages/phone"
import { PairDialog } from "../PairDialog"
import { onboardingKeys, onboardingQuery, type OnboardingState, REQUIRED_STEPS, requiredDone, useDismissOnboarding, useReopenOnboarding } from "./api"

/** Where Simline for Mac is documented until the Mac app ships. */
export const MAC_APP_URL = "https://www.npmjs.com/package/@simline/mac"

type StepId = (typeof REQUIRED_STEPS)[number]

/** `/onboarding`: the "Get started" checklist. Shown on the dashboard until done or hidden. */
export const Onboarding = () => {
  const { workspace } = useWorkspaceContext()
  if (!workspace) return null
  return <OnboardingPage key={workspace.id} workspaceId={workspace.id} />
}

const OnboardingPage = ({ workspaceId }: { readonly workspaceId: string }) => {
  const state = useQuery(onboardingQuery(workspaceId))
  const dismiss = useDismissOnboarding()
  const navigate = useNavigate()

  const hide = () => dismiss.mutate(undefined, { onSuccess: () => void navigate("/", { replace: true }) })

  return (
    <div className="page onboarding">
      <div className="page-header">
        <div>
          <h1 className="page-title">Get started</h1>
          <p className="page-subtitle">From sign-up to your first delivered text in about two minutes.</p>
        </div>
        {state.data && !state.data.dismissedAt && !state.data.complete ? (
          <button type="button" className="btn btn-ghost" onClick={hide} disabled={dismiss.isPending}>
            Hide checklist
          </button>
        ) : null}
      </div>
      {dismiss.isError ? <ErrorAlert error={dismiss.error} /> : null}

      {state.isPending ? (
        <div className="ob-card" aria-busy="true" aria-label="Loading checklist">
          {[0, 1, 2].map((i) => (
            <div key={i} className="ob-step loading-row">
              <span className="skeleton" style={{ width: 28, height: 28, borderRadius: 14 }} />
              <span className="skeleton" style={{ width: "45%" }} />
            </div>
          ))}
        </div>
      ) : state.isError ? (
        <div className="stack">
          <ErrorAlert error={state.error} />
          <div>
            <button type="button" className="btn btn-secondary" onClick={() => void state.refetch()}>
              <RefreshCw size={16} aria-hidden />
              Retry
            </button>
          </div>
        </div>
      ) : (
        <Checklist workspaceId={workspaceId} state={state.data} onHide={hide} />
      )}
    </div>
  )
}

const STEP_TITLES: Record<StepId, string> = {
  app: "Install the app",
  phone: "Pair your phone",
  testText: "Send yourself a test text"
}

export const Checklist = ({
  workspaceId,
  state,
  onHide
}: {
  readonly workspaceId: string
  readonly state: OnboardingState
  readonly onHide: () => void
}) => {
  const qc = useQueryClient()
  const reopen = useReopenOnboarding()
  const done = requiredDone(state.steps)
  const firstOpen = REQUIRED_STEPS.find((s) => !state.steps[s]) ?? null
  const [open, setOpen] = useState<StepId | null>(firstOpen)
  // A step finishing opens the next one; the last one stays open so its result stays visible.
  useEffect(() => {
    if (firstOpen !== null) setOpen(firstOpen)
  }, [firstOpen])
  const refresh = useCallback(() => void qc.invalidateQueries({ queryKey: onboardingKeys.state(workspaceId) }), [qc, workspaceId])

  return (
    <div className="stack-lg">
      {state.dismissedAt ? (
        <div className="alert alert-note ob-hidden-note" role="status">
          <span>This checklist is hidden from your dashboard.</span>
          <button type="button" className="btn btn-secondary btn-sm" disabled={reopen.isPending} onClick={() => reopen.mutate()}>
            Show it again
          </button>
        </div>
      ) : null}

      {state.complete ? (
        <section className="ob-done" aria-labelledby="ob-done-title">
          <span className="ob-done-icon" aria-hidden>
            <Check size={20} />
          </span>
          <div>
            <h2 className="ob-done-title" id="ob-done-title">
              You're all set
            </h2>
            <p className="muted">Your phone is paired and your first text went through. Texts you send and receive show up in Messages.</p>
          </div>
          <div className="ob-done-actions">
            <Link to="/messages" className="btn btn-primary">
              Go to Messages
              <ArrowRight size={16} aria-hidden />
            </Link>
            {!state.dismissedAt ? (
              <button type="button" className="btn btn-secondary" onClick={onHide}>
                Hide checklist
              </button>
            ) : null}
          </div>
        </section>
      ) : null}

      <section className="ob-card" aria-labelledby="ob-steps-title">
        <div className="ob-card-head">
          <h2 className="ob-card-title" id="ob-steps-title">
            Your first text
          </h2>
          <span className="ob-progress-label">
            {done} of {REQUIRED_STEPS.length} done
          </span>
        </div>
        <div
          className="ob-progress"
          role="progressbar"
          aria-label="Checklist progress"
          aria-valuemin={0}
          aria-valuemax={REQUIRED_STEPS.length}
          aria-valuenow={done}
        >
          <span style={{ width: `${(done / REQUIRED_STEPS.length) * 100}%` }} />
        </div>
        <ol className="ob-steps">
          {REQUIRED_STEPS.map((id, i) => (
            <Step key={id} n={i + 1} id={id} done={state.steps[id]} open={open === id} onToggle={() => setOpen(open === id ? null : id)}>
              {id === "app" ? (
                <InstallStep onNext={() => setOpen("phone")} />
              ) : id === "phone" ? (
                <PairStep workspaceId={workspaceId} onPaired={refresh} />
              ) : (
                <TestTextStep workspaceId={workspaceId} hasPhone={state.steps.phone} onDelivered={refresh} />
              )}
            </Step>
          ))}
        </ol>
      </section>

      <section aria-labelledby="ob-next-title">
        <h2 className="section-title" id="ob-next-title">
          Next steps
        </h2>
        <p className="section-text">Optional, whenever you're ready.</p>
        <ul className="ob-next">
          <NextStep to="/developers" icon={<KeyRound size={18} />} title="Create an API key" text="Send texts from your own app or website." done={state.steps.apiKey} />
          <NextStep to="/agents" icon={<Bot size={18} />} title="Connect an AI agent" text="Let an assistant text for you, with your approval." done={state.steps.agent} />
          <NextStep
            to="/integrations/telegram"
            icon={<MessageCircle size={18} />}
            title="Connect Telegram"
            text="Read and answer texts from a Telegram chat."
            done={state.steps.telegram}
          />
          <NextStep to="/members" icon={<UserPlus size={18} />} title="Invite a teammate" text="Share the inbox with the people who answer." done={state.steps.teammate} />
        </ul>
      </section>
    </div>
  )
}

const Step = ({
  n,
  id,
  done,
  open,
  onToggle,
  children
}: {
  readonly n: number
  readonly id: StepId
  readonly done: boolean
  readonly open: boolean
  readonly onToggle: () => void
  readonly children: ReactNode
}) => {
  const bodyId = useId()
  return (
    <li className="ob-step" data-done={done} data-open={open}>
      <button type="button" className="ob-step-head" aria-expanded={open} aria-controls={bodyId} onClick={onToggle}>
        <span className="ob-step-mark" aria-hidden>
          {done ? <Check size={14} /> : n}
        </span>
        <span className="ob-step-title">{STEP_TITLES[id]}</span>
        <span className={done ? "ob-step-state ob-step-state-done" : "ob-step-state"}>{done ? "Done" : open ? "" : "To do"}</span>
      </button>
      {open ? (
        <div className="ob-step-body" id={bodyId}>
          {children}
        </div>
      ) : null}
    </li>
  )
}

const InstallStep = ({ onNext }: { readonly onNext: () => void }) => (
  <div className="stack">
    <p className="muted">Simline sends texts from a phone you already own, on its SIM and plan. Install it on that phone.</p>
    <div className="ob-options">
      <div className="ob-option">
        <span className="ob-option-icon" aria-hidden>
          <Smartphone size={18} />
        </span>
        <div>
          <p className="ob-option-title">Android phone</p>
          <p className="hint">Android 8 or later, with the SIM you want to text from.</p>
        </div>
        <a className="btn btn-primary btn-sm" href={ANDROID_APP_URL} target="_blank" rel="noreferrer">
          Get the Android app
        </a>
      </div>
      <div className="ob-option">
        <span className="ob-option-icon" aria-hidden>
          <Laptop size={18} />
        </span>
        <div>
          <p className="ob-option-title">iPhone</p>
          <p className="hint">Install Simline for Mac on the Mac that gets your iPhone's texts in Messages.</p>
        </div>
        <a className="btn btn-secondary btn-sm" href={MAC_APP_URL} target="_blank" rel="noreferrer">
          Get Simline for Mac
        </a>
      </div>
    </div>
    <div>
      <button type="button" className="btn btn-ghost btn-sm" onClick={onNext}>
        Installed? Pair it
        <ArrowRight size={14} aria-hidden />
      </button>
    </div>
  </div>
)

const PairStep = ({ workspaceId, onPaired }: { readonly workspaceId: string; readonly onPaired: () => void }) => {
  const devices = useQuery(devicesQuery(workspaceId))
  const [pairing, setPairing] = useState<ReadonlySet<string> | null>(null)
  return (
    <div className="stack">
      <p className="muted">Open Simline on the phone, then scan the code or type it in. It takes a few seconds.</p>
      <div>
        <button type="button" className="btn btn-primary" disabled={devices.isPending} onClick={() => setPairing(new Set((devices.data ?? []).map((d) => d.id)))}>
          <Smartphone size={16} aria-hidden />
          Pair a phone
        </button>
      </div>
      {pairing ? (
        <PairDialog
          workspaceId={workspaceId}
          knownDeviceIds={pairing}
          onClose={() => {
            setPairing(null)
            onPaired()
          }}
        />
      ) : null}
    </div>
  )
}

const TestTextStep = ({ workspaceId, hasPhone, onDelivered }: { readonly workspaceId: string; readonly hasPhone: boolean; readonly onDelivered: () => void }) => {
  const send = useSendMessage(workspaceId)
  const country = useMemo(() => defaultCountry(), [])
  const [to, setTo] = useState("")
  const [body, setBody] = useState("Hello from Simline")
  const [touched, setTouched] = useState(false)
  const [sentId, setSentId] = useState<string | null>(null)
  const recipient = parseRecipient(to, country)
  const toProblem = recipient.ok ? null : to.trim() ? "Enter your number with its country code, like +1 212 555 0142." : "Enter your mobile number."
  const toId = useId()
  const bodyId = useId()

  // Shares LiveStatus's cache entry: when the text settles, refresh the checklist.
  const sent = useQuery({ ...messageQuery(workspaceId, sentId ?? ""), enabled: sentId !== null })
  const settled = sent.data?.status === "delivered" || (sent.data?.status === "sent" && sent.data.finalStatus)
  useEffect(() => {
    if (settled) onDelivered()
  }, [settled, onDelivered])

  const submit = (e: FormEvent) => {
    e.preventDefault()
    setTouched(true)
    if (!recipient.ok || !body.trim()) return
    setSentId(null)
    send.mutate(
      { to: recipient.e164, body: body.trim(), from: "auto", idempotencyKey: `dash_onboarding_${crypto.randomUUID()}` },
      { onSuccess: (message) => setSentId(message.id) }
    )
  }

  return (
    <form className="stack" onSubmit={submit} noValidate aria-label="Send yourself a test text">
      <p className="muted">Text your own mobile number. It goes out from your paired phone and counts toward your usage like any text.</p>
      {!hasPhone ? <p className="hint">Pair a phone first; then this sends from it.</p> : null}
      <div className="ob-test-fields">
        <div className="field">
          <label className="label" htmlFor={toId}>
            Your number
          </label>
          <input
            id={toId}
            className="input"
            type="tel"
            inputMode="tel"
            autoComplete="tel"
            placeholder="+1 212 555 0142"
            value={to}
            aria-invalid={touched && toProblem !== null}
            onChange={(e) => setTo(e.target.value)}
          />
        </div>
        <div className="field">
          <label className="label" htmlFor={bodyId}>
            Message
          </label>
          <input id={bodyId} className="input" maxLength={1600} value={body} onChange={(e) => setBody(e.target.value)} />
        </div>
        <button type="submit" className="btn btn-primary ob-test-send" disabled={send.isPending || !hasPhone}>
          <Send size={16} aria-hidden />
          {send.isPending ? "Sending…" : "Send"}
        </button>
      </div>
      {touched && toProblem ? <p className="field-error">{toProblem}</p> : null}
      {touched && !toProblem && !body.trim() ? <p className="field-error">Write something to send.</p> : null}
      {send.isError ? (
        <ErrorAlert
          error={send.error}
          overrides={{ no_device: "Your phone can't send right now. Open Simline on it and check that sending is turned on." }}
        />
      ) : null}
      {sentId ? <LiveStatus workspaceId={workspaceId} messageId={sentId} /> : null}
    </form>
  )
}

const NextStep = ({
  to,
  icon,
  title,
  text,
  done
}: {
  readonly to: string
  readonly icon: ReactNode
  readonly title: string
  readonly text: string
  readonly done: boolean
}) => (
  <li>
    <Link to={to} className="ob-next-item" data-done={done}>
      <span className="ob-next-icon" aria-hidden>
        {done ? <Check size={18} /> : icon}
      </span>
      <span className="ob-next-text">
        <span className="ob-next-title">
          {title}
          {done ? <span className="visually-hidden"> (done)</span> : null}
        </span>
        <span className="hint">{done ? "Done" : text}</span>
      </span>
      <ArrowRight size={16} aria-hidden className="ob-next-arrow" />
    </Link>
  </li>
)
