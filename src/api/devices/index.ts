/**
 * SIM inventory, presence and sender resolution; inbound filters and diagnostics
 * uploads.
 *
 * - `handleDevicesRequest`: `GET /v1/workspaces/{id}/devices` (presence + SIMs; also
 *   `GET /v1/devices` for API keys with `read`),
 *   `GET /v1/devices/{id}/sims`, `PATCH /v1/devices/{id}/sims/{simId}`,
 *   `GET|PUT /v1/devices/{id}/inbound-filters` (dashboard or the phone),
 *   `POST /v1/devices/{id}/diagnostics` (the phone).
 * - `resolveSender`: `from` → `{ deviceId, simSlot }` for `POST /v1/messages`.
 * - `SimsRepo.syncFromHello`: called by the DeviceSession on every `hello`.
 */
import { Effect, Layer } from "effect"
import { AppVersions } from "../appVersions/policy.js"
import { authLayer, corsHeaders } from "../auth/index.js"
import { Db } from "../auth/Db.js"
import { errorResponse, json } from "../auth/http.js"
import type { Env } from "../env.js"
import { ApiKeysRepo } from "../keys/ApiKeysRepo.js"
import { DeviceLink } from "./DeviceLink.js"
import { DiagnosticsRepo } from "./DiagnosticsRepo.js"
import { FiltersRepo } from "./FiltersRepo.js"
import type { DevicesError, DevicesServices } from "./routes.js"
import { matchDevicesRoute } from "./routes.js"
import { SimsRepo } from "./SimsRepo.js"

export { DeviceLink } from "./DeviceLink.js"
export { DeviceNotInWorkspace, PhoneNumberTaken, SimNotPresent, SimSendingDisabled, UnknownSim } from "./errors.js"
export { type ResolvedSender, resolveSender, type SenderError, SenderInput, senderErrorStatus } from "./sender.js"
export { Sim, SimPatch, SimsRepo, toSimConfig } from "./SimsRepo.js"
export { DiagnosticsRepo } from "./DiagnosticsRepo.js"
export { FiltersRepo, InboundFiltersInput } from "./FiltersRepo.js"

const devicesLayer = (env: Env): Layer.Layer<DevicesServices> =>
  Layer.mergeAll(
    authLayer(env),
    Layer.mergeAll(SimsRepo.layer, FiltersRepo.layer, DiagnosticsRepo.layer, ApiKeysRepo.layer).pipe(Layer.provide(Db.layer(env.DB))),
    DeviceLink.layer(env.DEVICE_SESSION),
    AppVersions.layer(env.APP_VERSION_POLICY)
  )

const toResponse = (error: DevicesError): Response =>
  error._tag === "PhoneNumberTaken"
    ? json({ error: "phone_number_taken", message: "Another SIM in this workspace already has this number" }, { status: 409 })
    : errorResponse(error)

/** Deletes diagnostics uploads older than 30 days (hourly cron). Never throws. */
export const pruneDiagnostics = (env: Env): Promise<void> =>
  Effect.runPromise(
    DiagnosticsRepo.use((repo) => repo.prune()).pipe(
      Effect.provide(DiagnosticsRepo.layer.pipe(Layer.provide(Db.layer(env.DB)))),
      Effect.catch((e) => Effect.sync(() => console.warn("diagnostics prune failed", String(e.cause)))),
      Effect.asVoid
    )
  )

/** Handles the device/SIM routes above; null for anything else. */
export const handleDevicesRequest = async (request: Request, env: Env): Promise<Response | null> => {
  const url = new URL(request.url)
  const cors = corsHeaders(request, env)
  if (request.method === "OPTIONS") {
    return matchDevicesRoute("GET", url.pathname) === null ? null : new Response(null, { status: 204, headers: cors })
  }
  const route = matchDevicesRoute(request.method, url.pathname)
  if (route === null) return null
  const response =
    route === "method-not-allowed"
      ? json({ error: "method_not_allowed", message: "Method not allowed" }, { status: 405 })
      : await Effect.runPromise(
          route.handler(request, route.params).pipe(
            Effect.catch((error) => Effect.succeed(toResponse(error))),
            Effect.catchDefect((defect) =>
              Effect.sync(() => {
                console.error("devices route defect", defect)
                return json({ error: "internal", message: "Internal error" }, { status: 500 })
              })
            ),
            Effect.provide(devicesLayer(env))
          )
        )
  for (const [k, v] of Object.entries(cors)) response.headers.set(k, v)
  return response
}
