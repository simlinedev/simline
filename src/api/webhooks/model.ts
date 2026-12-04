import { Schema } from "effect"

/** Event types an endpoint can subscribe to. */
export const WebhookEventType = Schema.Literals([
  "message.received",
  "message.sent",
  "message.delivered",
  "message.failed",
  "device.online",
  "device.offline"
])
export type WebhookEventType = typeof WebhookEventType.Type
export const ALL_EVENT_TYPES: ReadonlyArray<WebhookEventType> = WebhookEventType.literals

/** Sent by `POST /v1/webhooks/{id}/test`; ignores the endpoint's filters and is never retried. */
export const TEST_EVENT_TYPE = "webhook.test"

/** Payload POSTed to an endpoint. `id` is stable across retries and replays: dedupe on it. */
export interface WebhookPayload {
  readonly id: string
  readonly type: string
  readonly createdAt: string
  readonly data: unknown
}

export const WEBHOOK_SECRET_PREFIX = "whsec_"
export const MAX_ENDPOINTS_PER_WORKSPACE = 20
/** Delivery log size per endpoint. */
export const ATTEMPT_LOG_SIZE = 100
export const RESPONSE_SNIPPET_LENGTH = 500
export const DELIVERY_TIMEOUT_MS = 10_000
/** An attempt holds its delivery this long; a crashed attempt is retried after it. */
export const LEASE_MS = 60_000
/** A rotated-out secret keeps signing (second `v1=`) this long by default. */
export const DEFAULT_ROTATION_GRACE_SECONDS = 24 * 3600
/** An endpoint failing continuously this long is disabled and its owners emailed. */
export const AUTO_DISABLE_AFTER_MS = 3 * 24 * 3600_000
/** Outbox rows and their deliveries are kept this long. */
export const EVENT_RETENTION_MS = 30 * 24 * 3600_000

/**
 * Delay before attempt n+1 after attempt n failed (seconds). 8 attempts spread over ~22 h:
 * immediately, +30 s, +2 min, +10 min, +1 h, +3 h, +6 h, +12 h (12 h is the Queues maximum
 * delay). After the 8th failure the delivery is dead-lettered (`failed`; replayable).
 */
export const RETRY_DELAYS_SECONDS: ReadonlyArray<number> = [30, 120, 600, 3600, 3 * 3600, 6 * 3600, 12 * 3600]
export const MAX_ATTEMPTS = RETRY_DELAYS_SECONDS.length + 1

/**
 * What happens after a failed attempt number `attempt` (1-based): retry after a delay, or
 * dead-letter. Test events get one attempt.
 */
export const afterFailure = (
  attempt: number,
  eventType: string
): { readonly _tag: "Retry"; readonly delaySeconds: number } | { readonly _tag: "DeadLetter" } => {
  if (eventType === TEST_EVENT_TYPE) return { _tag: "DeadLetter" }
  const delay = RETRY_DELAYS_SECONDS[attempt - 1]
  return delay === undefined ? { _tag: "DeadLetter" } : { _tag: "Retry", delaySeconds: delay }
}

/** Whether an endpoint failing since `failingSince` should be disabled at `now`. */
export const shouldAutoDisable = (failingSince: number | null, now: number): boolean =>
  failingSince !== null && now - failingSince >= AUTO_DISABLE_AFTER_MS

/** Does an endpoint with these filters want this event? Test events always match. */
export const matchesFilters = (
  endpoint: { readonly events: ReadonlyArray<string>; readonly deviceIds: ReadonlyArray<string> | null },
  event: { readonly type: string; readonly deviceId: string | null }
): boolean => {
  if (event.type === TEST_EVENT_TYPE) return true
  if (!endpoint.events.includes(event.type)) return false
  if (endpoint.deviceIds === null) return true
  return event.deviceId !== null && endpoint.deviceIds.includes(event.deviceId)
}
