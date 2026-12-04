import type { AppVersionPolicy } from "../../protocol/index.js"
import { Clock, Context, Effect, Layer, Option } from "effect"
import { appVersionPolicy } from "../appVersions/policy.js"
import type { Env } from "../env.js"
import { ContactOptedOut, UsageLimitExceeded } from "../http/errors.js"
import { type SendAttempt, WorkspacePolicy } from "../policy/WorkspacePolicy.js"
import { MessagesRepo } from "./MessagesRepo.js"
import { findOptOut } from "./optOut.js"

/** Default for `MAX_SENDS_PER_DAY`: a per-day safety cap per workspace. */
export const DEFAULT_MAX_SENDS_PER_DAY = 10_000
/** How long the phone may still send a message after it was accepted by the API. */
export const MESSAGE_TTL_MS = 24 * 60 * 60 * 1000
/** An idempotency key returns the original message for this long. */
export const IDEMPOTENCY_WINDOW_MS = 24 * 60 * 60 * 1000

const DAY_MS = 24 * 60 * 60 * 1000

export class MessagingConfig extends Context.Service<
  MessagingConfig,
  {
    /** Outbound messages per workspace per UTC day. */
    readonly maxSendsPerDay: number
    /** `ENVIRONMENT === "development"`: the dev phone joins the sending workspace. */
    readonly isDevelopment: boolean
    /** App update policy: devices below the minimum version get no sends. Absent = none. */
    readonly versionPolicy?: AppVersionPolicy
  }
>()("simline/api/messages/MessagingConfig") {
  static readonly layer = (env: Env) => {
    const parsed = Number(env.MAX_SENDS_PER_DAY)
    return Layer.succeed(
      MessagingConfig,
      MessagingConfig.of({
        maxSendsPerDay:
          env.MAX_SENDS_PER_DAY !== undefined && Number.isInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_MAX_SENDS_PER_DAY,
        isDevelopment: env.ENVIRONMENT === "development",
        versionPolicy: appVersionPolicy(env.APP_VERSION_POLICY)
      })
    )
  }
}

/** What is being sent, for the checks below. */
export type { SendAttempt }

/**
 * Every check that can refuse a send, in one place, run before anything is stored.
 *
 * - STOP / opt-out: a contact who texted STOP (or UNSUBSCRIBE, ARRÊT, …) to this
 *   workspace is refused (409 `contact_opted_out`) for every caller — API keys, the
 *   dashboard and MCP agents — until they text START.
 * - The workspace policy (`policy/WorkspacePolicy.ts`, `beforeSend`), which answers with its
 *   own `Refused` status and body.
 * - The workspace's daily cap `MAX_SENDS_PER_DAY` (429). Concurrent sends can overshoot it by
 *   the number in flight; it is a usage limit, not a security boundary.
 *
 * Received texts never pass through here: nothing limits them.
 */
export const assertCanSend = Effect.fn("assertCanSend")(function* (attempt: SendAttempt) {
  const optOut = yield* findOptOut(attempt.workspaceId, attempt.to)
  if (Option.isSome(optOut)) {
    return yield* new ContactOptedOut({ contact: attempt.to, keyword: optOut.value.keyword, at: optOut.value.at })
  }
  yield* (yield* WorkspacePolicy).beforeSend(attempt)
  const { maxSendsPerDay } = yield* MessagingConfig
  const now = yield* Clock.currentTimeMillis
  const dayStart = now - (now % DAY_MS)
  const sentToday = yield* (yield* MessagesRepo).countOutboundSince(attempt.workspaceId, dayStart)
  if (sentToday >= maxSendsPerDay) {
    return yield* new UsageLimitExceeded({
      limit: maxSendsPerDay,
      retryAfterSeconds: Math.ceil((dayStart + DAY_MS - now) / 1000)
    })
  }
})
