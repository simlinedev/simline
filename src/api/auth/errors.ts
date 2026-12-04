import { Data } from "effect"
import type { Refused } from "../policy/WorkspacePolicy.js"

/** D1 or another dependency failed unexpectedly. Maps to 500. */
export class DbError extends Data.TaggedError("DbError")<{ readonly cause: unknown }> {}

/** A required secret or setting is missing. Maps to 500 (fail closed). */
export class ConfigMissing extends Data.TaggedError("ConfigMissing")<{ readonly name: string }> {}

/** An external provider (email, OAuth, Turnstile) failed. Maps to 502. */
export class ProviderError extends Data.TaggedError("ProviderError")<{
  readonly provider: string
  readonly reason: string
}> {}

export class BadRequest extends Data.TaggedError("BadRequest")<{ readonly reason: string }> {}
export class Unauthorized extends Data.TaggedError("Unauthorized")<{}> {}
export class Forbidden extends Data.TaggedError("Forbidden")<{ readonly reason: string }> {}
export class NotFound extends Data.TaggedError("NotFound")<{ readonly what: string }> {}
export class RateLimited extends Data.TaggedError("RateLimited")<{ readonly retryAfterSeconds: number }> {}

/** Pairing code unknown (404) or already used / expired (410). Android maps both to "invalid code". */
export class PairingCodeInvalid extends Data.TaggedError("PairingCodeInvalid")<{
  readonly reason: "unknown" | "expired" | "used"
}> {}

export type HttpError =
  | DbError
  | ConfigMissing
  | ProviderError
  | BadRequest
  | Unauthorized
  | Forbidden
  | NotFound
  | RateLimited
  | PairingCodeInvalid
  /** Turned down by the workspace policy; carries its own status and body. */
  | Refused
