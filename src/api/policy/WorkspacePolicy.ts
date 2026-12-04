/**
 * Workspace policy: the checks that can turn down a send or an account change, and what runs
 * after one. The core calls these at fixed points (`assertCanSend`, `sendMessage`, the auth and
 * workspace routes); `WorkspacePolicy.open` allows everything and records nothing.
 */
import { Context, Data, Effect, Layer } from "effect"
import type { BadRequest, DbError, RateLimited } from "../auth/errors.js"

/**
 * A request turned down by the workspace policy. Carries its own HTTP answer (`status`, JSON
 * `body` with `error` and `message`, optional headers) and the sentence for agents.
 */
export class Refused extends Data.TaggedError("Refused")<{
  readonly status: number
  readonly body: { readonly error: string; readonly message: string } & Readonly<Record<string, unknown>>
  readonly headers?: Readonly<Record<string, string>>
  /** For agents (MCP tool errors): what happened and what to do next. */
  readonly agentMessage: string
}> {}

/** The JSON error response for a `Refused`. */
export const refusedResponse = (e: Refused): Response => Response.json(e.body, { status: e.status, headers: e.headers ?? {} })

/** A text about to be stored. */
export interface SendAttempt {
  readonly workspaceId: string
  readonly to: string
  readonly body: string
}

/** A text that was stored. */
export interface StoredSend extends SendAttempt {
  readonly messageId: string
}

export class WorkspacePolicy extends Context.Service<
  WorkspacePolicy,
  {
    /** Before a text is stored (after the STOP check). */
    beforeSend(attempt: SendAttempt): Effect.Effect<void, Refused | DbError>
    /** After a text is stored. Never fails. */
    afterSend(sent: StoredSend): Effect.Effect<void>
    /** Before a sign-in creates a new account (existing accounts always pass). */
    beforeSignUp(email: string): Effect.Effect<void, BadRequest | DbError>
    /** After every sign-in. */
    afterSignIn(userId: string, ip: string | null): Effect.Effect<void, DbError>
    /** `POST /v1/workspaces`, before and after the workspace is created. */
    beforeCreateWorkspace(ip: string | null): Effect.Effect<void, RateLimited | DbError>
    afterCreateWorkspace(workspaceId: string, ip: string | null): Effect.Effect<void, DbError>
    /** Before someone who isn't a member yet joins a workspace. */
    beforeAddMember(workspaceId: string, userId: string): Effect.Effect<void, Refused | DbError>
    /** Before a pairing code is handed out, and when a phone claims one. */
    beforeCreatePairingCode(workspaceId: string): Effect.Effect<void, Refused | DbError>
    beforeClaimPairingCode(code: string): Effect.Effect<void, Refused | DbError>
    /** Before workspaces are deleted with an account. */
    beforeDeleteWorkspaces(workspaceIds: ReadonlyArray<string>): Effect.Effect<void, Refused | DbError>
    /** Extra rows for a workspace in the weekly summary email. */
    summaryFacts(workspaceId: string): Effect.Effect<ReadonlyArray<readonly [string, string]>, DbError>
  }
>()("simline/api/policy/WorkspacePolicy") {
  /** Allows everything and records nothing. */
  static readonly open = Layer.succeed(
    WorkspacePolicy,
    WorkspacePolicy.of({
      beforeSend: () => Effect.void,
      afterSend: () => Effect.void,
      beforeSignUp: () => Effect.void,
      afterSignIn: () => Effect.void,
      beforeCreateWorkspace: () => Effect.void,
      afterCreateWorkspace: () => Effect.void,
      beforeAddMember: () => Effect.void,
      beforeCreatePairingCode: () => Effect.void,
      beforeClaimPairingCode: () => Effect.void,
      beforeDeleteWorkspaces: () => Effect.void,
      summaryFacts: () => Effect.succeed([])
    })
  )
}
