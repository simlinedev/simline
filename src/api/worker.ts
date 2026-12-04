/**
 * The Worker: every route, the queue consumers and the cron jobs. `createWorker` takes the
 * handlers a deployment adds (`options`), so the same core serves each entry point.
 */
import { SendFrame } from "../protocol/index.js"
import { Effect, type Layer, Schema } from "effect"
import { handleAgentsRequest } from "./agents/http.js"
import { handleAppVersionRequest } from "./appVersions/http.js"
import { authorizeDevice, DEV_DEVICE_ID, handleAuthRequest } from "./auth/index.js"
import { handleSetupRequest } from "./auth/setup.js"
import { handleDevicesRequest, pruneDiagnostics } from "./devices/index.js"
import type { Env } from "./env.js"
import { handleApiRequest } from "./http/router.js"
import { handleMcpRequest } from "./mcp/server.js"
import { handleDeviceEvents, type InboundHook, mergeInboundHooks } from "./messages/consumer.js"
import { notificationsHook, runNotificationsCron } from "./notifications/background.js"
import { handleNotificationsRequest } from "./notifications/http.js"
import { handleTelegramRequest } from "./telegram/http.js"
import { runApprovalSync, runTelegramSweep, telegramHook } from "./telegram/sweep.js"
import { handleWebhookJobs, runWebhookSweep, WEBHOOKS_QUEUE } from "./webhooks/consumer.js"

export type { Env as WorkerEnv } from "./env.js"

const decodeSend = Schema.decodeUnknownEffect(SendFrame)

/** The hourly cron trigger (wrangler.jsonc `triggers.crons`); any other trigger is the every-minute one. */
export const HOURLY_CRON = "17 * * * *"

/** A route handler: its response, or null when the request isn't one of its routes. */
export type RequestHandler<E extends Env> = (request: Request, env: E, ctx: ExecutionContext) => Response | null | Promise<Response | null>

export interface WorkerOptions<E extends Env> {
  /** Tried before sign-in and pairing. */
  readonly first?: ReadonlyArray<RequestHandler<E>>
  /** Tried after the built-in routes. */
  readonly more?: ReadonlyArray<RequestHandler<E>>
  /** Answers requests no route matched (default 404). */
  readonly otherwise?: (request: Request, env: E, ctx: ExecutionContext) => Response | Promise<Response>
  /** Hooks for device events, run before the built-in ones (Telegram, notification emails). */
  readonly eventHooks?: (env: E, waitUntil: (promise: Promise<unknown>) => void) => ReadonlyArray<Layer.Layer<InboundHook>>
  /** More work for the hourly cron. */
  readonly hourly?: (env: E) => ReadonlyArray<Promise<unknown>>
}

export const createWorker = <E extends Env>(options: WorkerOptions<E> = {}) =>
  ({
    async fetch(request: Request, env: E, ctx: ExecutionContext): Promise<Response> {
      const url = new URL(request.url)
      const isDev = env.ENVIRONMENT === "development"

      // { ok: true, app: <version policy> } and GET /v1/app/version.
      const versionResponse = handleAppVersionRequest(request, env)
      if (versionResponse) return versionResponse

      // Device list with presence + SIMs, SIM inventory and settings.
      const devicesResponse = await handleDevicesRequest(request, env)
      if (devicesResponse) return devicesResponse

      for (const handler of options.first ?? []) {
        const response = await handler(request, env, ctx)
        if (response) return response
      }

      // First-run owner account (SETUP_TOKEN, only while there is no account).
      const setupResponse = await handleSetupRequest(request, env)
      if (setupResponse) return setupResponse

      // Sign-in, workspaces, POST /v1/pairing/{codes,claim}, unpair, FCM token rotation.
      const authResponse = await handleAuthRequest(request, env)
      if (authResponse) return authResponse

      // REST API v1: /v1/keys, /v1/messages, /v1/conversations, /v1/webhooks, /v1/openapi.json.
      const apiResponse = await handleApiRequest(request, env, ctx)
      if (apiResponse) return apiResponse

      // Agents: MCP at /mcp (Bearer sl_agent_…), /v1/agents + /v1/approvals (dashboard).
      const mcpResponse = (await handleMcpRequest(request, env)) ?? (await handleAgentsRequest(request, env))
      if (mcpResponse) {
        // Telegram: post new approvals / update decided ones right away (the cron is the safety net).
        if (request.method === "POST") ctx.waitUntil(runApprovalSync(env))
        return mcpResponse
      }

      // Telegram: /v1/telegram/* (dashboard) and the bot webhook /telegram/webhook/{id}.
      const telegramResponse = await handleTelegramRequest(request, env, ctx)
      if (telegramResponse) return telegramResponse

      // Onboarding + emails: /v1/onboarding*, /v1/notifications/* (preferences, unsubscribe links).
      const notificationsResponse = await handleNotificationsRequest(request, env)
      if (notificationsResponse) return notificationsResponse

      for (const handler of options.more ?? []) {
        const response = await handler(request, env, ctx)
        if (response) return response
      }

      if (url.pathname === "/v1/device/connect") {
        const auth = await authorizeDevice(request, env)
        if (auth instanceof Response) return auth
        const stub = env.DEVICE_SESSION.get(env.DEVICE_SESSION.idFromName(auth.deviceId))
        return stub.fetch(new Request("https://device/connect", request))
      }

      // Dev helper: POST a SendFrame to the local device to test the phone end-to-end.
      if (isDev && url.pathname === "/v1/dev/send" && request.method === "POST") {
        return Effect.runPromise(
          decodeSend(await request.json()).pipe(
            Effect.flatMap((frame) =>
              Effect.promise(() =>
                env.DEVICE_SESSION.get(env.DEVICE_SESSION.idFromName(DEV_DEVICE_ID)).fetch("https://device/dispatch", {
                  method: "POST",
                  body: JSON.stringify(frame)
                })
              )
            ),
            Effect.catch(() => Effect.succeed(new Response("Invalid send frame", { status: 400 })))
          )
        )
      }

      // Dev helper: GET /v1/dev/device/state, PUT /v1/dev/device/fcm-token on the local device's DO.
      if (isDev && url.pathname.startsWith("/v1/dev/device/")) {
        const stub = env.DEVICE_SESSION.get(env.DEVICE_SESSION.idFromName(DEV_DEVICE_ID))
        return stub.fetch(new Request(`https://device/${url.pathname.slice("/v1/dev/device/".length)}`, request))
      }

      return options.otherwise ? options.otherwise(request, env, ctx) : new Response("Not found", { status: 404 })
    },

    // simline-device-events: status + inbound events from every DeviceSession; new texts and
    // status changes also go to Telegram and notification emails via ctx.waitUntil.
    // simline-webhooks: webhook delivery attempts.
    queue(batch: MessageBatch<unknown>, env: E, ctx: ExecutionContext): Promise<void> {
      if (batch.queue === WEBHOOKS_QUEUE) return handleWebhookJobs(batch, env)
      const waitUntil = (p: Promise<unknown>) => ctx.waitUntil(p)
      return handleDeviceEvents(
        batch,
        env,
        mergeInboundHooks(...(options.eventHooks?.(env, waitUntil) ?? []), telegramHook(env, waitUntil), notificationsHook(env, waitUntil))
      )
    },

    // Every minute: webhook outbox / delivery safety net and auto-disable; Telegram
    // approvals safety net, alerts and housekeeping. Hourly: weekly summaries and log
    // pruning, diagnostics uploads older than 30 days.
    scheduled(controller: ScheduledController, env: E, ctx: ExecutionContext): void {
      ctx.waitUntil(
        controller.cron === HOURLY_CRON
          ? Promise.all([...(options.hourly?.(env) ?? []), runNotificationsCron(env), pruneDiagnostics(env)])
          : Promise.all([runWebhookSweep(env), runTelegramSweep(env)])
      )
    }
  }) satisfies ExportedHandler<E>
