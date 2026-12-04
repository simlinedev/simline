import { updateStatusOf } from "../../protocol/index.js"
import { Clock, Effect, Option } from "effect"
import { AppVersions } from "../appVersions/policy.js"
import type { AccountsRepo } from "../auth/AccountsRepo.js"
import type { AuthConfig } from "../auth/AuthConfig.js"
import { DevicesRepo } from "../auth/DevicesRepo.js"
import { type HttpError, NotFound, RateLimited } from "../auth/errors.js"
import { decodeJsonBody, json } from "../auth/http.js"
import { authenticateDevice } from "../auth/routes.js"
import { requireCaller } from "../http/caller.js"
import type { ApiKeysRepo } from "../keys/ApiKeysRepo.js"
import { requireUser } from "../auth/session.js"
import { WorkspacesRepo } from "../auth/WorkspacesRepo.js"
import { DeviceLink, lastSeenAt, presenceOf } from "./DeviceLink.js"
import { DiagnosticsRepo, DiagnosticsUpload } from "./DiagnosticsRepo.js"
import type { PhoneNumberTaken } from "./errors.js"
import { FiltersRepo, InboundFiltersInput } from "./FiltersRepo.js"
import { SimPatch, SimsRepo, toSimConfig } from "./SimsRepo.js"

export type DevicesServices =
  | AccountsRepo
  | AuthConfig
  | WorkspacesRepo
  | DevicesRepo
  | SimsRepo
  | FiltersRepo
  | DiagnosticsRepo
  | DeviceLink
  | AppVersions
  | ApiKeysRepo

export type DevicesError = HttpError | PhoneNumberTaken

type Handler = (request: Request, params: ReadonlyArray<string>) => Effect.Effect<Response, DevicesError, DevicesServices>

/** The device if it is paired and the caller is a member of its workspace; 404 otherwise. */
const requireDevice = Effect.fn("devices.requireDevice")(function* (request: Request, deviceId: string) {
  const user = yield* requireUser(request)
  const device = yield* (yield* DevicesRepo).find(deviceId)
  if (Option.isNone(device) || device.value.revokedAt !== null) return yield* new NotFound({ what: "device" })
  const role = yield* (yield* WorkspacesRepo).roleOf(device.value.workspaceId, user.id)
  if (Option.isNone(role)) return yield* new NotFound({ what: "device" })
  return device.value
})

/**
 * A workspace's paired phones with presence (from each DeviceSession) and their SIMs (D1): the
 * body of `GET /v1/workspaces/{id}/devices`.
 */
export const workspaceDevices = Effect.fn("devices.workspaceDevices")(function* (workspaceId: string) {
  const devices = yield* (yield* DevicesRepo).listForWorkspace(workspaceId)
  const sims = yield* (yield* SimsRepo).listForWorkspace(workspaceId)
  const link = yield* DeviceLink
  const now = yield* Clock.currentTimeMillis
  const presence = yield* Effect.forEach(devices, (d) => link.presence(d.id), { concurrency: 10 })
  const { policy } = yield* AppVersions
  return {
    devices: devices.map((device, i) => {
      const own = sims.filter((s) => s.deviceId === device.id)
      const snapshot = presence[i] ?? Option.none()
      const platformPolicy = policy[device.platform]
      const devicePresence = presenceOf(snapshot)
      return {
        ...device,
        connected: Option.isSome(snapshot) && snapshot.value.connected,
        /** connected · asleep (wakes when a text arrives) · unreachable · update_required. */
        presence: devicePresence,
        /**
         * `update_required` (below the minimum: no sends until updated),
         * `update_available` (below the recommended version) or `current`, from
         * `appVersionCode` (the device's last `hello`).
         */
        updateStatus:
          devicePresence === "update_required" ? "update_required" : updateStatusOf(platformPolicy, device.appVersionCode),
        latestVersionCode: platformPolicy.latestVersionCode,
        updateUrl: platformPolicy.updateUrl,
        lastSeenAt: lastSeenAt(
          now,
          snapshot,
          own.map((s) => s.lastSeenAt)
        ),
        battery: Option.isSome(snapshot) ? snapshot.value.battery : null,
        sims: own
      }
    })
  }
})

/** Paired phones with presence and SIMs, for members of the workspace. */
const listDevices: Handler = Effect.fn("devices.list")(function* (request, [workspaceId = ""]) {
  const user = yield* requireUser(request)
  const role = yield* (yield* WorkspacesRepo).roleOf(workspaceId, user.id)
  if (Option.isNone(role)) return yield* new NotFound({ what: "workspace" })
  return json(yield* workspaceDevices(workspaceId))
})

/**
 * `GET /v1/devices` (REST API v1, scope `read`): the same body for the caller's workspace, so
 * integrations holding an API key can show the phones and SIMs `from` can name.
 */
const listCallerDevices: Handler = Effect.fn("devices.listForCaller")(function* (request) {
  const caller = yield* requireCaller(request, "read")
  return json(yield* workspaceDevices(caller.workspaceId))
})

const listSims: Handler = Effect.fn("devices.sims.list")(function* (request, [deviceId = ""]) {
  yield* requireDevice(request, deviceId)
  return json({ sims: yield* (yield* SimsRepo).listForDevice(deviceId) })
})

/** Edit label / number / default / sending, then push the new `config.sims` to the phone. */
const updateSim: Handler = Effect.fn("devices.sims.update")(function* (request, [deviceId = "", simId = ""]) {
  const device = yield* requireDevice(request, deviceId)
  const patch = yield* decodeJsonBody(request, SimPatch)
  const repo = yield* SimsRepo
  const sim = yield* repo.update(device.workspaceId, deviceId, simId, patch).pipe(
    Effect.catchTag("UnknownSim", () => Effect.fail(new NotFound({ what: "SIM" })))
  )
  yield* (yield* DeviceLink).pushSims(deviceId, toSimConfig(yield* repo.listForDevice(deviceId)))
  return json(sim)
})

/**
 * The phone itself (`Bearer sdt_…`) or a member of its workspace (session cookie). Returns who
 * is editing: "device" or the user's id.
 */
const requireDeviceOrMember = Effect.fn("devices.requireDeviceOrMember")(function* (request: Request, deviceId: string) {
  const authorization = request.headers.get("Authorization")
  if (authorization?.startsWith("Bearer ")) {
    if ((yield* authenticateDevice(authorization)) !== deviceId) return yield* new NotFound({ what: "device" })
    return "device"
  }
  yield* requireDevice(request, deviceId)
  return (yield* requireUser(request)).id
})

/** Inbound filters: which incoming texts the phone forwards. */
const getInboundFilters: Handler = Effect.fn("devices.inboundFilters.get")(function* (request, [deviceId = ""]) {
  yield* requireDeviceOrMember(request, deviceId)
  return json(yield* (yield* FiltersRepo).get(deviceId))
})

/** Replace the filters (dashboard or app), then push them to the phone in `config.inboundFilters`. */
const putInboundFilters: Handler = Effect.fn("devices.inboundFilters.put")(function* (request, [deviceId = ""]) {
  const editor = yield* requireDeviceOrMember(request, deviceId)
  const input = yield* decodeJsonBody(request, InboundFiltersInput)
  const filters = yield* (yield* FiltersRepo).put(deviceId, input, editor)
  yield* (yield* DeviceLink).pushInboundFilters(deviceId, filters)
  return json(filters)
})

/** "Send to Simline support" from the app: masked diagnostics, kept 30 days. Device token only. */
const uploadDiagnostics: Handler = Effect.fn("devices.diagnostics.upload")(function* (request, [deviceId = ""]) {
  const authenticated = yield* authenticateDevice(request.headers.get("Authorization"))
  if (authenticated !== deviceId) return yield* new NotFound({ what: "device" })
  const device = yield* (yield* DevicesRepo).find(deviceId)
  if (Option.isNone(device) || device.value.revokedAt !== null) return yield* new NotFound({ what: "device" })
  const body = yield* decodeJsonBody(request, DiagnosticsUpload)
  const stored = yield* (yield* DiagnosticsRepo).add(deviceId, device.value.workspaceId, body.text)
  if (Option.isNone(stored)) return yield* new RateLimited({ retryAfterSeconds: 3600 })
  return json(stored.value, { status: 201 })
})

const ID = "([A-Za-z0-9_-]+)"

const routes: ReadonlyArray<readonly [method: string, pattern: RegExp, handler: Handler]> = [
  ["GET", new RegExp(`^/v1/workspaces/${ID}/devices$`), listDevices],
  ["GET", /^\/v1\/devices$/, listCallerDevices],
  ["GET", new RegExp(`^/v1/devices/${ID}/sims$`), listSims],
  ["PATCH", new RegExp(`^/v1/devices/${ID}/sims/${ID}$`), updateSim],
  ["GET", new RegExp(`^/v1/devices/${ID}/inbound-filters$`), getInboundFilters],
  ["PUT", new RegExp(`^/v1/devices/${ID}/inbound-filters$`), putInboundFilters],
  ["POST", new RegExp(`^/v1/devices/${ID}/diagnostics$`), uploadDiagnostics]
]

export const matchDevicesRoute = (
  method: string,
  pathname: string
): { readonly handler: Handler; readonly params: ReadonlyArray<string> } | "method-not-allowed" | null => {
  let pathMatched = false
  for (const [m, pattern, handler] of routes) {
    const match = pattern.exec(pathname)
    if (!match) continue
    if (m === method) return { handler, params: match.slice(1) }
    pathMatched = true
  }
  return pathMatched ? "method-not-allowed" : null
}
