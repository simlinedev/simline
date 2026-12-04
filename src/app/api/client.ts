/**
 * Typed client for api.simline.dev. Session is the API's `simline_session` cookie
 * (SameSite=Lax; app.simline.dev is same-site), so every call sends credentials.
 */
import { Cause, Data, Effect, Exit, Schema } from "effect"
import { API_BASE_URL } from "../lib/config"
import {
  Device,
  DevicesResponse,
  ErrorBody,
  Me,
  Member,
  MembersResponse,
  PairingCode,
  InboundFilters,
  type InboundFilterRule,
  type Role,
  Sim,
  Workspace
} from "./schemas"

/** `PATCH /v1/devices/{id}/sims/{simId}`. `null` clears label / number. */
export interface SimPatch {
  readonly label?: string | null
  readonly phoneNumber?: string | null
  readonly isDefaultSender?: boolean
  readonly sendingEnabled?: boolean
}

/** `PUT /v1/devices/{id}/inbound-filters`. `simSlots: null` = every SIM. */
export interface InboundFiltersInput {
  readonly simSlots: ReadonlyArray<number> | null
  readonly blockOneTimeCodes: boolean
  readonly rules: ReadonlyArray<InboundFilterRule>
}

/**
 * Every failure the UI handles. `code` is the API's `error` field, or `network` (no answer)
 * or `invalid_response` (the answer didn't match the contract).
 */
export class ApiError extends Data.TaggedError("ApiError")<{
  readonly status: number
  readonly code: string
  readonly message: string
}> {}

export const isApiError = (u: unknown): u is ApiError => u instanceof ApiError

interface CallOptions {
  readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"
  readonly body?: unknown
  readonly signal?: AbortSignal | undefined
}

const send = (path: string, options: CallOptions) =>
  Effect.tryPromise({
    try: () =>
      fetch(`${API_BASE_URL}${path}`, {
        method: options.method ?? "GET",
        credentials: "include",
        headers: options.body === undefined ? { Accept: "application/json" } : { Accept: "application/json", "Content-Type": "application/json" },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        ...(options.signal ? { signal: options.signal } : {})
      }),
    catch: () => new ApiError({ status: 0, code: "network", message: "Can't reach Simline. Check your connection and try again." })
  })

const readJson = (response: Response) =>
  Effect.tryPromise({
    try: () => response.json() as Promise<unknown>,
    catch: () => new ApiError({ status: response.status, code: "invalid_response", message: "Unexpected response from the server." })
  })

/** Non-2xx: decode `{ error, message }`, falling back to the status line. */
const failure = (response: Response) =>
  readJson(response).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(ErrorBody)),
    Effect.matchEffect({
      onSuccess: (body) =>
        Effect.fail(
          new ApiError({
            status: response.status,
            code: body.error,
            message: body.message
          })
        ),
      onFailure: () =>
        Effect.fail(new ApiError({ status: response.status, code: `http_${response.status}`, message: `Request failed (${response.status}).` }))
    })
  )

const decode = <T>(schema: Schema.Decoder<T>, body: unknown) =>
  Schema.decodeUnknownEffect(schema)(body).pipe(
    Effect.mapError(
      (e) => new ApiError({ status: 200, code: "invalid_response", message: `Unexpected response from the server: ${e.message}` })
    )
  )

/** Runs a request and decodes its JSON body with `schema`. */
export const requestJson = <T>(path: string, schema: Schema.Decoder<T>, options: CallOptions = {}): Effect.Effect<T, ApiError> =>
  send(path, options).pipe(
    Effect.flatMap((response) =>
      response.ok ? readJson(response).pipe(Effect.flatMap((body) => decode(schema, body))) : failure(response)
    )
  )

/** Runs a request whose success has no body we need (202/204). */
export const requestVoid = (path: string, options: CallOptions = {}): Effect.Effect<void, ApiError> =>
  send(path, options).pipe(Effect.flatMap((response) => (response.ok ? Effect.void : failure(response))))

/** Effect → Promise for TanStack Query; rejects with the `ApiError` itself. */
export const run = <A>(effect: Effect.Effect<A, ApiError>): Promise<A> =>
  Effect.runPromiseExit(effect).then((exit) => {
    if (Exit.isSuccess(exit)) return exit.value
    throw Cause.squash(exit.cause)
  })

// ── Endpoints ────────────────────────────────────────────────────────────────

export type OAuthProvider = "google" | "github"

export const oauthStartUrl = (provider: OAuthProvider) => `${API_BASE_URL}/v1/auth/oauth/${provider}/start`

/** `GET /v1/auth/options`: the sign-in methods this server offers. */
export const SignInOptions = Schema.Struct({
  email: Schema.Boolean,
  google: Schema.Boolean,
  github: Schema.Boolean,
  turnstile: Schema.Boolean,
  turnstileSiteKey: Schema.NullOr(Schema.String)
})
export type SignInOptions = typeof SignInOptions.Type

export const api = {
  me: (signal?: AbortSignal) => run(requestJson("/v1/auth/me", Me, { signal })),

  signInOptions: (signal?: AbortSignal) => run(requestJson("/v1/auth/options", SignInOptions, { signal })),

  emailSignIn: (email: string, turnstileToken: string) =>
    run(requestVoid("/v1/auth/email", { method: "POST", body: { email, turnstileToken } })),

  /**
   * The OAuth start route redirects to the provider, or answers an error (e.g. 500
   * `not_configured`). Check first so a misconfiguration is an inline message rather than
   * a page of JSON; the caller then navigates to `oauthStartUrl`.
   */
  checkOAuth: (provider: OAuthProvider) =>
    run(
      Effect.tryPromise({
        try: () => fetch(oauthStartUrl(provider), { credentials: "include", redirect: "manual" }),
        catch: () => new ApiError({ status: 0, code: "network", message: "Can't reach Simline. Check your connection and try again." })
      }).pipe(
        Effect.flatMap((response) =>
          response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400) ? Effect.void : failure(response)
        )
      )
    ),

  signOut: () => run(requestVoid("/v1/auth/sign-out", { method: "POST" })),
  deleteAccount: () => run(requestVoid("/v1/account", { method: "DELETE" })),

  createWorkspace: (name: string) => run(requestJson("/v1/workspaces", Workspace, { method: "POST", body: { name } })),

  members: (workspaceId: string, signal?: AbortSignal) =>
    run(
      requestJson(`/v1/workspaces/${encodeURIComponent(workspaceId)}/members`, MembersResponse, { signal }).pipe(
        Effect.map((r): ReadonlyArray<Member> => r.members)
      )
    ),
  addMember: (workspaceId: string, email: string, role: Role) =>
    run(requestVoid(`/v1/workspaces/${encodeURIComponent(workspaceId)}/members`, { method: "POST", body: { email, role } })),
  removeMember: (workspaceId: string, userId: string) =>
    run(
      requestVoid(`/v1/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(userId)}`, { method: "DELETE" })
    ),

  devices: (workspaceId: string, signal?: AbortSignal) =>
    run(
      requestJson(`/v1/workspaces/${encodeURIComponent(workspaceId)}/devices`, DevicesResponse, { signal }).pipe(
        Effect.map((r): ReadonlyArray<Device> => r.devices)
      )
    ),
  createPairingCode: (workspaceId: string) =>
    run(requestJson("/v1/pairing/codes", PairingCode, { method: "POST", body: { workspaceId } })),
  unpairDevice: (deviceId: string) => run(requestVoid(`/v1/devices/${encodeURIComponent(deviceId)}`, { method: "DELETE" })),
  updateSim: (deviceId: string, simId: string, patch: SimPatch) =>
    run(
      requestJson(`/v1/devices/${encodeURIComponent(deviceId)}/sims/${encodeURIComponent(simId)}`, Sim, {
        method: "PATCH",
        body: patch
      })
    ),
  inboundFilters: (deviceId: string, signal?: AbortSignal) =>
    run(requestJson(`/v1/devices/${encodeURIComponent(deviceId)}/inbound-filters`, InboundFilters, { signal })),
  saveInboundFilters: (deviceId: string, input: InboundFiltersInput) =>
    run(
      requestJson(`/v1/devices/${encodeURIComponent(deviceId)}/inbound-filters`, InboundFilters, {
        method: "PUT",
        body: input
      })
    )
}
