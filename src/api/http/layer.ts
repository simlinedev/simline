import { Layer } from "effect"
import { AccountsRepo } from "../auth/AccountsRepo.js"
import { AuthConfig } from "../auth/AuthConfig.js"
import { Db } from "../auth/Db.js"
import { DevicesRepo } from "../auth/DevicesRepo.js"
import { WorkspacesRepo } from "../auth/WorkspacesRepo.js"
import type { Env } from "../env.js"
import { ApiKeysRepo } from "../keys/ApiKeysRepo.js"
import { DeviceGateway } from "../messages/DeviceGateway.js"
import type { MessageEvents } from "../messages/MessageEvents.js"
import { MessagesRepo } from "../messages/MessagesRepo.js"
import { MessagingConfig } from "../messages/policy.js"
import { policyLayer } from "../policy/layer.js"
import { deviceSimsSenderDirectory } from "../devices/senderDirectory.js"
import type { SenderDirectory } from "../messages/sender.js"
import { webhooksLayer } from "../webhooks/layer.js"
import type { WebhookRuntime } from "../webhooks/WebhookRuntime.js"
import type { ApiServices } from "./types.js"

/**
 * Hook implementations: `MessageEvents` (webhooks, with the
 * `WebhookRuntime` its routes use) and `SenderDirectory` (SIM ids / numbers). Shared by
 * the routes and the queue consumer.
 */
export const hooksLayer = (env: Env, background?: (promise: Promise<unknown>) => void): Layer.Layer<MessageEvents | WebhookRuntime | SenderDirectory> =>
  Layer.mergeAll(webhooksLayer(env, background), deviceSimsSenderDirectory(env.DB))

/** Every service the REST API v1 routes need, built from the Worker's bindings. */
export const apiLayer = (env: Env, background?: (promise: Promise<unknown>) => void): Layer.Layer<ApiServices> =>
  Layer.mergeAll(
    Layer.mergeAll(AccountsRepo.layer, WorkspacesRepo.layer, DevicesRepo.layer, ApiKeysRepo.layer, MessagesRepo.layer, policyLayer(env)).pipe(
      Layer.provideMerge(Db.layer(env.DB))
    ),
    AuthConfig.layer(env),
    DeviceGateway.layer(env.DEVICE_SESSION),
    MessagingConfig.layer(env),
    hooksLayer(env, background)
  )
