import { InboundFilterRule, type InboundFilters, MAX_INBOUND_FILTER_RULES, NO_INBOUND_FILTERS } from "../../protocol/index.js"
import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { Db, sql } from "../auth/Db.js"
import type { DbError } from "../auth/errors.js"

const SimSlot = Schema.Number.pipe(Schema.check(Schema.isInt(), Schema.isBetween({ minimum: 0, maximum: 7 })))

/**
 * `PUT /v1/devices/{id}/inbound-filters` (dashboard or app): the whole filter set. `updatedAt`
 * is set by the server. `simSlots` omitted or `null` = every SIM.
 */
export const InboundFiltersInput = Schema.Struct({
  simSlots: Schema.optionalKey(Schema.NullOr(Schema.Array(SimSlot).pipe(Schema.check(Schema.isMaxLength(8))))),
  blockOneTimeCodes: Schema.Boolean,
  rules: Schema.Array(InboundFilterRule).pipe(Schema.check(Schema.isMaxLength(MAX_INBOUND_FILTER_RULES)))
})
export type InboundFiltersInput = typeof InboundFiltersInput.Type

/** What is stored in `device_inbound_filters.filters`. */
const StoredFilters = Schema.Struct({
  simSlots: Schema.optionalKey(Schema.Array(SimSlot)),
  blockOneTimeCodes: Schema.Boolean,
  rules: Schema.Array(InboundFilterRule)
})
const decodeStored = Schema.decodeUnknownOption(Schema.fromJsonString(StoredFilters))

const Row = Schema.Struct({ filters: Schema.String, updated_at: Schema.Number })

/** Trims values, drops exact duplicate rules and sorts/dedupes slots, so both editors agree. */
export const normalizeFilters = (input: InboundFiltersInput, updatedAt: number): InboundFilters => {
  const seen = new Set<string>()
  const rules: Array<InboundFilterRule> = []
  for (const rule of input.rules) {
    const value = rule.value.trim()
    const key = `${rule.action}\u0000${rule.match}\u0000${value.toLowerCase()}`
    if (value === "" || seen.has(key)) continue
    seen.add(key)
    rules.push({ ...rule, value })
  }
  const slots = input.simSlots == null ? undefined : [...new Set(input.simSlots)].sort((a, b) => a - b)
  return { ...(slots === undefined ? {} : { simSlots: slots }), blockOneTimeCodes: input.blockOneTimeCodes, rules, updatedAt }
}

/** `device_inbound_filters` (migration 0017). */
export class FiltersRepo extends Context.Service<
  FiltersRepo,
  {
    /** The phone's filters; {@link NO_INBOUND_FILTERS} when never set. */
    get(deviceId: string): Effect.Effect<InboundFilters, DbError>
    /** None when the filters were never set (the phone keeps what it has). */
    find(deviceId: string): Effect.Effect<Option.Option<InboundFilters>, DbError>
    /** Replaces the filters; `updatedBy` is a user id or "device". */
    put(deviceId: string, input: InboundFiltersInput, updatedBy: string): Effect.Effect<InboundFilters, DbError>
  }
>()("simline/api/devices/FiltersRepo") {
  static readonly layer = Layer.effect(
    FiltersRepo,
    Effect.gen(function* () {
      const db = yield* Db

      const find = (deviceId: string) =>
        db.first(Row, sql("SELECT filters, updated_at FROM device_inbound_filters WHERE device_id = ?", deviceId)).pipe(
          Effect.map(
            Option.flatMap((row) =>
              decodeStored(row.filters).pipe(Option.map((stored): InboundFilters => ({ ...stored, updatedAt: row.updated_at })))
            )
          )
        )

      const put = Effect.fn("FiltersRepo.put")(function* (deviceId: string, input: InboundFiltersInput, updatedBy: string) {
        const now = yield* Clock.currentTimeMillis
        const filters = normalizeFilters(input, now)
        const { updatedAt: _, ...stored } = filters
        yield* db.run(
          sql(
            // INSERT … SELECT so a device without a row (the dev device) stores nothing.
            `INSERT INTO device_inbound_filters (device_id, filters, updated_at, updated_by)
             SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM devices WHERE id = ?)
             ON CONFLICT(device_id) DO UPDATE SET filters = excluded.filters, updated_at = excluded.updated_at,
               updated_by = excluded.updated_by`,
            deviceId,
            JSON.stringify(stored),
            now,
            updatedBy,
            deviceId
          )
        )
        return filters
      })

      return FiltersRepo.of({
        get: (deviceId) => find(deviceId).pipe(Effect.map(Option.getOrElse(() => NO_INBOUND_FILTERS))),
        find,
        put
      })
    })
  )
}
