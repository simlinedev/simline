import { useQuery } from "@tanstack/react-query"
import { Pencil, RotateCcw, Send, Trash2, X } from "lucide-react"
import { useEffect, useId, useRef, useState } from "react"
import { devicesQuery } from "../../api/queries"
import {
  attemptsQuery,
  deliveriesQuery,
  LOG_POLL_MS,
  type TestResult,
  useDeleteWebhook,
  useReplayDelivery,
  useRotateWebhookSecret,
  useTestWebhook,
  useUpdateWebhook,
  type Webhook,
  type WebhookAttempt,
  type WebhookDelivery
} from "../../api/webhooks"
import { ConfirmDialog } from "../../components/ConfirmDialog"
import { ErrorAlert } from "../../components/ErrorAlert"
import { formatAgo, formatDate, formatDateTime } from "../../lib/format"
import { CodeTabs, SecretDialog, VerifySnippet } from "./bits"
import { HookStatus } from "./hookStatus"
import { eventsSummary, WebhookFormDialog } from "./WebhookForm"

const at = (iso: string) => formatDateTime(Date.parse(iso))
const ago = (iso: string) => formatAgo(Date.parse(iso))

const ERROR_TEXT: Readonly<Record<string, string>> = {
  timeout: "Timed out",
  network: "Couldn't connect",
  redirect: "Redirected",
  endpoint_disabled: "Endpoint off",
  blocked_url: "URL blocked"
}

/** "HTTP 200", "Timed out", "Couldn't connect": what the receiver answered. */
export const responseText = (code: number | null, error: string | null) =>
  code !== null ? `HTTP ${code}` : error ? (ERROR_TEXT[error] ?? error) : "No response"

type LogTab = "deliveries" | "attempts"
const LOG_TABS: ReadonlyArray<{ readonly id: LogTab; readonly label: string }> = [
  { id: "deliveries", label: "Deliveries" },
  { id: "attempts", label: "Attempts" }
]

const GRACE_OPTIONS: ReadonlyArray<{ readonly seconds: number; readonly label: string }> = [
  { seconds: 86_400, label: "24 hours (recommended)" },
  { seconds: 3_600, label: "1 hour" },
  { seconds: 7 * 86_400, label: "7 days" },
  { seconds: 0, label: "Stop it now" }
]

/** Side sheet with one endpoint's settings, actions and delivery log. Native modal `<dialog>`. */
export const WebhookDrawer = ({ workspaceId, hook, onClose }: { readonly workspaceId: string; readonly hook: Webhook; readonly onClose: () => void }) => {
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  useEffect(() => {
    const dialog = ref.current
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (dialog && !dialog.open) dialog.showModal()
    return () => previous?.focus()
  }, [])

  const [tab, setTab] = useState<LogTab>("deliveries")
  const [editing, setEditing] = useState(false)
  const [rotating, setRotating] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [rotated, setRotated] = useState<{ readonly secret: string; readonly previousExpiresAt: string | null } | null>(null)

  const update = useUpdateWebhook(workspaceId)
  const test = useTestWebhook(workspaceId)
  const devices = useQuery(devicesQuery(workspaceId))

  const deviceNames =
    hook.deviceIds === null
      ? "Every phone"
      : hook.deviceIds.map((id) => devices.data?.find((d) => d.id === id)?.name ?? id).join(", ")

  return (
    <dialog
      ref={ref}
      className="drawer"
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault()
        onClose()
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="drawer-inner">
        <header className="drawer-head">
          <div className="drawer-heading">
            <h2 className="drawer-title mono" id={titleId}>
              {hook.url}
            </h2>
            <div className="drawer-meta">
              <HookStatus hook={hook} />
              {hook.description ? <span className="muted">{hook.description}</span> : null}
            </div>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
            <X size={18} aria-hidden />
          </button>
        </header>

        <div className="drawer-body">
          {hook.disabledReason === "failing" && !hook.enabled ? (
            <p className="alert" role="note">
              Simline turned this endpoint off after 3 days of failed deliveries. Fix the receiver, send a test event, then turn it back on.
            </p>
          ) : null}

          <div className="drawer-actions">
            <label className="switch-inline">
              <input
                type="checkbox"
                className="switch"
                checked={hook.enabled}
                disabled={update.isPending}
                onChange={(e) => update.mutate({ id: hook.id, patch: { enabled: e.target.checked } })}
              />
              <span>{hook.enabled ? "Enabled" : "Disabled"}</span>
            </label>
            <div className="drawer-buttons">
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => test.mutate(hook.id)} disabled={test.isPending}>
                <Send size={14} aria-hidden />
                {test.isPending ? "Sending…" : "Send test event"}
              </button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setRotating(true)}>
                <RotateCcw size={14} aria-hidden />
                Rotate secret
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditing(true)}>
                <Pencil size={14} aria-hidden />
                Edit
              </button>
              <button type="button" className="btn btn-ghost btn-sm danger-text" onClick={() => setDeleting(true)}>
                <Trash2 size={14} aria-hidden />
                Delete
              </button>
            </div>
          </div>
          {update.isError ? <ErrorAlert error={update.error} /> : null}
          {test.isError ? <ErrorAlert error={test.error} /> : null}
          {test.data ? <TestOutcome result={test.data} /> : null}

          <dl className="kv drawer-kv">
            <dt>Events</dt>
            <dd>{eventsSummary(hook.events)}</dd>
            <dt>Phones</dt>
            <dd>{deviceNames}</dd>
            <dt>Secret</dt>
            <dd className="mono">{hook.secretPrefix}…</dd>
            <dt>Created</dt>
            <dd>{formatDate(Date.parse(hook.createdAt))}</dd>
          </dl>

          <div className="drawer-log">
            <div className="code-head">
              <h3 className="subsection-title">Delivery log</h3>
              <CodeTabs tabs={LOG_TABS} value={tab} onChange={setTab} label="Log view" />
            </div>
            {tab === "deliveries" ? (
              <Deliveries workspaceId={workspaceId} hook={hook} />
            ) : (
              <Attempts workspaceId={workspaceId} endpointId={hook.id} />
            )}
          </div>
        </div>
      </div>

      {editing ? (
        <WebhookFormDialog
          workspaceId={workspaceId}
          initial={hook}
          pending={update.isPending}
          error={update.error}
          onClose={() => {
            update.reset()
            setEditing(false)
          }}
          onSubmit={(input) => update.mutate({ id: hook.id, patch: input }, { onSuccess: () => setEditing(false) })}
        />
      ) : null}
      {rotating ? (
        <RotateDialog
          workspaceId={workspaceId}
          hook={hook}
          onClose={() => setRotating(false)}
          onRotated={(r) => {
            setRotating(false)
            setRotated(r)
          }}
        />
      ) : null}
      {rotated ? (
        <SecretDialog
          title="New signing secret"
          description={
            rotated.previousExpiresAt ? (
              <>The old secret keeps signing (as a second <span className="mono">v1=</span>) until {at(rotated.previousExpiresAt)}. Deploy the new one before then.</>
            ) : (
              "The old secret stopped working. Requests are signed with this one only."
            )
          }
          secretLabel="Signing secret"
          secret={rotated.secret}
          warning="Copy it into your receiver now. If you lose it, rotate again."
          onClose={() => setRotated(null)}
        >
          <VerifySnippet />
        </SecretDialog>
      ) : null}
      {deleting ? <DeleteDialog workspaceId={workspaceId} hook={hook} onClose={() => setDeleting(false)} onDeleted={onClose} /> : null}
    </dialog>
  )
}

const TestOutcome = ({ result }: { readonly result: TestResult }) => {
  const attempt = result.attempt
  const ok = attempt?.ok ?? result.delivery.status === "succeeded"
  return (
    <p className="test-outcome" data-ok={ok} role="status">
      {ok ? "Test event delivered" : "Test event failed"}
      {attempt ? (
        <span className="test-outcome-detail">
          {" "}
          · {responseText(attempt.statusCode, attempt.error)} · {latency(attempt.latencyMs)}
        </span>
      ) : null}
    </p>
  )
}

/** "in 4 min", "now", or a clock time for later retries. */
const retryWhen = (iso: string, now = Date.now()) => {
  const minutes = Math.round((Date.parse(iso) - now) / 60_000)
  if (minutes < 1) return "now"
  if (minutes < 60) return `in ${minutes} min`
  return `at ${at(iso)}`
}

const deliveryStatusText = (d: WebhookDelivery) => {
  switch (d.status) {
    case "succeeded":
      return "Succeeded"
    case "failed":
      return "Failed"
    case "pending":
      return d.nextAttemptAt ? `Retry ${retryWhen(d.nextAttemptAt)}` : "Pending"
  }
}

/** "84 ms", "10.0 s". */
const latency = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms} ms`)

const Deliveries = ({ workspaceId, hook }: { readonly workspaceId: string; readonly hook: Webhook }) => {
  const deliveries = useQuery({
    ...deliveriesQuery(workspaceId, hook.id),
    refetchInterval: (q) => (q.state.data?.some((d) => d.status === "pending") ? LOG_POLL_MS : false)
  })
  const replay = useReplayDelivery(workspaceId, hook.id)

  if (deliveries.isPending) return <p className="faint log-empty">Loading deliveries…</p>
  if (deliveries.isError) return <ErrorAlert error={deliveries.error} />
  if (deliveries.data.length === 0) return <p className="faint log-empty">No deliveries yet. Send a test event to try the endpoint.</p>

  return (
    <div className="stack">
      {replay.isError ? <ErrorAlert error={replay.error} /> : null}
      {replay.isSuccess ? (
        <p className="hint" role="status">
          Replay queued as <span className="mono">{replay.data.id}</span>.
        </p>
      ) : null}
      <div className="dev-table log-table delivery-table" role="table" aria-label="Deliveries">
        <div className="dev-thead" role="row">
          <span role="columnheader">Event</span>
          <span role="columnheader">Status</span>
          <span role="columnheader">Attempts</span>
          <span role="columnheader">Last response</span>
          <span role="columnheader">
            <span className="visually-hidden">Actions</span>
          </span>
        </div>
        {deliveries.data.map((d) => (
          <div key={d.id} className="dev-row" role="row">
            <span role="cell" className="log-event">
              <span className="mono log-type">{d.eventType}</span>
              <span className="row-sub">
                {ago(d.createdAt)}
                {d.replayOf ? " · replay" : ""}
              </span>
            </span>
            <span role="cell">
              <span className="dev-pill" data-tone={d.status}>
                {deliveryStatusText(d)}
              </span>
            </span>
            <span role="cell" className="row-cell num">
              <span className="mobile-only">Attempts </span>
              {d.attempts}
            </span>
            <span role="cell" className="row-cell" title={d.lastError ?? undefined}>
              {d.attempts === 0 ? "–" : responseText(d.lastStatusCode, d.lastError)}
            </span>
            <span role="cell" className="row-actions">
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                aria-label={`Replay ${d.eventType} delivery ${d.id}`}
                disabled={!hook.enabled || (replay.isPending && replay.variables === d.id)}
                title={hook.enabled ? "Deliver the same event again (same event id)" : "Enable the endpoint to replay"}
                onClick={() => replay.mutate(d.id)}
              >
                {replay.isPending && replay.variables === d.id ? "Replaying…" : "Replay"}
              </button>
            </span>
          </div>
        ))}
      </div>
    </div>
  )
}

const Attempts = ({ workspaceId, endpointId }: { readonly workspaceId: string; readonly endpointId: string }) => {
  const attempts = useQuery({ ...attemptsQuery(workspaceId, endpointId), refetchInterval: LOG_POLL_MS })
  if (attempts.isPending) return <p className="faint log-empty">Loading attempts…</p>
  if (attempts.isError) return <ErrorAlert error={attempts.error} />
  if (attempts.data.length === 0) return <p className="faint log-empty">No attempts yet.</p>
  return (
    <ol className="attempt-list" aria-label="Attempts">
      {attempts.data.map((a) => (
        <AttemptRow key={a.id} attempt={a} />
      ))}
    </ol>
  )
}

const AttemptRow = ({ attempt }: { readonly attempt: WebhookAttempt }) => (
  <li className="attempt" data-ok={attempt.ok}>
    <details>
      <summary>
        <span className="attempt-dot" aria-hidden />
        <span className="mono log-type">{attempt.eventType}</span>
        <span className="faint">try {attempt.attempt}</span>
        <span className="attempt-code">{responseText(attempt.statusCode, attempt.error)}</span>
        <span className="mono faint num">{latency(attempt.latencyMs)}</span>
        <time className="faint attempt-at" dateTime={attempt.at} title={at(attempt.at)}>
          {ago(attempt.at)}
        </time>
      </summary>
      <div className="attempt-detail">
        <p className="hint">
          <span className="mono">{attempt.deliveryId}</span> · <span className="mono">{attempt.eventId}</span> · {at(attempt.at)}
        </p>
        {attempt.error ? <p className="mono attempt-error">{attempt.error}</p> : null}
        {attempt.responseSnippet ? <pre className="attempt-snippet">{attempt.responseSnippet}</pre> : <p className="hint">No response body.</p>}
      </div>
    </details>
  </li>
)

const RotateDialog = ({
  workspaceId,
  hook,
  onClose,
  onRotated
}: {
  readonly workspaceId: string
  readonly hook: Webhook
  readonly onClose: () => void
  readonly onRotated: (r: { readonly secret: string; readonly previousExpiresAt: string | null }) => void
}) => {
  const rotate = useRotateWebhookSecret(workspaceId)
  const [grace, setGrace] = useState(86_400)
  return (
    <ConfirmDialog
      title="Rotate the signing secret?"
      confirmLabel="Rotate secret"
      pendingLabel="Rotating…"
      pending={rotate.isPending}
      error={rotate.error}
      onConfirm={() =>
        rotate.mutate(
          { id: hook.id, graceSeconds: grace },
          {
            onSuccess: (r) => {
              onRotated({ secret: r.secret, previousExpiresAt: r.previousSecretExpiresAt })
              rotate.reset()
            }
          }
        )
      }
      onClose={onClose}
    >
      <p className="muted">
        You'll get a new secret once. During the grace period requests carry both signatures, so you can deploy without dropping events.
      </p>
      <div className="field">
        <label className="label" htmlFor="rotate-grace">
          Keep the old secret working for
        </label>
        <select id="rotate-grace" className="select" value={grace} onChange={(e) => setGrace(Number(e.target.value))}>
          {GRACE_OPTIONS.map((o) => (
            <option key={o.seconds} value={o.seconds}>
              {o.label}
            </option>
          ))}
        </select>
      </div>
    </ConfirmDialog>
  )
}

const DeleteDialog = ({
  workspaceId,
  hook,
  onClose,
  onDeleted
}: {
  readonly workspaceId: string
  readonly hook: Webhook
  readonly onClose: () => void
  readonly onDeleted: () => void
}) => {
  const remove = useDeleteWebhook(workspaceId)
  return (
    <ConfirmDialog
      title="Delete this endpoint?"
      confirmLabel="Delete endpoint"
      pendingLabel="Deleting…"
      pending={remove.isPending}
      error={remove.error}
      onConfirm={() =>
        remove.mutate(hook.id, {
          onSuccess: () => {
            onClose()
            onDeleted()
          }
        })
      }
      onClose={onClose}
    >
      <p className="muted">
        <span className="mono">{hook.url}</span> stops receiving events, and its delivery log is deleted. To pause it instead, turn it off.
      </p>
    </ConfirmDialog>
  )
}
