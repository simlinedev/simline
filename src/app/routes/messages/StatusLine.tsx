import { useQuery } from "@tanstack/react-query"
import { Check, CheckCheck, CircleAlert, Clock } from "lucide-react"
import { useEffect, useId, useRef, useState } from "react"
import { type Message, messageQuery } from "../../api/messages"
import { IPHONE_DELIVERY_NOTE } from "../../components/DeviceBits"
import { failureReason, formatFull, formatTimeExact, isFinalSent, isSettled, stateLabel, statusSummary, type StatusTone } from "./status"

const icons: Record<StatusTone, typeof Check | null> = {
  pending: Clock,
  sent: Check,
  delivered: CheckCheck,
  failed: CircleAlert,
  received: null
}

/**
 * The line under a bubble: "Delivered 10:42", "Failed · No signal". On outbound messages it
 * is a button that opens the status timeline (`GET /v1/messages/{id}` events).
 */
export const StatusLine = ({
  message,
  deviceOnline,
  workspaceId
}: {
  readonly message: Message
  readonly deviceOnline: boolean | null
  readonly workspaceId: string
}) => {
  const summary = statusSummary(message, deviceOnline)
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLSpanElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const popoverId = useId()

  useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener("pointerdown", onDown)
    return () => document.removeEventListener("pointerdown", onDown)
  }, [open])

  if (message.direction === "inbound") {
    return (
      <span className="msg-meta" data-tone="received">
        <ChannelTag message={message} />
        <time dateTime={message.createdAt} title={formatFull(message.createdAt)}>
          {summary.text}
        </time>
      </span>
    )
  }

  const Icon = icons[summary.tone]
  return (
    <span
      className="msg-meta-wrap"
      ref={root}
      onKeyDown={(e) => {
        if (e.key === "Escape" && open) {
          e.preventDefault()
          setOpen(false)
          button.current?.focus()
        }
      }}
    >
      <button
        ref={button}
        type="button"
        className="msg-meta msg-meta-btn"
        data-tone={summary.tone}
        data-final={summary.final}
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        title={isFinalSent(message) ? `${summary.text}. ${IPHONE_DELIVERY_NOTE} Show timeline` : `${summary.text} — show timeline`}
        onClick={() => setOpen((o) => !o)}
      >
        <ChannelTag message={message} />
        {summary.text}
        {Icon ? <Icon size={13} aria-hidden /> : null}
      </button>
      {open ? <Timeline id={popoverId} message={message} workspaceId={workspaceId} /> : null}
    </span>
  )
}

const Timeline = ({ id, message, workspaceId }: { readonly id: string; readonly message: Message; readonly workspaceId: string }) => {
  const detail = useQuery({ ...messageQuery(workspaceId, message.id), refetchInterval: isSettled(message) ? false : 3000 })
  const events = detail.data?.events ?? []
  const self = useRef<HTMLDivElement>(null)
  // Near the bottom of the thread the popover would hang below the fold.
  useEffect(() => {
    self.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" })
  }, [detail.isSuccess])
  const multiAttempt = events.some((e) => e.attempt > 1)
  return (
    <div className="popover timeline" id={id} ref={self} role="dialog" aria-label="Message status timeline">
      <p className="timeline-title">Status</p>
      {detail.isPending ? (
        <p className="faint">Loading…</p>
      ) : detail.isError ? (
        <p className="faint">Couldn't load the timeline.</p>
      ) : events.length === 0 ? (
        <p className="faint">No status reported yet.</p>
      ) : (
        <ol className="timeline-list">
          {events.map((e, i) => (
            <li key={`${e.attempt}-${e.state}-${i}`} data-state={e.state}>
              <span className="timeline-dot" aria-hidden />
              <span className="timeline-state">
                {stateLabel[e.state] ?? e.state}
                {multiAttempt ? <span className="faint"> · try {e.attempt}</span> : null}
                {e.state === "failed" ? <span className="timeline-reason">{failureReason(e.errorCode ?? null)}</span> : null}
              </span>
              <time className="timeline-at" dateTime={e.at} title={formatFull(e.at)}>
                {formatTimeExact(e.at)}
              </time>
            </li>
          ))}
        </ol>
      )}
      {detail.data?.parts && message.channel !== "imessage" ? (
        <p className="timeline-foot faint">
          {detail.data.parts} SMS {detail.data.parts === 1 ? "part" : "parts"}
          {message.errorCode ? <> · <span className="mono">{message.errorCode}</span></> : null}
        </p>
      ) : message.errorCode ? (
        <p className="timeline-foot faint mono">{message.errorCode}</p>
      ) : null}
      {isFinalSent(detail.data ?? message) ? <p className="timeline-foot faint">{IPHONE_DELIVERY_NOTE}</p> : null}
    </div>
  )
}

/** "iMessage" before the status of a text that went (or came) as an iMessage. */
const ChannelTag = ({ message }: { readonly message: Message }) =>
  message.channel === "imessage" ? <span className="msg-channel">iMessage</span> : null
