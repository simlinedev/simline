import {
  defaultCapabilities,
  DeviceCapabilities,
  DevicePlatform,
  type MessageChannel,
  type PairingDevice
} from "../../protocol/index.js"
import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { generatePairingCode, newId, randomToken, sha256Hex } from "./crypto.js"
import { Db, sql } from "./Db.js"
import { type DbError, PairingCodeInvalid } from "./errors.js"

export const PAIRING_CODE_TTL_MS = 5 * 60 * 1000
export const DEVICE_TOKEN_PREFIX = "sdt_"

export const Device = Schema.Struct({
  id: Schema.String,
  workspaceId: Schema.String,
  name: Schema.String,
  model: Schema.String,
  manufacturer: Schema.String,
  /** `android`: the Simline app on the phone. `macos`: an iPhone through Simline for Mac. */
  platform: DevicePlatform,
  /** Null for a Mac. */
  androidVersion: Schema.NullOr(Schema.String),
  /** The OS version the device reported at pairing (macOS); Android reports `androidVersion`. */
  osVersion: Schema.NullOr(Schema.String),
  /** From the device's last `hello`; the platform's defaults before it. */
  capabilities: DeviceCapabilities,
  appVersion: Schema.String,
  appVersionCode: Schema.Number,
  createdAt: Schema.Number,
  revokedAt: Schema.NullOr(Schema.Number)
})
export type Device = typeof Device.Type

/** The `device` of a pairing claim (docs/protocol.md "Pairing"). */
export type DeviceInfo = PairingDevice

const DeviceRow = Schema.Struct({
  id: Schema.String,
  workspaceId: Schema.String,
  name: Schema.String,
  model: Schema.String,
  manufacturer: Schema.String,
  platform: DevicePlatform,
  androidVersion: Schema.String,
  osVersion: Schema.NullOr(Schema.String),
  deliveryReports: Schema.Number,
  channels: Schema.String,
  appVersion: Schema.String,
  appVersionCode: Schema.Number,
  createdAt: Schema.Number,
  revokedAt: Schema.NullOr(Schema.Number)
})
type DeviceRow = typeof DeviceRow.Type

/** `devices.channels` ("sms imessage") → channels; unknown words are dropped, never empty. */
export const parseChannels = (value: string): Array<MessageChannel> => {
  const channels = value.split(/\s+/).filter((c): c is MessageChannel => c === "sms" || c === "imessage")
  return channels.length === 0 ? ["sms"] : channels
}

const toDevice = (row: DeviceRow): Device => ({
  id: row.id,
  workspaceId: row.workspaceId,
  name: row.name,
  model: row.model,
  manufacturer: row.manufacturer,
  platform: row.platform,
  androidVersion: row.platform === "macos" || row.androidVersion === "" ? null : row.androidVersion,
  osVersion: row.osVersion,
  capabilities: { deliveryReports: row.deliveryReports === 1, channels: parseChannels(row.channels) },
  appVersion: row.appVersion,
  appVersionCode: row.appVersionCode,
  createdAt: row.createdAt,
  revokedAt: row.revokedAt
})

/** The one SIM a Mac gets so the user can type the iPhone's number (see `SimsRepo`). */
export const MAC_SIM_CARRIER = "iPhone via Mac"

export interface ClaimResult {
  readonly deviceId: string
  readonly deviceToken: string
  readonly workspaceName: string
  readonly deviceName: string
}

const DEVICE_COLUMNS = `id, workspace_id AS workspaceId, name, model, manufacturer, platform, android_version AS androidVersion,
  os_version AS osVersion, delivery_reports AS deliveryReports, channels, app_version AS appVersion,
  app_version_code AS appVersionCode, created_at AS createdAt, revoked_at AS revokedAt`

const CodeRow = Schema.Struct({
  workspace_id: Schema.String,
  expires_at: Schema.Number,
  claimed_at: Schema.NullOr(Schema.Number)
})
const WorkspaceIdRow = Schema.Struct({ workspace_id: Schema.String })
const NameRow = Schema.Struct({ name: Schema.String })
const DeviceIdRow = Schema.Struct({ device_id: Schema.String })

const hash = (value: string) => Effect.promise(() => sha256Hex(value))

/** Pairing codes, devices and their (hashed) device tokens. */
export class DevicesRepo extends Context.Service<
  DevicesRepo,
  {
    createPairingCode(
      workspaceId: string,
      userId: string
    ): Effect.Effect<{ readonly code: string; readonly expiresAt: number }, DbError>
    /** Consumes a code (single use) and creates the device plus its token. */
    claim(code: string, device: DeviceInfo): Effect.Effect<ClaimResult, DbError | PairingCodeInvalid>
    /** Device id for a live (unrevoked) device token. */
    resolveToken(token: string): Effect.Effect<Option.Option<string>, DbError>
    find(deviceId: string): Effect.Effect<Option.Option<Device>, DbError>
    listForWorkspace(workspaceId: string): Effect.Effect<ReadonlyArray<Device>, DbError>
    /** Marks the device unpaired and revokes all of its tokens. */
    revoke(deviceId: string): Effect.Effect<void, DbError>
    setFcmToken(deviceId: string, fcmToken: string): Effect.Effect<void, DbError>
  }
>()("simline/api/auth/DevicesRepo") {
  static readonly layer = Layer.effect(
    DevicesRepo,
    Effect.gen(function* () {
      const db = yield* Db

      const createPairingCode = Effect.fn("DevicesRepo.createPairingCode")(function* (workspaceId: string, userId: string) {
        const now = yield* Clock.currentTimeMillis
        const expiresAt = now + PAIRING_CODE_TTL_MS
        // Expired codes are swept here so their values can be reissued; a collision with
        // a live code (31^6 ≈ 887M space) is retried with a fresh code.
        yield* db.run(sql("DELETE FROM pairing_codes WHERE expires_at <= ?", now - PAIRING_CODE_TTL_MS))
        for (let attempt = 0; attempt < 5; attempt++) {
          const code = generatePairingCode()
          const inserted = yield* db.run(
            sql(
              "INSERT INTO pairing_codes (code, workspace_id, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(code) DO NOTHING",
              code,
              workspaceId,
              userId,
              now,
              expiresAt
            )
          )
          if (inserted.changes === 1) return { code, expiresAt }
        }
        return yield* Effect.die(new Error("could not allocate a unique pairing code"))
      })

      const claim = Effect.fn("DevicesRepo.claim")(function* (code: string, device: DeviceInfo) {
        const now = yield* Clock.currentTimeMillis
        // Single use: only one request can flip claimed_at from NULL.
        const won = yield* db.first(
          WorkspaceIdRow,
          sql(
            "UPDATE pairing_codes SET claimed_at = ? WHERE code = ? AND claimed_at IS NULL AND expires_at > ? RETURNING workspace_id",
            now,
            code,
            now
          )
        )
        if (Option.isNone(won)) {
          const row = yield* db.first(CodeRow, sql("SELECT workspace_id, expires_at, claimed_at FROM pairing_codes WHERE code = ?", code))
          const reason = Option.match(row, {
            onNone: () => "unknown" as const,
            onSome: (r) => (r.claimed_at !== null ? ("used" as const) : ("expired" as const))
          })
          return yield* new PairingCodeInvalid({ reason })
        }
        const workspaceId = won.value.workspace_id
        const deviceId = newId("dev")
        const deviceToken = `${DEVICE_TOKEN_PREFIX}${randomToken()}`
        const deviceName = device.model
        const platform = device.platform ?? "android"
        const capabilities = defaultCapabilities(platform)
        yield* db.batch([
          sql(
            `INSERT INTO devices (id, workspace_id, name, model, manufacturer, platform, android_version, os_version,
               delivery_reports, channels, app_version, app_version_code, fcm_token, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            deviceId,
            workspaceId,
            deviceName,
            device.model,
            device.manufacturer,
            platform,
            device.androidVersion ?? "",
            device.osVersion ?? null,
            capabilities.deliveryReports ? 1 : 0,
            capabilities.channels.join(" "),
            device.appVersion,
            device.appVersionCode,
            device.fcmToken ?? null,
            now
          ),
          // A Mac can't see the iPhone's SIM: it gets one SIM row, so the user can type the
          // iPhone's number and send `from` it like any other SIM.
          ...(platform === "macos"
            ? [
                sql(
                  `INSERT INTO device_sims (id, device_id, slot, carrier, is_default_sender, is_system_default, first_seen_at, last_seen_at)
                   VALUES (?, ?, 0, ?, 1, 1, ?, ?)`,
                  newId("sim"),
                  deviceId,
                  MAC_SIM_CARRIER,
                  now,
                  now
                )
              ]
            : []),
          sql("INSERT INTO device_tokens (token_hash, device_id, created_at) VALUES (?, ?, ?)", yield* hash(deviceToken), deviceId, now),
          sql("UPDATE pairing_codes SET device_id = ? WHERE code = ?", deviceId, code)
        ])
        const workspace = yield* db.first(NameRow, sql("SELECT name FROM workspaces WHERE id = ?", workspaceId))
        return {
          deviceId,
          deviceToken,
          deviceName,
          workspaceName: Option.match(workspace, { onNone: () => "", onSome: (w) => w.name })
        }
      })

      const resolveToken = Effect.fn("DevicesRepo.resolveToken")(function* (token: string) {
        if (!token.startsWith(DEVICE_TOKEN_PREFIX)) return Option.none()
        const row = yield* db.first(
          DeviceIdRow,
          sql(
            `SELECT t.device_id FROM device_tokens t JOIN devices d ON d.id = t.device_id
             WHERE t.token_hash = ? AND t.revoked_at IS NULL AND d.revoked_at IS NULL`,
            yield* hash(token)
          )
        )
        return Option.map(row, (r) => r.device_id)
      })

      const find = (deviceId: string) =>
        db.first(DeviceRow, sql(`SELECT ${DEVICE_COLUMNS} FROM devices WHERE id = ?`, deviceId)).pipe(Effect.map(Option.map(toDevice)))

      const listForWorkspace = (workspaceId: string) =>
        db
          .all(
            DeviceRow,
            sql(`SELECT ${DEVICE_COLUMNS} FROM devices WHERE workspace_id = ? AND revoked_at IS NULL ORDER BY created_at`, workspaceId)
          )
          .pipe(Effect.map((rows) => rows.map(toDevice)))

      const revoke = Effect.fn("DevicesRepo.revoke")(function* (deviceId: string) {
        const now = yield* Clock.currentTimeMillis
        yield* db.batch([
          sql("UPDATE devices SET revoked_at = ?, fcm_token = NULL WHERE id = ? AND revoked_at IS NULL", now, deviceId),
          sql("UPDATE device_tokens SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL", now, deviceId)
        ])
      })

      const setFcmToken = (deviceId: string, fcmToken: string) =>
        db.run(sql("UPDATE devices SET fcm_token = ? WHERE id = ? AND revoked_at IS NULL", fcmToken, deviceId)).pipe(Effect.asVoid)

      return DevicesRepo.of({ createPairingCode, claim, resolveToken, find, listForWorkspace, revoke, setFcmToken })
    })
  )
}
