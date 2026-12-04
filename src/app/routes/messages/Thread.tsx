import { useInfiniteQuery, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query"
import { ArrowLeft, Info, RefreshCw, RotateCcw, X } from "lucide-react"
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { Link } from "react-router"
import { type ApiError, isApiError } from "../../api/client"
import {
  type Conversation,
  type Message,
  messageKeys,
  type SendInput,
  THREAD_POLL_MS,
  threadQuery,
  useMarkRead,
  useSendMessage
} from "../../api/messages"
import type { Device } from "../../api/schemas"
import { presenceOf } from "../../components/DeviceBits"
import { describeError, ErrorAlert } from "../../components/ErrorAlert"
import { extensions } from "../../extensions"
import type { ThreadExtras } from "../../extensionTypes"
import { Composer } from "./Composer"
import { canReply, contactBadge, formatContact } from "./phone"
import { defaultSender, simLabelFor } from "./sender"
import { dayKey, formatDay } from "./status"
import { StatusLine } from "./StatusLine"

/** A send still in flight (or refused before the server stored it), drawn as a bubble. */
export interface LocalSend {
  readonly mutationId: number
  readonly input: SendInput
  readonly state: "sending" | "error"
  readonly error: unknown
  readonly submittedAt: number
}

/**
 * Optimistic bubbles for `contact`: pending sends, plus failed ones the server never stored.
 * A send whose server copy is already in `known` (matched by idempotency key) is dropped.
 */
export const usePendingSends = (workspaceId: string, contact: string, known: ReadonlySet<string>): ReadonlyArray<LocalSend> => {
  const sends = useMutationState({
    filters: { mutationKey: messageKeys.send(workspaceId) },
    select: (m): LocalSend | null => {
      const input = m.state.variables as SendInput | undefined
      if (!input || (m.state.status !== "pending" && m.state.status !== "error")) return null
      return {
        mutationId: m.mutationId,
        input,
        state: m.state.status === "pending" ? "sending" : "error",
        error: m.state.error,
        submittedAt: m.state.submittedAt
      }
    }
  })
  return sends.filter(
    (s): s is LocalSend =>
      s !== null &&
      s.input.to === contact &&
      !known.has(s.input.idempotencyKey) &&
      // Stored as failed by the server; its own bubble shows that.
      !(s.state === "error" && isApiError(s.error) && s.error.code === "dispatch_failed")
  )
}

export const Thread = ({
  workspaceId,
  contact,
  conversation,
  devices
}: {
  readonly workspaceId: string
  readonly contact: string
  /** From the list; null while it loads or for a brand-new contact. */
  readonly conversation: Conversation | null
  readonly devices: ReadonlyArray<Device>
}) => {
  const thread = useInfiniteQuery({ ...threadQuery(workspaceId, contact), refetchInterval: THREAD_POLL_MS })
  const qc = useQueryClient()
  const send = useSendMessage(workspaceId)
  const markRead = useMarkRead(workspaceId)
  const scroller = useRef<HTMLDivElement>(null)
  const stick = useRef(true)

  const serverConversation = thread.data?.pages[0]?.conversation ?? null
  const current = conversation ?? serverConversation

  // Oldest first for display.
  const messages = useMemo(() => (thread.data?.pages.flatMap((p) => p.messages) ?? []).slice().reverse(), [thread.data])
  const knownKeys = useMemo(() => new Set(messages.flatMap((m) => (m.idempotencyKey ? [m.idempotencyKey] : []))), [messages])
  const pending = usePendingSends(workspaceId, contact, knownKeys)

  // Mark read on open and whenever new texts arrive while it's open and visible.
  const unread = conversation?.unreadCount ?? serverConversation?.unreadCount ?? 0
  const marking = useRef(false)
  useEffect(() => {
    if (unread === 0 || marking.current || document.visibilityState !== "visible") return
    marking.current = true
    markRead.mutate(contact, { onSettled: () => (marking.current = false) })
  }, [unread, contact, markRead])

  // Keep the newest message in view unless the reader scrolled up.
  const count = messages.length + pending.length
  useLayoutEffect(() => {
    const el = scroller.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [count, thread.isSuccess])

  const onScroll = () => {
    const el = scroller.current
    if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
  }

  const via = current ? simLabelFor(devices, current.lastDeviceId, current.lastSimSlot) : null
  const replyable = canReply(contact)

  const [draft, setDraft] = useState<{ readonly text: string; readonly key: number } | null>(null)
  const extras = extensions.useThreadExtras({
    workspaceId,
    contact,
    replyable,
    messages,
    refusedSends: pending.flatMap((s) => (s.state === "error" ? [s.error] : [])).reverse(),
    setDraft: (text) => setDraft((d) => ({ text, key: (d?.key ?? 0) + 1 }))
  })

  const retry = (s: LocalSend) => {
    const mutation = qc.getMutationCache().find({ predicate: (m) => m.mutationId === s.mutationId })
    if (mutation) qc.getMutationCache().remove(mutation)
    send.mutate(s.input)
  }
  const dismiss = (s: LocalSend) => {
    const mutation = qc.getMutationCache().find({ predicate: (m) => m.mutationId === s.mutationId })
    if (mutation) qc.getMutationCache().remove(mutation)
  }

  return (
    <div className="thread">
      <header className="thread-head">
        <Link to="/messages" className="icon-btn thread-back" aria-label="Back to conversations">
          <ArrowLeft size={20} aria-hidden />
        </Link>
        <span className="convo-avatar convo-avatar-lg" aria-hidden data-alpha={!contact.startsWith("+")}>
          {contactBadge(contact)}
        </span>
        <div className="thread-who">
          <h2 className="thread-name">
            {formatContact(contact)}
            {extras.namePill}
          </h2>
          {via ? <p className="thread-via">via {via}</p> : null}
        </div>
        {extras.headerAction}
      </header>
      {extras.panel}

      <div className="thread-scroll" ref={scroller} onScroll={onScroll}>
        {thread.isPending ? (
          <div className="thread-loading" aria-busy="true" aria-label="Loading messages">
            <span className="skeleton bubble-skel" data-dir="inbound" />
            <span className="skeleton bubble-skel" data-dir="outbound" />
            <span className="skeleton bubble-skel" data-dir="inbound" />
          </div>
        ) : thread.isError ? (
          <div className="inbox-pad stack">
            <ErrorAlert error={thread.error} />
            <div>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => void thread.refetch()}>
                <RefreshCw size={14} aria-hidden />
                Retry
              </button>
            </div>
          </div>
        ) : (
          <ol className="bubbles" aria-label="Messages" aria-live="polite" aria-relevant="additions">
            {thread.hasNextPage ? (
              <li className="bubbles-more">
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={thread.isFetchingNextPage}
                  onClick={() => {
                    stick.current = false
                    void thread.fetchNextPage()
                  }}
                >
                  {thread.isFetchingNextPage ? "Loading…" : "Load earlier messages"}
                </button>
              </li>
            ) : null}
            {messages.length === 0 && pending.length === 0 ? (
              <li className="bubbles-empty faint">No messages with {formatContact(contact)} yet.</li>
            ) : null}
            {messages.map((m, i) => {
              const prev = messages[i - 1]
              const newDay = !prev || dayKey(prev.createdAt) !== dayKey(m.createdAt)
              return (
                <Fragment key={m.id}>
                  {newDay ? <DaySeparator iso={m.createdAt} /> : null}
                  <Bubble message={m} devices={devices} workspaceId={workspaceId} extras={extras} />
                </Fragment>
              )
            })}
            {pending.length > 0 && (messages.length === 0 || dayKey(messages.at(-1)?.createdAt ?? "") !== dayKey(new Date().toISOString())) ? (
              <DaySeparator iso={new Date().toISOString()} />
            ) : null}
            {pending.map((s) => (
              <PendingBubble key={s.input.idempotencyKey} send={s} onRetry={() => retry(s)} onDismiss={() => dismiss(s)} />
            ))}
          </ol>
        )}
      </div>

      {replyable && extras.replacesComposer ? (
        extras.replacesComposer
      ) : replyable ? (
        <>
          {extras.aboveComposer}
          <Composer
            key={contact}
            devices={devices}
            to={contact}
            defaultFrom={defaultSender(devices, current)}
            send={send}
            placeholder="Write a reply…"
            autoFocus
            draft={draft}
          />
        </>
      ) : (
        <p className="thread-noreply">
          <Info size={16} aria-hidden />
          {contact} is a sender name, not a phone number, so it can't receive replies.
        </p>
      )}
    </div>
  )
}

const DaySeparator = ({ iso }: { readonly iso: string }) => (
  <li className="day-sep" role="separator">
    <span>{formatDay(iso)}</span>
  </li>
)

const Bubble = ({
  message,
  devices,
  workspaceId,
  extras
}: {
  readonly message: Message
  readonly devices: ReadonlyArray<Device>
  readonly workspaceId: string
  readonly extras: ThreadExtras
}) => {
  const out = message.direction === "outbound"
  // An asleep phone is woken for the send: only an unreachable one is "offline".
  const device = devices.find((d) => d.id === message.deviceId)
  const online = device ? presenceOf(device) !== "unreachable" : null
  return (
    <li className="msg" data-dir={message.direction} data-status={message.status}>
      <p className="bubble">{message.body}</p>
      {extras.bubbleLabel(message)}
      <StatusLine message={message} deviceOnline={out ? online : null} workspaceId={workspaceId} />
    </li>
  )
}

const PendingBubble = ({
  send,
  onRetry,
  onDismiss
}: {
  readonly send: LocalSend
  readonly onRetry: () => void
  readonly onDismiss: () => void
}) => (
  <li className="msg" data-dir="outbound" data-status={send.state === "sending" ? "sending" : "failed"} data-local="true">
    <p className="bubble">{send.input.body}</p>
    {send.state === "sending" ? (
      <span className="msg-meta" data-tone="pending">
        Sending…
      </span>
    ) : (
      <span className="msg-meta msg-meta-actions" data-tone="failed">
        <span role="alert">Not sent · {describeError(send.error as ApiError, sendErrorCopy)}</span>
        <button type="button" className="link-btn" onClick={onRetry}>
          <RotateCcw size={12} aria-hidden />
          Retry
        </button>
        <button type="button" className="link-btn" onClick={onDismiss} aria-label="Discard unsent message">
          <X size={12} aria-hidden />
        </button>
      </span>
    )}
  </li>
)

/** Wording for send refusals, by API error code. */
export const sendErrorCopy: Readonly<Record<string, string>> = {
  no_device: "No phone can send right now",
  usage_limit: "Daily send limit reached",
  contact_opted_out: "They opted out (STOP)",
  network: "Can't reach Simline"
}
