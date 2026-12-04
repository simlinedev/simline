import { Effect, Option, Schema } from "effect"
import { Db, sql } from "../auth/Db.js"
import type { DbError } from "../auth/errors.js"
import { DeviceNotInWorkspace, SimNotPresent, SimSendingDisabled, UnknownSim } from "./errors.js"
import { normalizePhoneNumber, type Sim, SIM_COLUMNS, SimRow, toSim } from "./SimsRepo.js"

/**
 * What a message's `from` may be (REST `POST /v1/messages`):
 * - `"sim_…"`: a SIM id from `GET /v1/devices/{id}/sims`
 * - `"+12125550142"`: the number typed for a SIM in the dashboard
 * - `"dev_…"`: a phone; its default sender SIM is used
 * - `{ deviceId, simSlot? }`: a phone and, optionally, a slot
 */
export const SenderInput = Schema.Union([
  Schema.String,
  Schema.Struct({ deviceId: Schema.String, simSlot: Schema.optionalKey(Schema.Number) })
])
export type SenderInput = typeof SenderInput.Type

/** Where to send from. `simSlot` undefined = the phone's own default SMS SIM (`send` without `simSlot`). */
export interface ResolvedSender {
  readonly deviceId: string
  readonly simSlot?: number
  /** The SIM row it resolved to, when the phone has reported its SIMs. */
  readonly simId?: string
}

export type SenderError = UnknownSim | SimSendingDisabled | SimNotPresent | DeviceNotInWorkspace | DbError

const LIVE_IN_WORKSPACE = `JOIN devices d ON d.id = s.device_id WHERE d.workspace_id = ? AND d.revoked_at IS NULL`

const usable = (sim: Sim): Effect.Effect<ResolvedSender, SimNotPresent | SimSendingDisabled> =>
  !sim.present
    ? Effect.fail(new SimNotPresent({ simId: sim.id, deviceId: sim.deviceId }))
    : !sim.sendingEnabled
      ? Effect.fail(new SimSendingDisabled({ simId: sim.id, deviceId: sim.deviceId }))
      : Effect.succeed({ deviceId: sim.deviceId, simSlot: sim.slot, simId: sim.id })

const make = (db: Db["Service"]) => {
  const simsWhere = (where: string, ...params: Array<string | number>) =>
    db.all(SimRow, sql(`SELECT ${SIM_COLUMNS} FROM device_sims s ${LIVE_IN_WORKSPACE} AND ${where}`, ...params)).pipe(
      Effect.map((rows) => rows.map(toSim))
    )

  const deviceSims = Effect.fn("resolveSender.device")(function* (workspaceId: string, deviceId: string) {
    const device = yield* db.first(
      Schema.Struct({ id: Schema.String }),
      sql("SELECT id FROM devices WHERE id = ? AND workspace_id = ? AND revoked_at IS NULL", deviceId, workspaceId)
    )
    if (Option.isNone(device)) return yield* new DeviceNotInWorkspace({ deviceId })
    return yield* simsWhere("s.device_id = ?", workspaceId, deviceId)
  })

  /** A phone without a slot: its default sender, else the phone's own default, else any usable SIM. */
  const fromDevice = Effect.fn("resolveSender.fromDevice")(function* (workspaceId: string, deviceId: string) {
    const sims = yield* deviceSims(workspaceId, deviceId)
    // Never said hello with this app version: let the phone pick its default SIM.
    if (sims.length === 0) return { deviceId } satisfies ResolvedSender
    const ok = (s: Sim) => s.present && s.sendingEnabled
    const pick = sims.find((s) => s.isDefaultSender && ok(s)) ?? sims.find((s) => s.isSystemDefault && ok(s)) ?? sims.find(ok)
    if (pick) return { deviceId, simSlot: pick.slot, simId: pick.id } satisfies ResolvedSender
    const present = sims.find((s) => s.present)
    if (present) return yield* new SimSendingDisabled({ simId: present.id, deviceId })
    const first = sims[0]!
    return yield* new SimNotPresent({ simId: first.id, deviceId })
  })

  const fromSlot = Effect.fn("resolveSender.fromSlot")(function* (workspaceId: string, deviceId: string, slot: number) {
    const sims = yield* deviceSims(workspaceId, deviceId)
    if (sims.length === 0) return { deviceId, simSlot: slot } satisfies ResolvedSender
    const sim = sims.find((s) => s.present && s.slot === slot)
    if (!sim) return yield* new UnknownSim({ from: `${deviceId}#${slot}` })
    return yield* usable(sim)
  })

  const firstUsable = Effect.fn("resolveSender.first")(function* (
    query: Effect.Effect<ReadonlyArray<Sim>, DbError>,
    from: string
  ) {
    const sim = (yield* query)[0]
    if (!sim) return yield* new UnknownSim({ from })
    return yield* usable(sim)
  })

  return (workspaceId: string, from: SenderInput): Effect.Effect<ResolvedSender, SenderError> => {
    if (typeof from !== "string") {
      return from.simSlot === undefined ? fromDevice(workspaceId, from.deviceId) : fromSlot(workspaceId, from.deviceId, from.simSlot)
    }
    const value = from.trim()
    if (value.startsWith("sim_")) {
      return firstUsable(simsWhere("s.id = ?", workspaceId, value), value)
    }
    if (value.startsWith("dev_")) return fromDevice(workspaceId, value)
    const number = normalizePhoneNumber(value)
    if (number.startsWith("+")) {
      // Prefer a SIM that is in a phone now; a number moved to another phone keeps working.
      return firstUsable(simsWhere("s.phone_number = ? ORDER BY s.present DESC, s.last_seen_at DESC", workspaceId, number), value)
    }
    return Effect.fail(new UnknownSim({ from: value }))
  }
}

const isD1 = (db: D1Database | Db["Service"]): db is D1Database => "prepare" in db

/**
 * Resolves a message's `from` to the phone and SIM slot to send it from (called by
 * `POST /v1/messages`). Only devices of `workspaceId` that are still paired count.
 *
 * Failures: `UnknownSim` (no such SIM id / number / slot), `SimSendingDisabled` (turned off
 * in the dashboard), `SimNotPresent` (the SIM is out of the phone), `DeviceNotInWorkspace`,
 * `DbError`. A phone that has not reported its SIMs yet resolves to `{ deviceId }` (its own
 * default SIM) or the requested slot.
 */
export const resolveSender = (
  db: D1Database | Db["Service"],
  workspaceId: string,
  from: SenderInput
): Effect.Effect<ResolvedSender, SenderError> =>
  isD1(db)
    ? Effect.gen(function* () {
        return yield* make(yield* Db)(workspaceId, from)
      }).pipe(Effect.provide(Db.layer(db)))
    : make(db)(workspaceId, from)

/** Suggested HTTP mapping for `SenderError` (status, `error` code, message). */
export const senderErrorStatus = (
  error: Exclude<SenderError, DbError>
): { readonly status: number; readonly error: string; readonly message: string } => {
  switch (error._tag) {
    case "UnknownSim":
      return { status: 422, error: "unknown_sender", message: `No SIM matches "${error.from}"` }
    case "SimSendingDisabled":
      return { status: 422, error: "sim_disabled", message: "Sending is turned off for this SIM" }
    case "SimNotPresent":
      return { status: 422, error: "sim_not_present", message: "This SIM is not in the phone right now" }
    case "DeviceNotInWorkspace":
      return { status: 404, error: "not_found", message: "device not found" }
  }
}

