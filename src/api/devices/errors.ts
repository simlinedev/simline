import { Data } from "effect"

/**
 * Expected failures of SIM inventory and sender resolution. The REST API maps them to HTTP
 * answers; `senderErrorResponse` in `sender.ts` has the suggested mapping.
 */

/** No SIM with this id / number / slot on a live device of the workspace. */
export class UnknownSim extends Data.TaggedError("UnknownSim")<{ readonly from: string }> {}

/** The SIM exists but sending is turned off for it in the dashboard. */
export class SimSendingDisabled extends Data.TaggedError("SimSendingDisabled")<{
  readonly simId: string
  readonly deviceId: string
}> {}

/** The SIM is known but was not in the phone at its last `hello` (swapped out). */
export class SimNotPresent extends Data.TaggedError("SimNotPresent")<{
  readonly simId: string
  readonly deviceId: string
}> {}

/** The device does not exist, is unpaired, or belongs to another workspace. */
export class DeviceNotInWorkspace extends Data.TaggedError("DeviceNotInWorkspace")<{ readonly deviceId: string }> {}

/** Another SIM in the workspace already has this number (numbers must resolve to one SIM). */
export class PhoneNumberTaken extends Data.TaggedError("PhoneNumberTaken")<{ readonly phoneNumber: string }> {}
