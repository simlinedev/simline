import {
  defaultCapabilities,
  type DeviceCapabilities,
  DevicePlatform,
  MAX_SIM_LABEL_LENGTH,
  PhoneNumber,
  type SimConfig,
  versionNameOf
} from "../../protocol/index.js"
import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { newId } from "../auth/crypto.js"
import { Db, sql, type Statement } from "../auth/Db.js"
import { MAC_SIM_CARRIER } from "../auth/DevicesRepo.js"
import type { DbError } from "../auth/errors.js"
import { PhoneNumberTaken, UnknownSim } from "./errors.js"
import { type HelloSim, planSync } from "./reconcile.js"

/** Stores the version code from a `hello`; the version name follows when the code changed. */
const appVersionStatement = (deviceId: string, appVersionCode: number): Statement =>
  sql(
    "UPDATE devices SET app_version = CASE WHEN app_version_code = ?1 THEN app_version ELSE ?2 END, app_version_code = ?1 WHERE id = ?3",
    appVersionCode,
    versionNameOf(appVersionCode),
    deviceId
  )

/** A SIM as the API returns it (dashboard, REST). */
export const Sim = Schema.Struct({
  id: Schema.String,
  deviceId: Schema.String,
  slot: Schema.Number,
  carrier: Schema.String,
  label: Schema.NullOr(Schema.String),
  phoneNumber: Schema.NullOr(Schema.String),
  isDefaultSender: Schema.Boolean,
  sendingEnabled: Schema.Boolean,
  /** In the phone at its last `hello`. */
  present: Schema.Boolean,
  /** The phone's own default SMS SIM at its last `hello`. */
  isSystemDefault: Schema.Boolean,
  /** Epoch millis. */
  firstSeenAt: Schema.Number,
  lastSeenAt: Schema.Number
})
export type Sim = typeof Sim.Type

export const SimRow = Schema.Struct({
  id: Schema.String,
  device_id: Schema.String,
  slot: Schema.Number,
  subscription_id: Schema.NullOr(Schema.Number),
  carrier: Schema.String,
  label: Schema.NullOr(Schema.String),
  phone_number: Schema.NullOr(Schema.String),
  is_default_sender: Schema.Number,
  sending_enabled: Schema.Number,
  present: Schema.Number,
  is_system_default: Schema.Number,
  first_seen_at: Schema.Number,
  last_seen_at: Schema.Number
})
export type SimRow = typeof SimRow.Type

export const SIM_COLUMNS = `s.id, s.device_id, s.slot, s.subscription_id, s.carrier, s.label, s.phone_number, s.is_default_sender,
  s.sending_enabled, s.present, s.is_system_default, s.first_seen_at, s.last_seen_at`

export const toSim = (row: SimRow): Sim => ({
  id: row.id,
  deviceId: row.device_id,
  slot: row.slot,
  carrier: row.carrier,
  label: row.label,
  phoneNumber: row.phone_number,
  isDefaultSender: row.is_default_sender === 1,
  sendingEnabled: row.sending_enabled === 1,
  present: row.present === 1,
  isSystemDefault: row.is_system_default === 1,
  firstSeenAt: row.first_seen_at,
  lastSeenAt: row.last_seen_at
})

/** `config.sims` for the phone: the SIMs in it now, by slot. */
export const toSimConfig = (sims: ReadonlyArray<Sim>): Array<SimConfig> =>
  sims
    .filter((s) => s.present)
    .sort((a, b) => a.slot - b.slot)
    .map((s) => ({
      slot: s.slot,
      ...(s.label === null ? {} : { label: s.label }),
      ...(s.phoneNumber === null ? {} : { phoneNumber: s.phoneNumber }),
      sendingEnabled: s.sendingEnabled,
      isDefaultSender: s.isDefaultSender
    }))

// ── PATCH body ───────────────────────────────────────────────────────────────

/** "+1 (212) 555-0142" → "+12125550142". Spaces, dashes, dots and brackets are dropped. */
export const normalizePhoneNumber = (input: string): string => input.replace(/[\s().-]/g, "")

const isPhoneNumber = Schema.is(PhoneNumber)

const Label = Schema.String.pipe(Schema.check(Schema.isMaxLength(MAX_SIM_LABEL_LENGTH)))
const LooseNumber = Schema.String.pipe(
  Schema.check(
    Schema.makeFilter((s: string) => {
      const n = normalizePhoneNumber(s)
      return n === "" || isPhoneNumber(n) ? undefined : "phoneNumber must be in international format, e.g. +12125550142"
    })
  )
)

/** `PATCH /v1/devices/{id}/sims/{simId}`. `null` or "" clears label / number. */
export const SimPatch = Schema.Struct({
  label: Schema.optionalKey(Schema.NullOr(Label)),
  phoneNumber: Schema.optionalKey(Schema.NullOr(LooseNumber)),
  isDefaultSender: Schema.optionalKey(Schema.Boolean),
  sendingEnabled: Schema.optionalKey(Schema.Boolean)
})
export type SimPatch = typeof SimPatch.Type

const emptyToNull = (s: string | null | undefined) => {
  if (s === undefined) return undefined
  const trimmed = s?.trim() ?? ""
  return trimmed === "" ? null : trimmed
}

// ── Repo ─────────────────────────────────────────────────────────────────────

/** The `device_sims` table (migration 0003). */
export class SimsRepo extends Context.Service<
  SimsRepo,
  {
    /**
     * Upserts the SIMs from a `hello` (see `planSync`) and returns the phone's `config.sims`.
     * Also stores the device's `capabilities` (the platform's defaults when omitted). A Mac
     * that reports no SIMs keeps its one SIM (slot 0, "iPhone via Mac"), so the iPhone's
     * number typed for it stays usable. A device without a D1 row (the development device)
     * stores nothing and gets `[]`. `appVersionCode` updates the device's app
     * version (`appVersion` becomes its name, e.g. 203 → "0.2.3", when the code changed).
     */
    syncFromHello(
      deviceId: string,
      sims: ReadonlyArray<HelloSim>,
      device?: { readonly capabilities?: DeviceCapabilities | undefined; readonly appVersionCode?: number | undefined }
    ): Effect.Effect<Array<SimConfig>, DbError>
    /** The app version of a `hello` the server refused as too old. */
    recordAppVersion(deviceId: string, appVersionCode: number): Effect.Effect<void, DbError>
    listForDevice(deviceId: string): Effect.Effect<ReadonlyArray<Sim>, DbError>
    /** Every SIM of every live device in the workspace. */
    listForWorkspace(workspaceId: string): Effect.Effect<ReadonlyArray<Sim>, DbError>
    find(deviceId: string, simId: string): Effect.Effect<Option.Option<Sim>, DbError>
    /** Applies a dashboard edit. One default per phone; numbers are unique per workspace. */
    update(
      workspaceId: string,
      deviceId: string,
      simId: string,
      patch: SimPatch
    ): Effect.Effect<Sim, DbError | UnknownSim | PhoneNumberTaken>
  }
>()("simline/api/devices/SimsRepo") {
  static readonly layer = Layer.effect(
    SimsRepo,
    Effect.gen(function* () {
      const db = yield* Db

      const listForDevice = (deviceId: string) =>
        db
          .all(SimRow, sql(`SELECT ${SIM_COLUMNS} FROM device_sims s WHERE s.device_id = ? ORDER BY s.present DESC, s.slot, s.first_seen_at`, deviceId))
          .pipe(Effect.map((rows) => rows.map(toSim)))

      const listForWorkspace = (workspaceId: string) =>
        db
          .all(
            SimRow,
            sql(
              `SELECT ${SIM_COLUMNS} FROM device_sims s JOIN devices d ON d.id = s.device_id
               WHERE d.workspace_id = ? AND d.revoked_at IS NULL ORDER BY s.device_id, s.present DESC, s.slot, s.first_seen_at`,
              workspaceId
            )
          )
          .pipe(Effect.map((rows) => rows.map(toSim)))

      const find = (deviceId: string, simId: string) =>
        db
          .first(SimRow, sql(`SELECT ${SIM_COLUMNS} FROM device_sims s WHERE s.id = ? AND s.device_id = ?`, simId, deviceId))
          .pipe(Effect.map(Option.map(toSim)))

      const syncFromHello = Effect.fn("SimsRepo.syncFromHello")(function* (
        deviceId: string,
        reported: ReadonlyArray<HelloSim>,
        device?: { readonly capabilities?: DeviceCapabilities | undefined; readonly appVersionCode?: number | undefined }
      ) {
        const now = yield* Clock.currentTimeMillis
        const platform = Option.match(
          yield* db.first(Schema.Struct({ platform: DevicePlatform }), sql("SELECT platform FROM devices WHERE id = ?", deviceId)),
          { onNone: () => "android" as const, onSome: (r) => r.platform }
        )
        const capabilities = device?.capabilities ?? defaultCapabilities(platform)
        const sims: ReadonlyArray<HelloSim> =
          platform === "macos" && reported.length === 0 ? [{ slot: 0, carrier: MAC_SIM_CARRIER, isDefault: true }] : reported
        const known = yield* db.all(SimRow, sql(`SELECT ${SIM_COLUMNS} FROM device_sims s WHERE s.device_id = ?`, deviceId))
        const plan = planSync(
          known.map((r) => ({
            id: r.id,
            slot: r.slot,
            subscriptionId: r.subscription_id,
            carrier: r.carrier,
            present: r.present === 1,
            isDefaultSender: r.is_default_sender === 1
          })),
          sims,
          () => newId("sim")
        )
        const statements: Array<Statement> = [
          sql(
            "UPDATE devices SET delivery_reports = ?, channels = ? WHERE id = ?",
            capabilities.deliveryReports ? 1 : 0,
            capabilities.channels.join(" "),
            deviceId
          )
        ]
        if (device?.appVersionCode !== undefined) statements.push(appVersionStatement(deviceId, device.appVersionCode))
        for (const id of plan.absent) statements.push(sql("UPDATE device_sims SET present = 0, is_system_default = 0 WHERE id = ?", id))
        for (const { id, sim } of plan.seen) {
          statements.push(
            sql(
              `UPDATE device_sims SET slot = ?, carrier = ?, subscription_id = COALESCE(?, subscription_id), present = 1,
                 is_system_default = ?, last_seen_at = ? WHERE id = ?`,
              sim.slot,
              sim.carrier,
              sim.subscriptionId ?? null,
              sim.isDefault ? 1 : 0,
              now,
              id
            )
          )
        }
        for (const { id, sim } of plan.created) {
          // INSERT … SELECT so a device without a row (the dev device) inserts nothing.
          statements.push(
            sql(
              `INSERT INTO device_sims (id, device_id, slot, subscription_id, carrier, is_system_default, first_seen_at, last_seen_at)
               SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM devices WHERE id = ?)`,
              id,
              deviceId,
              sim.slot,
              sim.subscriptionId ?? null,
              sim.carrier,
              sim.isDefault ? 1 : 0,
              now,
              now,
              deviceId
            )
          )
        }
        if (plan.defaultSender !== null) {
          statements.push(
            sql(
              `UPDATE device_sims SET is_default_sender = 1 WHERE id = ?
               AND NOT EXISTS (SELECT 1 FROM device_sims WHERE device_id = ? AND is_default_sender = 1)`,
              plan.defaultSender,
              deviceId
            )
          )
        }
        yield* db.batch(statements)
        return toSimConfig(yield* listForDevice(deviceId))
      })

      const update = Effect.fn("SimsRepo.update")(function* (workspaceId: string, deviceId: string, simId: string, patch: SimPatch) {
        const current = yield* find(deviceId, simId)
        if (Option.isNone(current)) return yield* new UnknownSim({ from: simId })

        const label = emptyToNull(patch.label)
        const phone = patch.phoneNumber === undefined ? undefined : emptyToNull(patch.phoneNumber === null ? null : normalizePhoneNumber(patch.phoneNumber))
        if (phone) {
          const clash = yield* db.first(
            Schema.Struct({ id: Schema.String }),
            sql(
              `SELECT s.id FROM device_sims s JOIN devices d ON d.id = s.device_id
               WHERE d.workspace_id = ? AND d.revoked_at IS NULL AND s.phone_number = ? AND s.id != ?`,
              workspaceId,
              phone,
              simId
            )
          )
          if (Option.isSome(clash)) return yield* new PhoneNumberTaken({ phoneNumber: phone })
        }

        const sets: Array<string> = []
        const params: Array<string | number | null> = []
        if (label !== undefined) {
          sets.push("label = ?")
          params.push(label)
        }
        if (phone !== undefined) {
          sets.push("phone_number = ?")
          params.push(phone)
        }
        if (patch.sendingEnabled !== undefined) {
          sets.push("sending_enabled = ?")
          params.push(patch.sendingEnabled ? 1 : 0)
        }
        if (patch.isDefaultSender !== undefined) {
          sets.push("is_default_sender = ?")
          params.push(patch.isDefaultSender ? 1 : 0)
        }
        const statements: Array<Statement> = []
        // Clear the old default first: the partial unique index allows one per phone.
        if (patch.isDefaultSender === true) {
          statements.push(sql("UPDATE device_sims SET is_default_sender = 0 WHERE device_id = ? AND id != ?", deviceId, simId))
        }
        if (sets.length > 0) {
          statements.push(sql(`UPDATE device_sims SET ${sets.join(", ")} WHERE id = ? AND device_id = ?`, ...params, simId, deviceId))
        }
        yield* db.batch(statements)
        const updated = yield* find(deviceId, simId)
        if (Option.isNone(updated)) return yield* new UnknownSim({ from: simId })
        return updated.value
      })

      const recordAppVersion = (deviceId: string, appVersionCode: number) =>
        db.run(appVersionStatement(deviceId, appVersionCode)).pipe(Effect.asVoid)

      return SimsRepo.of({ syncFromHello, recordAppVersion, listForDevice, listForWorkspace, find, update })
    })
  )
}
