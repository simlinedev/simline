/**
 * Response shapes of api.simline.dev (src/api/auth). Every response is decoded with
 * these before the UI sees it, so a contract drift fails loudly at the boundary.
 */
import { Schema } from "effect"

export const Role = Schema.Literals(["owner", "member"])
export type Role = typeof Role.Type

export const User = Schema.Struct({
  id: Schema.String,
  email: Schema.String,
  name: Schema.NullOr(Schema.String)
})
export type User = typeof User.Type

export const Workspace = Schema.Struct({ id: Schema.String, name: Schema.String, role: Role })
export type Workspace = typeof Workspace.Type

export const Me = Schema.Struct({ user: User, workspaces: Schema.Array(Workspace) })
export type Me = typeof Me.Type

export const Member = Schema.Struct({
  userId: Schema.String,
  email: Schema.String,
  name: Schema.NullOr(Schema.String),
  role: Role
})
export type Member = typeof Member.Type
export const MembersResponse = Schema.Struct({ members: Schema.Array(Member) })

/** A SIM the phone reported (src/api/devices). Label and number are typed in the dashboard. */
export const Sim = Schema.Struct({
  id: Schema.String,
  deviceId: Schema.String,
  slot: Schema.Number,
  carrier: Schema.String,
  label: Schema.NullOr(Schema.String),
  /** E.164. */
  phoneNumber: Schema.NullOr(Schema.String),
  isDefaultSender: Schema.Boolean,
  sendingEnabled: Schema.Boolean,
  /** In the phone at its last connect. Absent SIMs keep their settings. */
  present: Schema.Boolean,
  /** The phone's own default SMS SIM. */
  isSystemDefault: Schema.Boolean,
  firstSeenAt: Schema.Number,
  lastSeenAt: Schema.Number
})
export type Sim = typeof Sim.Type
export const SimsResponse = Schema.Struct({ sims: Schema.Array(Sim) })

export const Battery = Schema.Struct({ level: Schema.Number, charging: Schema.Boolean })

/**
 * One inbound filter rule. `sender`: the whole sender (a number, formatting
 * ignored, or a name like "MyBank"); `senderPrefix`: the sender starts with it; `keyword`: the
 * text contains it. Matching is case-insensitive.
 */
export const InboundFilterRule = Schema.Struct({
  id: Schema.String,
  action: Schema.Literals(["block", "allow"]),
  match: Schema.Literals(["sender", "senderPrefix", "keyword"]),
  value: Schema.String
})
export type InboundFilterRule = typeof InboundFilterRule.Type

/** Which incoming texts a phone forwards. The phone applies them; blocked texts never leave it. */
export const InboundFilters = Schema.Struct({
  /** Omitted = every SIM. */
  simSlots: Schema.optionalKey(Schema.Array(Schema.Number)),
  blockOneTimeCodes: Schema.Boolean,
  rules: Schema.Array(InboundFilterRule),
  /** Epoch millis; 0 = never set. */
  updatedAt: Schema.Number
})
export type InboundFilters = typeof InboundFilters.Type

export const DevicePlatform = Schema.Literals(["android", "macos"])
export type DevicePlatform = typeof DevicePlatform.Type

/** What a device can do. `deliveryReports: false` (an iPhone): Sent is the final status. */
export const DeviceCapabilities = Schema.Struct({
  deliveryReports: Schema.Boolean,
  channels: Schema.Array(Schema.Literals(["sms", "imessage"]))
})
export type DeviceCapabilities = typeof DeviceCapabilities.Type

/**
 * `connected`: live link open. `asleep`: Android paused the app, but it is woken when a text
 * is sent. `unreachable`: it didn't answer a wake-up; texts wait until it's back.
 * `update_required`: its app is below the minimum supported version; refused until updated.
 */
export const DevicePresence = Schema.Literals(["connected", "asleep", "unreachable", "update_required", "unpaired"])

/** The app version against the server's policy. */
export const UpdateStatus = Schema.Literals(["current", "update_available", "update_required"])
export type UpdateStatus = typeof UpdateStatus.Type
export type DevicePresence = typeof DevicePresence.Type

export const Device = Schema.Struct({
  id: Schema.String,
  workspaceId: Schema.String,
  name: Schema.String,
  model: Schema.String,
  manufacturer: Schema.String,
  /**
   * `android`: the Simline app on an Android phone. `macos`: an iPhone connected through Simline
   * for Mac (manufacturer/model are the Mac's). Absent from older APIs: Android.
   */
  platform: Schema.optionalKey(DevicePlatform),
  /** Null for a Mac. */
  androidVersion: Schema.NullOr(Schema.String),
  /** macOS version of an iPhone's Mac. */
  osVersion: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Absent from older APIs: delivery reports and SMS only. */
  capabilities: Schema.optionalKey(DeviceCapabilities),
  appVersion: Schema.String,
  appVersionCode: Schema.Number,
  /** Epoch millis. */
  createdAt: Schema.Number,
  revokedAt: Schema.NullOr(Schema.Number),
  /** The phone has its live link open right now. */
  connected: Schema.Boolean,
  /** Absent from older APIs: then `connected` is all there is. */
  presence: Schema.optionalKey(DevicePresence),
  /** Absent from older APIs (then: current). */
  updateStatus: Schema.optionalKey(UpdateStatus),
  /** The newest release for this device's platform. */
  latestVersionCode: Schema.optionalKey(Schema.Number),
  /** Download page (Android) or npm page (Simline for Mac). */
  updateUrl: Schema.optionalKey(Schema.String),
  /** Epoch millis; null if it never connected. */
  lastSeenAt: Schema.NullOr(Schema.Number),
  battery: Schema.NullOr(Battery),
  sims: Schema.Array(Sim)
})
export type Device = typeof Device.Type
export const DevicesResponse = Schema.Struct({ devices: Schema.Array(Device) })

export const PairingCode = Schema.Struct({
  code: Schema.String,
  workspaceId: Schema.String,
  /** ISO 8601. */
  expiresAt: Schema.String,
  qrPayload: Schema.String
})
export type PairingCode = typeof PairingCode.Type

/** `{ error, message }` on every non-2xx answer. */
export const ErrorBody = Schema.Struct({
  error: Schema.String,
  message: Schema.String
})
