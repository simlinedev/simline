import { Effect, Layer, Option } from "effect"
import { Db } from "../auth/Db.js"
import { BadRequest } from "../auth/errors.js"
import { type Sender, SenderDirectory } from "../messages/sender.js"
import { resolveSender, type ResolvedSender, type SenderInput } from "./sender.js"

/**
 * `SenderDirectory` (REST `POST /v1/messages` `from`) backed by the `device_sims`
 * inventory. SIM ids and numbers resolve to their phone and slot. A SIM with sending
 * turned off, or out of its phone, is a 400 with the reason. Device-only senders use
 * the phone's default sender SIM and skip SIMs with sending turned off.
 */
export const deviceSimsSenderDirectory = (d1: D1Database): Layer.Layer<SenderDirectory> =>
  Layer.effect(
    SenderDirectory,
    Effect.gen(function* () {
      const db = yield* Db
      const toSender = (r: ResolvedSender): Sender => ({ deviceId: r.deviceId, simSlot: r.simSlot ?? null })

      /** Unknown → None; turned off / out of the phone → 400 with the reason. */
      const run = (workspaceId: string, from: SenderInput, label: string) =>
        resolveSender(db, workspaceId, from).pipe(
          Effect.map((r) => (r.simSlot === undefined ? Option.none<Sender>() : Option.some(toSender(r)))),
          Effect.catchTags({
            UnknownSim: () => Effect.succeed(Option.none<Sender>()),
            DeviceNotInWorkspace: () => Effect.succeed(Option.none<Sender>()),
            SimSendingDisabled: (e) =>
              Effect.fail(new BadRequest({ reason: `from: sending is turned off for ${label} (${e.simId})` })),
            SimNotPresent: (e) => Effect.fail(new BadRequest({ reason: `from: SIM ${e.simId} is not in its phone right now` }))
          })
        )

      return SenderDirectory.of({
        resolveSender: (workspaceId, ref) => run(workspaceId, ref, `SIM ${ref}`),
        deviceSender: (workspaceId, deviceId, simSlot) =>
          run(
            workspaceId,
            simSlot === null ? { deviceId } : { deviceId, simSlot },
            simSlot === null ? `every SIM of ${deviceId}` : `SIM ${simSlot + 1} of ${deviceId}`
          )
      })
    })
  ).pipe(Layer.provide(Db.layer(d1)))
