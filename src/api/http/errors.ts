import { versionNameOf } from "../../protocol/index.js"
import { Data } from "effect"
import type { HttpError } from "../auth/errors.js"
import { errorResponse, json } from "../auth/http.js"

/** The workspace hit its daily send limit (`MAX_SENDS_PER_DAY`). Maps to 429. */
export class UsageLimitExceeded extends Data.TaggedError("UsageLimitExceeded")<{
  readonly limit: number
  readonly retryAfterSeconds: number
}> {}

/** No phone can take the message (none paired, or the requested one is unusable). Maps to 409. */
export class NoDevice extends Data.TaggedError("NoDevice")<{ readonly reason: string }> {}

/**
 * `from` names a device whose app is below the minimum supported version: the
 * server refuses it, so nothing would ever go out. Maps to 409 `device_update_required`.
 */
export class DeviceUpdateRequired extends Data.TaggedError("DeviceUpdateRequired")<{
  readonly deviceId: string
  readonly deviceName: string
  readonly appVersionCode: number
  readonly minVersionCode: number
  readonly updateUrl: string
}> {}

/** The message was stored but its DeviceSession could not take it. Maps to 503. */
export class DispatchFailed extends Data.TaggedError("DispatchFailed")<{
  readonly messageId: string
  readonly detail: string
}> {}

/** The contact texted STOP (or similar) to this workspace. Maps to 409. */
export class ContactOptedOut extends Data.TaggedError("ContactOptedOut")<{
  readonly contact: string
  readonly keyword: string
  readonly at: string
}> {}

export type ApiError = HttpError | UsageLimitExceeded | NoDevice | DeviceUpdateRequired | DispatchFailed | ContactOptedOut

/** JSON error body `{ error, message }`, like the auth routes. */
export const apiErrorResponse = (error: ApiError): Response => {
  switch (error._tag) {
    case "UsageLimitExceeded":
      return json(
        {
          error: "usage_limit",
          message: `Daily send limit of ${error.limit} messages reached for this workspace; it resets at 00:00 UTC`
        },
        { status: 429, headers: { "Retry-After": String(error.retryAfterSeconds) } }
      )
    case "NoDevice":
      return json({ error: "no_device", message: error.reason }, { status: 409 })
    case "DeviceUpdateRequired":
      return json(
        {
          error: "device_update_required",
          message: `${error.deviceName} runs an outdated Simline app (version ${versionNameOf(error.appVersionCode)}) that no longer sends texts. Update it to ${versionNameOf(error.minVersionCode)} or later: ${error.updateUrl}`,
          deviceId: error.deviceId,
          appVersionCode: error.appVersionCode,
          minVersionCode: error.minVersionCode,
          updateUrl: error.updateUrl
        },
        { status: 409 }
      )
    case "ContactOptedOut":
      return json(
        {
          error: "contact_opted_out",
          message: `${error.contact} replied ${error.keyword} and has opted out of texts from this workspace. They can opt back in by texting START.`,
          optedOutAt: error.at
        },
        { status: 409 }
      )
    case "DispatchFailed":
      console.error("dispatch failed", error.messageId, error.detail)
      return json(
        { error: "dispatch_failed", message: "The phone's session could not take the message; it was marked failed", id: error.messageId },
        { status: 503, headers: { "Retry-After": "5" } }
      )
    default:
      return errorResponse(error)
  }
}
