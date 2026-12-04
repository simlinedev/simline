/**
 * Messages and conversations (`/v1/messages*`, `/v1/conversations*`, src/api/messages).
 * The dashboard calls them with its session cookie and picks the workspace with
 * `?workspaceId=`. Shapes mirror the API's `Message` / `Conversation` schemas.
 */
import { infiniteQueryOptions, queryOptions, useMutation, useQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query"
import { Effect, Schema } from "effect"
import { ApiError, requestJson, requestVoid, run } from "./client"
import { queryKeys } from "./queries"

// ── Schemas ──────────────────────────────────────────────────────────────────

export const MessageStatus = Schema.Literals(["queued", "dispatched", "accepted", "sent", "delivered", "failed", "received"])
export type MessageStatus = typeof MessageStatus.Type

export const Message = Schema.Struct({
  id: Schema.String,
  direction: Schema.Literals(["outbound", "inbound"]),
  status: MessageStatus,
  /**
   * The status won't change any more. Also true for `sent` from an iPhone (through Simline for
   * Mac): iPhones get no delivery reports. Absent from older APIs.
   */
  finalStatus: Schema.optionalKey(Schema.Boolean),
  /** Outbound: what was asked for; inbound: what it arrived as. Absent from older APIs: SMS. */
  channel: Schema.optionalKey(Schema.Literals(["sms", "imessage", "sms_or_imessage"])),
  /** E.164 for outbound; E.164 or an alphanumeric sender for inbound. */
  contact: Schema.String,
  body: Schema.String,
  deviceId: Schema.NullOr(Schema.String),
  simSlot: Schema.NullOr(Schema.Number),
  parts: Schema.NullOr(Schema.Number),
  attempt: Schema.Number,
  errorCode: Schema.NullOr(Schema.String),
  /** The optimistic bubble's key for dashboard sends; matches it to the server's copy. */
  idempotencyKey: Schema.NullOr(Schema.String),
  /** Set for texts an AI agent sent. */
  agentId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** ISO 8601. */
  createdAt: Schema.String,
  updatedAt: Schema.String,
  sentAt: Schema.NullOr(Schema.String),
  deliveredAt: Schema.NullOr(Schema.String),
  readAt: Schema.NullOr(Schema.String)
})
export type Message = typeof Message.Type

export const TimelineEntry = Schema.Struct({
  state: Schema.String,
  attempt: Schema.Number,
  at: Schema.String,
  errorCode: Schema.optionalKey(Schema.String),
  parts: Schema.optionalKey(Schema.Number)
})
export type TimelineEntry = typeof TimelineEntry.Type

export const MessageWithEvents = Schema.Struct({ ...Message.fields, events: Schema.Array(TimelineEntry) })
export type MessageWithEvents = typeof MessageWithEvents.Type

export const Conversation = Schema.Struct({
  contact: Schema.String,
  unreadCount: Schema.Number,
  lastMessageAt: Schema.String,
  lastMessage: Message,
  /** Device and SIM of the last message: where a reply goes by default. */
  lastDeviceId: Schema.NullOr(Schema.String),
  lastSimSlot: Schema.NullOr(Schema.Number)
})
export type Conversation = typeof Conversation.Type

export const ConversationsResponse = Schema.Struct({
  conversations: Schema.Array(Conversation),
  nextCursor: Schema.NullOr(Schema.String)
})

export const ThreadResponse = Schema.Struct({
  conversation: Schema.NullOr(Conversation),
  /** Newest first. */
  messages: Schema.Array(Message),
  nextCursor: Schema.NullOr(Schema.String)
})
export type ThreadPage = typeof ThreadResponse.Type

/** `from` on `POST /v1/messages`: "auto", a `dev_…` id, a `sim_…` id or a SIM's number. */
export type SendFrom = string

export interface SendInput {
  readonly to: string
  readonly body: string
  readonly from: SendFrom
  /** Also identifies the optimistic bubble until the server answers. */
  readonly idempotencyKey: string
}

// ── Endpoints ────────────────────────────────────────────────────────────────

const CONVERSATIONS_PAGE = 100
const THREAD_PAGE = 50

const withWorkspace = (path: string, workspaceId: string, params: Record<string, string | null | undefined> = {}) => {
  const query = new URLSearchParams({ workspaceId })
  for (const [k, v] of Object.entries(params)) if (v != null) query.set(k, v)
  return `${path}?${query.toString()}`
}

const contactPath = (contact: string) => `/v1/conversations/${encodeURIComponent(contact)}`

const emptyThread: ThreadPage = { conversation: null, messages: [], nextCursor: null }

export const messagesApi = {
  conversations: (workspaceId: string, signal?: AbortSignal) =>
    run(
      requestJson(withWorkspace("/v1/conversations", workspaceId, { limit: String(CONVERSATIONS_PAGE) }), ConversationsResponse, {
        signal
      })
    ),

  /** One page of a thread, newest first. A contact with no messages yet is an empty thread. */
  thread: (workspaceId: string, contact: string, cursor: string | null, signal?: AbortSignal) =>
    run(
      requestJson(withWorkspace(contactPath(contact), workspaceId, { limit: String(THREAD_PAGE), cursor }), ThreadResponse, {
        signal
      }).pipe(Effect.catchIf((e: ApiError) => e.status === 404 && cursor === null, () => Effect.succeed(emptyThread)))
    ),

  message: (workspaceId: string, id: string, signal?: AbortSignal) =>
    run(requestJson(withWorkspace(`/v1/messages/${encodeURIComponent(id)}`, workspaceId), MessageWithEvents, { signal })),

  send: (workspaceId: string, input: SendInput) =>
    run(requestJson(withWorkspace("/v1/messages", workspaceId), Message, { method: "POST", body: input })),

  markRead: (workspaceId: string, contact: string) =>
    run(requestVoid(withWorkspace(`${contactPath(contact)}/read`, workspaceId), { method: "POST" }))
}

// ── Keys and queries ─────────────────────────────────────────────────────────

export const messageKeys = {
  conversations: (workspaceId: string) => [...queryKeys.workspace(workspaceId), "conversations"] as const,
  thread: (workspaceId: string, contact: string) => [...queryKeys.workspace(workspaceId), "thread", contact] as const,
  message: (workspaceId: string, id: string) => [...queryKeys.workspace(workspaceId), "message", id] as const,
  send: (workspaceId: string) => [...queryKeys.workspace(workspaceId), "send"] as const
}

/** Refetch intervals. TanStack pauses them while the tab is hidden. */
export const LIST_POLL_MS = 10_000
export const THREAD_POLL_MS = 3_000

export const conversationsQuery = (workspaceId: string) =>
  queryOptions({
    queryKey: messageKeys.conversations(workspaceId),
    queryFn: ({ signal }) => messagesApi.conversations(workspaceId, signal)
  })

export const threadQuery = (workspaceId: string, contact: string) =>
  infiniteQueryOptions({
    queryKey: messageKeys.thread(workspaceId, contact),
    queryFn: ({ signal, pageParam }) => messagesApi.thread(workspaceId, contact, pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor
  })

export const messageQuery = (workspaceId: string, id: string) =>
  queryOptions({
    queryKey: messageKeys.message(workspaceId, id),
    queryFn: ({ signal }) => messagesApi.message(workspaceId, id, signal)
  })

/** Unread inbound texts across the workspace, for the nav badge. Null until loaded. */
export const useUnreadTotal = (workspaceId: string | null): number | null => {
  const conversations = useQuery({
    ...conversationsQuery(workspaceId ?? ""),
    enabled: workspaceId !== null,
    refetchInterval: 30_000,
    select: (r) => r.conversations.reduce((n, c) => n + c.unreadCount, 0)
  })
  return conversations.data ?? null
}

// ── Cache helpers ────────────────────────────────────────────────────────────

type ThreadData = InfiniteData<ThreadPage, string | null>
type ConversationsData = typeof ConversationsResponse.Type

/** Puts the server's copy of a sent message into the thread (once) and the list. */
const applySent = (workspaceId: string, message: Message, qc: ReturnType<typeof useQueryClient>) => {
  qc.setQueryData<ThreadData>(messageKeys.thread(workspaceId, message.contact), (data) => {
    if (!data) return data
    if (data.pages.some((p) => p.messages.some((m) => m.id === message.id))) return data
    const [first, ...rest] = data.pages
    return { ...data, pages: [{ ...(first ?? emptyThread), messages: [message, ...(first?.messages ?? [])] }, ...rest] }
  })
  qc.setQueryData<ConversationsData>(messageKeys.conversations(workspaceId), (data) => {
    if (!data) return data
    const existing = data.conversations.find((c) => c.contact === message.contact)
    if (existing && existing.lastMessageAt > message.createdAt) return data
    const updated: Conversation = {
      contact: message.contact,
      unreadCount: existing?.unreadCount ?? 0,
      lastMessageAt: message.createdAt,
      lastMessage: message,
      lastDeviceId: message.deviceId,
      lastSimSlot: message.simSlot
    }
    return { ...data, conversations: [updated, ...data.conversations.filter((c) => c.contact !== message.contact)] }
  })
}

// ── Mutations ────────────────────────────────────────────────────────────────

/**
 * Sends a text. The bubble is optimistic: while the request runs, the thread renders the
 * mutation's variables (`usePendingSends`); on success the server's message replaces it in
 * the cache before the mutation settles, so there is never a duplicate or a gap.
 */
export const useSendMessage = (workspaceId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationKey: messageKeys.send(workspaceId),
    mutationFn: (input: SendInput) => messagesApi.send(workspaceId, input),
    onSuccess: (message) => applySent(workspaceId, message, qc),
    // A failed request may still have stored the message (`dispatch_failed` stores it as
    // failed): refetch so the server's copy shows.
    onSettled: (_data, _error, input) => {
      void qc.invalidateQueries({ queryKey: messageKeys.thread(workspaceId, input.to) })
      void qc.invalidateQueries({ queryKey: messageKeys.conversations(workspaceId) })
    }
  })
}

/** Marks a contact's inbound texts read and clears its badge right away. */
export const useMarkRead = (workspaceId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (contact: string) => messagesApi.markRead(workspaceId, contact),
    onMutate: (contact) => {
      qc.setQueryData<ConversationsData>(messageKeys.conversations(workspaceId), (data) =>
        data
          ? { ...data, conversations: data.conversations.map((c) => (c.contact === contact ? { ...c, unreadCount: 0 } : c)) }
          : data
      )
    },
    onSettled: () => qc.invalidateQueries({ queryKey: messageKeys.conversations(workspaceId) })
  })
}
