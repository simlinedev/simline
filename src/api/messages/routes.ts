import { Effect, Option, Schema } from "effect"
import { BadRequest, NotFound } from "../auth/errors.js"
import { decodeJsonBody, json, noContent } from "../auth/http.js"
import { requireCaller } from "../http/caller.js"
import type { Handler } from "../http/types.js"
import { MessagesRepo } from "./MessagesRepo.js"
import { decodeCursor, Direction, encodeCursor, MessageStatus, pageSize } from "./model.js"
import { IdempotencyKey, SendMessageBody, sendMessage } from "./send.js"

/**
 * `/v1/messages` and `/v1/conversations`. Bearer API key (`send` / `read` scope) or the
 * dashboard's session cookie. Everything is scoped to the caller's workspace; ids from
 * another workspace are 404.
 */

const decodeQuery = <T>(schema: Schema.Decoder<T>, name: string, value: string | null) =>
  value === null
    ? Effect.succeed(undefined)
    : Schema.decodeUnknownEffect(schema)(value).pipe(Effect.mapError(() => new BadRequest({ reason: `invalid ${name}` })))

const pathContact = (raw: string) =>
  Effect.try({ try: () => decodeURIComponent(raw), catch: () => new BadRequest({ reason: "invalid contact" }) })

export const createMessage: Handler = Effect.fn("messages.create")(function* (request) {
  const caller = yield* requireCaller(request, "send")
  const body = yield* decodeJsonBody(request, SendMessageBody)
  const headerKey = yield* decodeQuery(IdempotencyKey, "Idempotency-Key header", request.headers.get("Idempotency-Key"))
  const idempotencyKey = body.idempotencyKey ?? headerKey
  const { message, replayed } = yield* sendMessage(caller, {
    ...body,
    ...(idempotencyKey === undefined ? {} : { idempotencyKey })
  })
  return json(message, { status: replayed ? 200 : 202, headers: replayed ? { "Idempotent-Replayed": "true" } : {} })
})

export const getMessage: Handler = Effect.fn("messages.get")(function* (request, [id = ""]) {
  const caller = yield* requireCaller(request, "read")
  const repo = yield* MessagesRepo
  const message = yield* repo.find(caller.workspaceId, id)
  if (Option.isNone(message)) return yield* new NotFound({ what: "message" })
  return json({ ...message.value, events: yield* repo.timeline(id) })
})

export const listMessages: Handler = Effect.fn("messages.list")(function* (request) {
  const caller = yield* requireCaller(request, "read")
  const query = new URL(request.url).searchParams
  const page = yield* (yield* MessagesRepo).list(
    caller.workspaceId,
    {
      contact: query.get("contact") ?? undefined,
      status: yield* decodeQuery(MessageStatus, "status", query.get("status")),
      deviceId: query.get("deviceId") ?? undefined,
      direction: yield* decodeQuery(Direction, "direction", query.get("direction"))
    },
    yield* decodeCursor(query.get("cursor")),
    yield* pageSize(query.get("limit"))
  )
  return json({ messages: page.items, nextCursor: page.next === null ? null : encodeCursor(page.next) })
})

export const listConversations: Handler = Effect.fn("conversations.list")(function* (request) {
  const caller = yield* requireCaller(request, "read")
  const query = new URL(request.url).searchParams
  const page = yield* (yield* MessagesRepo).listConversations(
    caller.workspaceId,
    yield* decodeCursor(query.get("cursor")),
    yield* pageSize(query.get("limit"))
  )
  return json({ conversations: page.items, nextCursor: page.next === null ? null : encodeCursor(page.next) })
})

export const getConversation: Handler = Effect.fn("conversations.get")(function* (request, [raw = ""]) {
  const caller = yield* requireCaller(request, "read")
  const contact = yield* pathContact(raw)
  const query = new URL(request.url).searchParams
  const repo = yield* MessagesRepo
  const conversation = yield* repo.findConversation(caller.workspaceId, contact)
  if (Option.isNone(conversation)) return yield* new NotFound({ what: "conversation" })
  const page = yield* repo.list(
    caller.workspaceId,
    { contact },
    yield* decodeCursor(query.get("cursor")),
    yield* pageSize(query.get("limit"))
  )
  return json({
    conversation: conversation.value,
    messages: page.items,
    nextCursor: page.next === null ? null : encodeCursor(page.next)
  })
})

export const markConversationRead: Handler = Effect.fn("conversations.read")(function* (request, [raw = ""]) {
  const caller = yield* requireCaller(request, "read")
  const contact = yield* pathContact(raw)
  const repo = yield* MessagesRepo
  if (Option.isNone(yield* repo.findConversation(caller.workspaceId, contact))) {
    return yield* new NotFound({ what: "conversation" })
  }
  yield* repo.markRead(caller.workspaceId, contact)
  return noContent()
})
