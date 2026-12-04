/**
 * Telegram (src/api/telegram): schemas, calls, queries and mutations for
 * `/v1/telegram/*`. The bot token goes up once and never comes back.
 */
import { queryOptions, useMutation, useQueryClient } from "@tanstack/react-query"
import { Schema } from "effect"
import { requestJson, requestVoid, run } from "../../../api/client"
import { queryKeys } from "../../../api/queries"

export const TelegramSettings = Schema.Struct({
  forwardTexts: Schema.Boolean,
  includeText: Schema.Boolean,
  approvals: Schema.Boolean,
  alerts: Schema.Struct({ deviceOffline: Schema.Boolean, webhookDisabled: Schema.Boolean, usage: Schema.Boolean })
})
export type TelegramSettings = typeof TelegramSettings.Type

export const LinkedChat = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["private", "group", "supergroup", "channel"]),
  title: Schema.String,
  username: Schema.NullOr(Schema.String),
  linkedBy: Schema.NullOr(Schema.String),
  active: Schema.Boolean,
  inactiveReason: Schema.NullOr(Schema.String),
  linkedAt: Schema.String
})
export type LinkedChat = typeof LinkedChat.Type

export const TelegramState = Schema.Struct({
  workspaceId: Schema.String,
  /** False when the server can't store bot tokens yet. */
  available: Schema.Boolean,
  /** Workspace owners can connect, change settings and remove chats. */
  canManage: Schema.Boolean,
  connection: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      bot: Schema.Struct({ id: Schema.Number, username: Schema.String, name: Schema.String, link: Schema.String }),
      settings: TelegramSettings,
      timeZone: Schema.String,
      connectedAt: Schema.String,
      updatedAt: Schema.String
    })
  ),
  chats: Schema.Array(LinkedChat)
})
export type TelegramState = typeof TelegramState.Type

export const LinkCode = Schema.Struct({
  code: Schema.String,
  url: Schema.String,
  groupUrl: Schema.String,
  groupCommand: Schema.String,
  expiresAt: Schema.String
})
export type LinkCode = typeof LinkCode.Type

export interface SettingsPatch {
  readonly forwardTexts?: boolean
  readonly includeText?: boolean
  readonly approvals?: boolean
  readonly alerts?: Partial<TelegramSettings["alerts"]>
}

const ws = (path: string, workspaceId: string) => `${path}?workspaceId=${encodeURIComponent(workspaceId)}`

/** The browser's time zone, for times in bot messages. */
const browserTimeZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone
  } catch {
    return undefined
  }
}

export const telegramApi = {
  get: (workspaceId: string, signal?: AbortSignal) => run(requestJson(ws("/v1/telegram", workspaceId), TelegramState, { signal })),
  connect: (workspaceId: string, token: string) =>
    run(
      requestJson(ws("/v1/telegram/connection", workspaceId), TelegramState, {
        method: "POST",
        body: { token, ...(browserTimeZone() ? { timeZone: browserTimeZone() } : {}) }
      })
    ),
  disconnect: (workspaceId: string) => run(requestVoid(ws("/v1/telegram/connection", workspaceId), { method: "DELETE" })),
  update: (workspaceId: string, patch: SettingsPatch) =>
    run(requestJson(ws("/v1/telegram/settings", workspaceId), TelegramState, { method: "PATCH", body: patch })),
  linkCode: (workspaceId: string) => run(requestJson(ws("/v1/telegram/link-codes", workspaceId), LinkCode, { method: "POST", body: {} })),
  removeChat: (workspaceId: string, chatId: string) =>
    run(requestVoid(ws(`/v1/telegram/chats/${encodeURIComponent(chatId)}`, workspaceId), { method: "DELETE" }))
}

export const telegramKey = (workspaceId: string) => [...queryKeys.workspace(workspaceId), "telegram"] as const

/** Polled while the page is open, so a chat that just pressed Start shows up. */
export const telegramQuery = (workspaceId: string) =>
  queryOptions({ queryKey: telegramKey(workspaceId), queryFn: ({ signal }) => telegramApi.get(workspaceId, signal), refetchInterval: 5_000 })

const useSetState = (workspaceId: string) => {
  const qc = useQueryClient()
  return (state: TelegramState) => qc.setQueryData(telegramKey(workspaceId), state)
}

const useInvalidate = (workspaceId: string) => {
  const qc = useQueryClient()
  return () => qc.invalidateQueries({ queryKey: telegramKey(workspaceId) })
}

/** The token lives only in the mutation's variables (gcTime 0) and the input, never the cache. */
export const useConnect = (workspaceId: string) => {
  const setState = useSetState(workspaceId)
  return useMutation({ mutationFn: (token: string) => telegramApi.connect(workspaceId, token), onSuccess: setState, gcTime: 0 })
}

export const useUpdateTelegram = (workspaceId: string) => {
  const setState = useSetState(workspaceId)
  return useMutation({ mutationFn: (patch: SettingsPatch) => telegramApi.update(workspaceId, patch), onSuccess: setState })
}

export const useDisconnect = (workspaceId: string) => {
  const invalidate = useInvalidate(workspaceId)
  return useMutation({ mutationFn: () => telegramApi.disconnect(workspaceId), onSuccess: invalidate })
}

export const useLinkCode = (workspaceId: string) => useMutation({ mutationFn: () => telegramApi.linkCode(workspaceId), gcTime: 0 })

export const useRemoveChat = (workspaceId: string) => {
  const invalidate = useInvalidate(workspaceId)
  return useMutation({ mutationFn: (chatId: string) => telegramApi.removeChat(workspaceId, chatId), onSuccess: invalidate })
}
