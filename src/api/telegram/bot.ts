/**
 * What the bot posts and edits: forwarded texts, the status of texts sent from
 * Telegram, approval cards and alerts. Called from the device-events consumer hook
 * (`hook.ts`), the webhook (`webhook.ts`), the cron sweep (`sweep.ts`) and the dashboard
 * routes. Nothing here throws at the caller: Telegram failures are logged, and a chat that
 * blocked or removed the bot is marked inactive.
 */
import { Clock, Effect, Option } from "effect"
import { type Approval, ApprovalsRepo } from "../agents/ApprovalsRepo.js"
import { MessagesRepo, type StoredMessage } from "../messages/MessagesRepo.js"
import { classifyOptKeyword } from "../messages/optOut.js"
import { SenderDirectory } from "../messages/sender.js"
import { chatIsGone, editMessageText, type InlineKeyboard, type OutgoingMessage, sendMessage, type TelegramError } from "./api.js"
import { approveData, denyData } from "./commands.js"
import {
  approvalMessage,
  type ApprovalView,
  inboundMessage,
  SEND_STATUS_RANK,
  type SendStatus,
  sendStatusMessage,
  sendStatusOf,
  simLabel
} from "./format.js"
import { botToken, TelegramConfig } from "./layer.js"
import * as repo from "./repo.js"
import type { Connection, LinkedChat } from "./repo.js"

const logTelegram = (what: string) => (e: TelegramError) => Effect.logWarning(`telegram ${what} failed`, e.method, e.code, e.description)

/**
 * Posts to one chat. A blocked/removed bot deactivates the chat; a group that became a
 * supergroup is followed to its new id once. None when nothing was posted.
 */
export const post = Effect.fn("telegram.post")(function* (connection: Connection, token: string, message: OutgoingMessage) {
  const send = (chatId: number) => sendMessage(token, { ...message, chatId }).pipe(Effect.map((m) => m.message_id))
  const result = yield* send(message.chatId).pipe(
    Effect.catchTag("TelegramError", (e) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        if (e.migrateToChatId !== undefined) {
          yield* repo.migrateChat(connection.id, message.chatId, e.migrateToChatId, now)
          return yield* send(e.migrateToChatId)
        }
        return yield* Effect.fail(e)
      })
    ),
    Effect.map(Option.some),
    Effect.catchTag("TelegramError", (e) =>
      Effect.gen(function* () {
        if (chatIsGone(e)) yield* repo.deactivateChat(connection.id, message.chatId, e.code === 403 ? "blocked" : "removed", yield* Clock.currentTimeMillis)
        yield* logTelegram("sendMessage")(e)
        return Option.none<number>()
      })
    )
  )
  return result
})

export const edit = Effect.fn("telegram.edit")(function* (token: string, chatId: number, messageId: number, html: string, keyboard?: InlineKeyboard) {
  yield* editMessageText(token, chatId, messageId, html, keyboard).pipe(Effect.catchTag("TelegramError", logTelegram("editMessageText")))
})

/** Posts the same message to every active linked chat; returns (chat, message id) of each post. */
export const broadcast = Effect.fn("telegram.broadcast")(function* (connection: Connection, html: string) {
  const token = yield* botToken(connection)
  if (token === null) return []
  const chats = yield* repo.activeChats(connection.id)
  const posted: Array<{ readonly chat: LinkedChat; readonly tgMessageId: number }> = []
  for (const chat of chats) {
    const id = yield* post(connection, token, { chatId: chat.chatId, html })
    if (Option.isSome(id)) posted.push({ chat, tgMessageId: id.value })
  }
  return posted
})

const simLabelFor = Effect.fn("telegram.simLabelFor")(function* (deviceId: string | null, simSlot: number | null) {
  if (deviceId === null) return null
  return simLabel(yield* repo.simInfo(deviceId, simSlot))
})

// ── Inbound texts ────────────────────────────────────────────────────────────

/** A new inbound text → every linked chat. Each post is mapped back to the contact and SIM. */
export const forwardInbound = Effect.fn("telegram.forwardInbound")(function* (inbound: StoredMessage) {
  const { workspaceId, message } = inbound
  if (message.direction !== "inbound") return
  const connection = yield* repo.connectionForWorkspace(workspaceId)
  if (Option.isNone(connection) || !connection.value.settings.forwardTexts) return
  const c = connection.value
  const html = inboundMessage({
    contact: message.contact,
    sim: (yield* simLabelFor(message.deviceId, message.simSlot)) ?? "Simline",
    body: c.settings.includeText ? message.body : null,
    at: Date.parse(message.createdAt),
    timeZone: c.timeZone,
    optKeyword: classifyOptKeyword(message.body)
  })
  const now = yield* Clock.currentTimeMillis
  for (const { chat, tgMessageId } of yield* broadcast(c, html)) {
    yield* repo.insertThread(
      {
        connectionId: c.id,
        chatId: chat.chatId,
        tgMessageId,
        workspaceId,
        contact: message.contact,
        deviceId: message.deviceId,
        simSlot: message.simSlot,
        messageId: message.id
      },
      now
    )
  }
})

// ── Texts sent from Telegram ─────────────────────────────────────────────────

/**
 * Brings a Telegram-sent text's status message up to date (Sending → Sent → Delivered /
 * Failed). Only moves forward; concurrent calls edit at most once per status.
 */
export const refreshSend = Effect.fn("telegram.refreshSend")(function* (messageId: string) {
  const send = yield* repo.findSend(messageId)
  if (Option.isNone(send)) return
  const s = send.value
  const connection = yield* repo.findConnection(s.connection_id)
  if (Option.isNone(connection)) return
  const message = yield* (yield* MessagesRepo).find(connection.value.workspaceId, messageId)
  if (Option.isNone(message)) return
  const target = sendStatusOf(message.value.status)
  const shown = s.shown as SendStatus
  if (target === shown || SEND_STATUS_RANK[target] < SEND_STATUS_RANK[shown] || (shown === "failed" && target === "delivered")) return
  if (!(yield* repo.markSendShown(messageId, s.shown, target))) return
  const token = yield* botToken(connection.value)
  if (token === null) return
  const html = sendStatusMessage({
    contact: message.value.contact,
    sim: yield* simLabelFor(message.value.deviceId, message.value.simSlot),
    status: target,
    errorCode: message.value.errorCode
  })
  yield* edit(token, s.chat_id, s.tg_message_id, html)
})

// ── Approvals ────────────────────────────────────────────────────────────────

const approvalKeyboard = (appOrigin: string, approvalId: string): InlineKeyboard => [
  [
    { text: "Approve", callback_data: approveData(approvalId) },
    { text: "Deny", callback_data: denyData(approvalId) }
  ],
  // Telegram only accepts http(s) URLs it can reach; local dashboards get no button.
  ...(appOrigin.startsWith("https://") ? [[{ text: "Edit in dashboard", url: `${appOrigin}/approvals` }]] : [])
]

const approvalView = Effect.fn("telegram.approvalView")(function* (connection: Connection, approval: Approval, decidedByName: string | null) {
  const decidedByUser = approval.decidedBy === null ? Option.none<string>() : yield* repo.userName(approval.decidedBy)
  const from = approval.from
  const sim =
    from === null || from === "auto"
      ? null
      : typeof from === "string"
        ? from.startsWith("dev_")
          ? yield* simLabelFor(from, null)
          : yield* (yield* SenderDirectory).resolveSender(connection.workspaceId, from).pipe(
              Effect.flatMap(Option.match({ onNone: () => Effect.succeed<string | null>(from), onSome: (s) => simLabelFor(s.deviceId, s.simSlot) })),
              Effect.catchTag("BadRequest", () => Effect.succeed<string | null>(from))
            )
        : yield* simLabelFor(from.deviceId, from.simSlot)
  const decided = approval.status !== "pending" && approval.status !== "expired"
  return {
    agentName: approval.agentName,
    contact: approval.contact,
    body: connection.settings.includeText ? approval.body : null,
    sim,
    reasons: approval.reasons,
    expiresAt: Date.parse(approval.expiresAt),
    timeZone: connection.timeZone,
    status: approval.status,
    decidedBy: !decided ? null : (decidedByName ?? Option.getOrNull(decidedByUser)),
    // Decisions from Telegram carry no Simline user (decided_by is null).
    decidedIn: !decided ? null : decidedByName !== null || approval.decidedBy === null ? "Telegram" : "the dashboard",
    error: approval.error
  } satisfies ApprovalView
})

/** Posts a pending approval with Approve / Deny to every linked chat (once per chat). */
export const postApproval = Effect.fn("telegram.postApproval")(function* (connection: Connection, approvalId: string) {
  const approval = yield* (yield* ApprovalsRepo).find(connection.workspaceId, approvalId)
  if (Option.isNone(approval) || approval.value.status !== "pending") return
  const token = yield* botToken(connection)
  if (token === null) return
  const { appOrigin } = yield* TelegramConfig
  const html = approvalMessage(yield* approvalView(connection, approval.value, null))
  const now = yield* Clock.currentTimeMillis
  for (const chat of yield* repo.activeChats(connection.id)) {
    if (!(yield* repo.claimApprovalPost(approvalId, connection.id, chat.chatId, now))) continue
    const id = yield* post(connection, token, { chatId: chat.chatId, html, keyboard: approvalKeyboard(appOrigin, approvalId) })
    yield* Option.match(id, {
      onNone: () => repo.dropApprovalPost(approvalId, chat.chatId),
      onSome: (tgMessageId) => repo.setApprovalPostMessage(approvalId, chat.chatId, tgMessageId)
    })
  }
})

/** Edits every post of an approval to its current state (decided here or in the dashboard). */
export const refreshApproval = Effect.fn("telegram.refreshApproval")(function* (connection: Connection, approvalId: string) {
  const approval = yield* (yield* ApprovalsRepo).find(connection.workspaceId, approvalId)
  if (Option.isNone(approval)) return
  const a = approval.value
  // Approved but its send not recorded yet: wait for the outcome.
  if (a.status === "pending" || (a.status === "approved" && a.messageId === null)) return
  const posts = yield* repo.approvalPosts(approvalId)
  if (posts.length === 0) return
  const token = yield* botToken(connection)
  if (token === null) return
  const html = approvalMessage(yield* approvalView(connection, a, posts.find((p) => p.decided_by_name !== null)?.decided_by_name ?? null))
  for (const p of posts) {
    if (p.shown === a.status) continue
    if (!(yield* repo.markApprovalPostShown(approvalId, p.chat_id, p.shown, a.status))) continue
    yield* edit(token, p.chat_id, p.tg_message_id, html, [])
  }
})

/**
 * Posts approvals nobody posted yet and updates posts of approvals decided since. Runs after
 * agent / approval requests (fast path) and from the cron sweep (safety net).
 */
export const syncApprovals = Effect.fn("telegram.syncApprovals")(function* () {
  const now = yield* Clock.currentTimeMillis
  const connections = new Map<string, Option.Option<Connection>>()
  const connectionOf = (workspaceId: string) =>
    Effect.gen(function* () {
      const cached = connections.get(workspaceId)
      if (cached !== undefined) return cached
      const found = yield* repo.connectionForWorkspace(workspaceId)
      connections.set(workspaceId, found)
      return found
    })
  for (const row of yield* repo.unpostedApprovals(now, 20)) {
    const c = yield* connectionOf(row.workspace_id)
    if (Option.isSome(c)) yield* postApproval(c.value, row.id)
  }
  for (const row of yield* repo.staleApprovalPosts(now, now - 3 * 60 * 60 * 1000, 50)) {
    const c = yield* connectionOf(row.workspace_id)
    if (Option.isSome(c)) yield* refreshApproval(c.value, row.approval_id)
  }
})
