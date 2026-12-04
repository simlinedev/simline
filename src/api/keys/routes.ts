import { Effect, Option, Schema } from "effect"
import { NotFound } from "../auth/errors.js"
import { decodeJsonBody, json, noContent } from "../auth/http.js"
import { requireUser } from "../auth/session.js"
import { WorkspacesRepo } from "../auth/WorkspacesRepo.js"
import { sessionWorkspace } from "../http/caller.js"
import type { Handler } from "../http/types.js"
import { ALL_SCOPES, ApiKeysRepo, Scope } from "./ApiKeysRepo.js"

/**
 * `/v1/keys`: API key management for signed-in users (session cookie only; a key can't mint
 * keys). Any member of a workspace can create, list and revoke its keys.
 */

const CreateKeyBody = Schema.Struct({
  name: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(100))),
  scopes: Schema.optionalKey(Schema.Array(Scope).pipe(Schema.check(Schema.isMinLength(1)))),
  workspaceId: Schema.optionalKey(Schema.String)
})

export const createKey: Handler = Effect.fn("keys.create")(function* (request) {
  const user = yield* requireUser(request)
  const body = yield* decodeJsonBody(request, CreateKeyBody)
  const workspaceId =
    body.workspaceId === undefined
      ? yield* sessionWorkspace(request, user.id)
      : Option.isSome(yield* (yield* WorkspacesRepo).roleOf(body.workspaceId, user.id))
        ? body.workspaceId
        : yield* new NotFound({ what: "workspace" })
  const key = yield* (yield* ApiKeysRepo).create({
    workspaceId,
    name: body.name,
    scopes: body.scopes ?? ALL_SCOPES,
    createdBy: user.id
  })
  // The raw key is in this response only; it can't be shown again.
  return json(key, { status: 201, headers: { "Cache-Control": "no-store" } })
})

export const listKeys: Handler = Effect.fn("keys.list")(function* (request) {
  const user = yield* requireUser(request)
  const workspaceId = yield* sessionWorkspace(request, user.id)
  return json({ keys: yield* (yield* ApiKeysRepo).listForWorkspace(workspaceId) })
})

export const revokeKey: Handler = Effect.fn("keys.revoke")(function* (request, [keyId = ""]) {
  const user = yield* requireUser(request)
  const keys = yield* ApiKeysRepo
  const key = yield* keys.find(keyId)
  if (Option.isNone(key)) return yield* new NotFound({ what: "API key" })
  const role = yield* (yield* WorkspacesRepo).roleOf(key.value.workspaceId, user.id)
  if (Option.isNone(role)) return yield* new NotFound({ what: "API key" })
  yield* keys.revoke(keyId)
  return noContent()
})
