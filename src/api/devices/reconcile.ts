import type { Sim as SimSchema } from "../../protocol/index.js"

/** A SIM as the phone reports it in `hello`. */
export type HelloSim = typeof SimSchema.Type

/** What reconciliation needs to know about a stored `device_sims` row. */
export interface KnownSim {
  readonly id: string
  readonly slot: number
  readonly subscriptionId: number | null
  readonly carrier: string
  readonly present: boolean
  readonly isDefaultSender: boolean
}

export interface SyncPlan {
  /** Stored rows seen again (update slot/carrier/presence). */
  readonly seen: ReadonlyArray<{ readonly id: string; readonly sim: HelloSim }>
  /** SIMs never seen on this phone. */
  readonly created: ReadonlyArray<{ readonly id: string; readonly sim: HelloSim }>
  /** Present rows missing from this hello: mark absent, keep label and settings. */
  readonly absent: ReadonlyArray<string>
  /** The phone has no default sender yet: make this SIM it (the phone's own default SMS SIM). */
  readonly defaultSender: string | null
}

/**
 * Matches the SIMs in a `hello` to the stored inventory of that phone.
 *
 * Identity: the Android subscription id when the phone sends it (one SIM card on one phone);
 * otherwise slot + carrier. A row stored without a subscription id (older app, Android 8–9)
 * is adopted by a SIM in the same slot with the same carrier, so labels survive an app
 * update. Each stored row matches at most one SIM.
 */
export const planSync = (
  known: ReadonlyArray<KnownSim>,
  incoming: ReadonlyArray<HelloSim>,
  newId: () => string
): SyncPlan => {
  const taken = new Set<string>()
  const seen: Array<{ id: string; sim: HelloSim }> = []
  const created: Array<{ id: string; sim: HelloSim }> = []

  const claim = (row: KnownSim | undefined) => {
    if (row) taken.add(row.id)
    return row
  }

  // Subscription-id matches first, so a slot/carrier fallback never steals a row that a
  // later SIM in the same hello identifies exactly.
  const bySubscription = new Map<HelloSim, KnownSim>()
  for (const sim of incoming) {
    if (sim.subscriptionId === undefined) continue
    const row = claim(known.find((k) => !taken.has(k.id) && k.subscriptionId === sim.subscriptionId))
    if (row) bySubscription.set(sim, row)
  }

  for (const sim of incoming) {
    const row =
      bySubscription.get(sim) ??
      claim(
        known.find(
          (k) =>
            !taken.has(k.id) &&
            k.slot === sim.slot &&
            k.carrier === sim.carrier &&
            (k.subscriptionId === null || sim.subscriptionId === undefined)
        )
      )
    if (row) seen.push({ id: row.id, sim })
    else created.push({ id: newId(), sim })
  }

  const absent = known.filter((k) => k.present && !taken.has(k.id)).map((k) => k.id)

  let defaultSender: string | null = null
  if (!known.some((k) => k.isDefaultSender)) {
    const all = [...seen, ...created]
    defaultSender = (all.find((e) => e.sim.isDefault) ?? all[0])?.id ?? null
  }

  return { seen, created, absent, defaultSender }
}
