import type { Effect } from "effect"
import type { AccountsRepo } from "../auth/AccountsRepo.js"
import type { AuthConfig } from "../auth/AuthConfig.js"
import type { Db } from "../auth/Db.js"
import type { DevicesRepo } from "../auth/DevicesRepo.js"
import type { WorkspacesRepo } from "../auth/WorkspacesRepo.js"
import type { ApiKeysRepo } from "../keys/ApiKeysRepo.js"
import type { DeviceGateway } from "../messages/DeviceGateway.js"
import type { MessageEvents } from "../messages/MessageEvents.js"
import type { MessagesRepo } from "../messages/MessagesRepo.js"
import type { MessagingConfig } from "../messages/policy.js"
import type { SenderDirectory } from "../messages/sender.js"
import type { WorkspacePolicy } from "../policy/WorkspacePolicy.js"
import type { WebhookRuntime } from "../webhooks/WebhookRuntime.js"
import type { ApiError } from "./errors.js"

/** Every service the REST API v1 routes (`/v1/keys`, `/v1/messages`, `/v1/conversations`) use. */
export type ApiServices =
  | Db
  | AccountsRepo
  | WorkspacesRepo
  | DevicesRepo
  | AuthConfig
  | ApiKeysRepo
  | MessagesRepo
  | DeviceGateway
  | SenderDirectory
  | MessagingConfig
  | MessageEvents
  | WebhookRuntime
  /** Checks on the send path (`assertCanSend`). */
  | WorkspacePolicy

export type Handler = (request: Request, params: ReadonlyArray<string>) => Effect.Effect<Response, ApiError, ApiServices>
