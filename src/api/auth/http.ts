import { Effect, Schema } from "effect"
import { refusedResponse } from "../policy/WorkspacePolicy.js"
import { BadRequest, type HttpError } from "./errors.js"

export const json = (body: unknown, init: ResponseInit = {}): Response => Response.json(body, init)

export const noContent = (headers: HeadersInit = {}): Response => new Response(null, { status: 204, headers })

export const redirect = (location: string, headers: Array<[string, string]> = [], status = 302): Response =>
  new Response(null, { status, headers: [["Location", location], ...headers] })

/** Parses a JSON body and decodes it with `schema`; any failure is a 400. */
export const decodeJsonBody = <T>(request: Request, schema: Schema.Decoder<T>): Effect.Effect<T, BadRequest> =>
  Effect.tryPromise({ try: () => request.json(), catch: () => new BadRequest({ reason: "body must be JSON" }) }).pipe(
    Effect.flatMap((body) =>
      Schema.decodeUnknownEffect(schema)(body).pipe(Effect.mapError((e) => new BadRequest({ reason: e.message })))
    )
  )

export const readCookie = (request: Request, name: string): string | null => {
  const header = request.headers.get("Cookie")
  if (!header) return null
  for (const part of header.split(";")) {
    const eq = part.indexOf("=")
    if (eq > 0 && part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim())
  }
  return null
}

export const setCookie = (
  name: string,
  value: string,
  options: { readonly maxAgeSeconds: number; readonly path?: string }
): [string, string] => [
  "Set-Cookie",
  `${name}=${encodeURIComponent(value)}; Path=${options.path ?? "/"}; Max-Age=${options.maxAgeSeconds}; HttpOnly; Secure; SameSite=Lax`
]

export const clearCookie = (name: string, path = "/"): [string, string] => [
  "Set-Cookie",
  `${name}=; Path=${path}; Max-Age=0; HttpOnly; Secure; SameSite=Lax`
]

/** Client IP as seen by Cloudflare. */
export const clientIp = (request: Request): string | null => request.headers.get("CF-Connecting-IP")

const errorBody = (status: number, error: string, message: string, headers: HeadersInit = {}) =>
  json({ error, message }, { status, headers })

/** Maps every expected failure to a JSON error response. Internal details are only logged. */
export const errorResponse = (error: HttpError): Response => {
  switch (error._tag) {
    case "BadRequest":
      return errorBody(400, "bad_request", error.reason)
    case "Unauthorized":
      return errorBody(401, "unauthorized", "Sign in or provide a valid token")
    case "Forbidden":
      return errorBody(403, "forbidden", error.reason)
    case "NotFound":
      return errorBody(404, "not_found", `${error.what} not found`)
    case "PairingCodeInvalid":
      return error.reason === "unknown"
        ? errorBody(404, "invalid_code", "Invalid or expired code")
        : errorBody(410, "invalid_code", "Invalid or expired code")
    case "RateLimited":
      return errorBody(429, "rate_limited", "Too many attempts, try again later", {
        "Retry-After": String(error.retryAfterSeconds)
      })
    case "ProviderError":
      console.error("auth provider error", error.provider, error.reason)
      return errorBody(502, "provider_error", `Sign-in provider ${error.provider} failed`)
    case "ConfigMissing":
      console.error("auth config missing", error.name)
      return errorBody(500, "not_configured", "Server is not configured for this action")
    case "DbError":
      console.error("auth db error", error.cause)
      return errorBody(500, "internal", "Internal error")
    case "Refused":
      return refusedResponse(error)
  }
}
