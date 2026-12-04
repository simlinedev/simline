import { useQuery } from "@tanstack/react-query"
import { type FormEvent, useState } from "react"
import { devicesQuery } from "../../api/queries"
import { ALL_WEBHOOK_EVENTS, type Webhook, type WebhookEventType, type WebhookInput } from "../../api/webhooks"
import { Dialog } from "../../components/Dialog"
import { ErrorAlert } from "../../components/ErrorAlert"
import { webhookUrlProblem } from "./snippets"

export const EVENT_TEXT: Readonly<Record<WebhookEventType, string>> = {
  "message.received": "A text arrives on a phone",
  "message.sent": "The phone sent a text",
  "message.delivered": "The carrier confirmed delivery",
  "message.failed": "A text couldn't be sent or delivered",
  "device.online": "A phone is back online",
  "device.offline": "A phone became unreachable"
}

/** "All events", or the list. */
export const eventsSummary = (events: ReadonlyArray<string>) =>
  ALL_WEBHOOK_EVENTS.every((e) => events.includes(e)) ? "All events" : events.join(" · ")

/** `http://localhost` receivers are allowed by the API outside production only. */
const ALLOW_LOCAL = import.meta.env.DEV

const isEventType = (e: string): e is WebhookEventType => (ALL_WEBHOOK_EVENTS as ReadonlyArray<string>).includes(e)

/** Add or edit an endpoint. Checks https and at least one event before calling the API. */
export const WebhookFormDialog = ({
  workspaceId,
  initial,
  pending,
  error,
  onSubmit,
  onClose
}: {
  readonly workspaceId: string
  /** Editing this endpoint; omitted when adding one. */
  readonly initial?: Webhook
  readonly pending: boolean
  readonly error: unknown
  readonly onSubmit: (input: WebhookInput) => void
  readonly onClose: () => void
}) => {
  const devices = useQuery(devicesQuery(workspaceId))
  const [url, setUrl] = useState(initial?.url ?? "")
  const [description, setDescription] = useState(initial?.description ?? "")
  const [events, setEvents] = useState<ReadonlyArray<WebhookEventType>>(initial ? initial.events.filter(isEventType) : ALL_WEBHOOK_EVENTS)
  const [filtered, setFiltered] = useState(initial?.deviceIds != null)
  const [deviceIds, setDeviceIds] = useState<ReadonlyArray<string>>(initial?.deviceIds ?? [])
  const [touched, setTouched] = useState(false)

  const urlProblem = webhookUrlProblem(url, ALLOW_LOCAL)
  const eventsProblem = events.length > 0 ? null : "Pick at least one event."
  const devicesProblem = filtered && deviceIds.length === 0 ? "Pick at least one phone, or send events from every phone." : null

  const submit = (e: FormEvent) => {
    e.preventDefault()
    setTouched(true)
    if (urlProblem || eventsProblem || devicesProblem) return
    onSubmit({
      url: url.trim(),
      events: ALL_WEBHOOK_EVENTS.filter((x) => events.includes(x)),
      deviceIds: filtered ? deviceIds : null,
      description: description.trim() || null
    })
  }

  const toggle = <T,>(list: ReadonlyArray<T>, item: T, on: boolean) => (on ? [...list.filter((x) => x !== item), item] : list.filter((x) => x !== item))
  const show = (problem: string | null) => (touched ? problem : null)

  return (
    <Dialog
      title={initial ? "Edit endpoint" : "Add a webhook endpoint"}
      description={initial ? undefined : "Simline POSTs signed JSON to this URL for every event you pick, and retries for about a day."}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form="webhook-form" className="btn btn-primary" disabled={pending}>
            {pending ? "Saving…" : initial ? "Save" : "Add endpoint"}
          </button>
        </>
      }
    >
      <form id="webhook-form" className="stack-lg" onSubmit={submit} noValidate>
        <div className="field">
          <label className="label" htmlFor="webhook-url">
            Endpoint URL
          </label>
          <input
            id="webhook-url"
            className="input mono"
            type="url"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            placeholder="https://example.com/simline/events"
            value={url}
            aria-invalid={show(urlProblem) !== null}
            aria-describedby="webhook-url-hint"
            onChange={(e) => setUrl(e.target.value)}
            autoFocus
          />
          {show(urlProblem) ? (
            <p className="field-error" id="webhook-url-hint">
              {urlProblem}
            </p>
          ) : (
            <p className="hint" id="webhook-url-hint">
              HTTPS only. Answer with any 2xx within 10 seconds.
            </p>
          )}
        </div>
        <div className="field">
          <label className="label" htmlFor="webhook-description">
            Description <span className="faint">(optional)</span>
          </label>
          <input
            id="webhook-description"
            className="input"
            maxLength={200}
            placeholder="Order notifications"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </div>
        <fieldset className="fieldset">
          <legend className="label">Events</legend>
          <div className="check-grid">
            {ALL_WEBHOOK_EVENTS.map((type) => (
              <label key={type} className="dev-check">
                <input type="checkbox" checked={events.includes(type)} onChange={(e) => setEvents((s) => toggle(s, type, e.target.checked))} />
                <span>
                  <span className="check-title mono">{type}</span>
                  <span className="hint check-text">{EVENT_TEXT[type]}</span>
                </span>
              </label>
            ))}
          </div>
          {show(eventsProblem) ? <p className="field-error">{eventsProblem}</p> : null}
        </fieldset>
        <fieldset className="fieldset">
          <legend className="label">Phones</legend>
          <label className="dev-check">
            <input type="radio" name="webhook-devices" checked={!filtered} onChange={() => setFiltered(false)} />
            <span className="check-title">Every phone, including ones you pair later</span>
          </label>
          <label className="dev-check">
            <input type="radio" name="webhook-devices" checked={filtered} onChange={() => setFiltered(true)} disabled={!devices.data?.length} />
            <span className="check-title">Only these phones</span>
          </label>
          {filtered ? (
            <div className="check-indent">
              {(devices.data ?? []).map((d) => (
                <label key={d.id} className="dev-check">
                  <input type="checkbox" checked={deviceIds.includes(d.id)} onChange={(e) => setDeviceIds((s) => toggle(s, d.id, e.target.checked))} />
                  <span className="check-title">{d.name}</span>
                </label>
              ))}
            </div>
          ) : null}
          {show(devicesProblem) ? <p className="field-error">{devicesProblem}</p> : null}
        </fieldset>
        {error ? <ErrorAlert error={error} /> : null}
      </form>
    </Dialog>
  )
}
