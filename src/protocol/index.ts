/**
 * Simline device protocol v1 — the single source of truth for the frames that
 * travel between the Android app and the device Durable Object.
 *
 * Human-readable spec: docs/protocol.md. Change both in the same PR.
 */
import { Schema } from "effect"

export const PROTOCOL_VERSION = 1 as const

// ── Shared primitives ────────────────────────────────────────────────────────

/** E.164 phone number, e.g. +251911234567. Short codes are a separate issue. */
export const PhoneNumber = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^\+[1-9]\d{6,14}$/))
)

export const MessageId = Schema.String.pipe(Schema.check(Schema.isPattern(/^msg_[A-Za-z0-9]+$/)))
export const InboundLocalId = Schema.String.pipe(Schema.check(Schema.isPattern(/^in_[A-Za-z0-9]+$/)))

/** ISO-8601 timestamp kept as a string on the wire. */
export const IsoTimestamp = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/))
)

const SimSlot = Schema.Number.pipe(Schema.check(Schema.isInt(), Schema.isBetween({ minimum: 0, maximum: 7 })))
const Percent = Schema.Number.pipe(Schema.check(Schema.isInt(), Schema.isBetween({ minimum: 0, maximum: 100 })))
const PositiveInt = Schema.Number.pipe(Schema.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1)))

/** Body limit enforced before a message is queued (dropped long ones silently). */
export const MAX_BODY_LENGTH = 1600
const Body = Schema.String.pipe(Schema.check(Schema.isMaxLength(MAX_BODY_LENGTH)))

export const Battery = Schema.Struct({ level: Percent, charging: Schema.Boolean })

export const Sim = Schema.Struct({
  slot: SimSlot,
  carrier: Schema.String,
  /** The phone's default SMS SIM (system setting). */
  isDefault: Schema.Boolean,
  /**
   * Android subscription id of the card in this slot (API 29+, permission-free). Stable for a
   * given SIM card on a given phone, so the server can tell a swapped SIM from the same one.
   * Omitted on Android 8–9 and by older apps.
   */
  subscriptionId: Schema.optionalKey(Schema.Number.pipe(Schema.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))))
})

/** Longest SIM label the dashboard accepts. */
export const MAX_SIM_LABEL_LENGTH = 64

/** Per-SIM settings from the dashboard, sent to the phone in `config.sims`. */
export const SimConfig = Schema.Struct({
  slot: SimSlot,
  /** User-chosen name, e.g. "Support line". */
  label: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isMaxLength(MAX_SIM_LABEL_LENGTH)))),
  /** User-entered number of this SIM (the app never reads it from the phone). */
  phoneNumber: Schema.optionalKey(PhoneNumber),
  /** false: the phone refuses `send` frames for this slot with `failed` / `SIM_DISABLED`. */
  sendingEnabled: Schema.Boolean,
  /** The SIM the server sends from when a message names only the device. */
  isDefaultSender: Schema.Boolean
})
export type SimConfig = typeof SimConfig.Type

/** `status.errorCode` when a `send` targets a SIM whose sending is turned off in the dashboard. */
export const SIM_DISABLED = "SIM_DISABLED"

// ── Inbound filters ─────────────────────────────────────────────

/** Most rules one phone keeps. */
export const MAX_INBOUND_FILTER_RULES = 50
/** Longest sender / keyword a rule matches on. */
export const MAX_INBOUND_FILTER_VALUE_LENGTH = 64

/**
 * What a rule looks at. `sender`: the whole sender, a number (formatting ignored) or a name
 * such as "MyBank" (case-insensitive). `senderPrefix`: the sender starts with it, e.g. "+2519".
 * `keyword`: the message text contains it (case-insensitive).
 */
export const InboundFilterMatch = Schema.Literals(["sender", "senderPrefix", "keyword"])
export type InboundFilterMatch = typeof InboundFilterMatch.Type

export const InboundFilterAction = Schema.Literals(["block", "allow"])
export type InboundFilterAction = typeof InboundFilterAction.Type

export const InboundFilterRule = Schema.Struct({
  /** Stable id for editing, chosen by whoever creates the rule. */
  id: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(40))),
  action: InboundFilterAction,
  match: InboundFilterMatch,
  value: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_INBOUND_FILTER_VALUE_LENGTH)))
})
export type InboundFilterRule = typeof InboundFilterRule.Type

/**
 * Which incoming texts the phone forwards (docs/protocol.md "Inbound filters"). The phone
 * applies them before a text is stored for sending: a text they stop never leaves the phone.
 *
 * Order: a SIM not in `simSlots` (when set, and the phone knows the slot) is not forwarded; an
 * `allow` rule that matches forwards; a `block` rule that matches stops it; then
 * `blockOneTimeCodes`; and when any `allow` rule exists, a text no rule allowed is not forwarded.
 */
export const InboundFilters = Schema.Struct({
  /** Slots whose texts are forwarded. Omitted = every SIM. */
  simSlots: Schema.optionalKey(Schema.Array(SimSlot).pipe(Schema.check(Schema.isMaxLength(8)))),
  /** Don't forward texts that look like one-time / verification codes (EN and FR heuristic). */
  blockOneTimeCodes: Schema.Boolean,
  rules: Schema.Array(InboundFilterRule).pipe(Schema.check(Schema.isMaxLength(MAX_INBOUND_FILTER_RULES))),
  /** When they last changed (epoch ms, server clock). 0 = never set. */
  updatedAt: Schema.Number.pipe(Schema.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)))
})
export type InboundFilters = typeof InboundFilters.Type

/** No filters: every incoming text is forwarded. */
export const NO_INBOUND_FILTERS: InboundFilters = { blockOneTimeCodes: false, rules: [], updatedAt: 0 }

export const OutboundState = Schema.Literals(["sent", "delivered", "failed"])
export type OutboundState = typeof OutboundState.Type

// ── Device platforms (iPhone support) ───────────────────────────────────────

/**
 * What runs on the other end of the link. `android`: the Simline Android app on the phone
 * itself. `macos`: Simline for Mac, which sends and receives the texts of the user's iPhone
 * through the Mac's Messages app (Text Message Forwarding). Omitted = `android`.
 */
export const DevicePlatform = Schema.Literals(["android", "macos"])
export type DevicePlatform = typeof DevicePlatform.Type

/** A way to reach a contact. `imessage` is only offered by Simline for Mac. */
export const MessageChannel = Schema.Literals(["sms", "imessage"])
export type MessageChannel = typeof MessageChannel.Type

/**
 * The channel a `send` asks for. `sms_or_imessage`: SMS first, then iMessage if the SMS
 * fails. Omitted = `sms`.
 */
export const SendChannel = Schema.Literals(["sms", "imessage", "sms_or_imessage"])
export type SendChannel = typeof SendChannel.Type

/**
 * What a device can do, from `hello.capabilities`. `deliveryReports: false` means the device
 * never reports `delivered`: for it, `sent` is the final status.
 */
export const DeviceCapabilities = Schema.Struct({
  deliveryReports: Schema.Boolean,
  channels: Schema.Array(MessageChannel).pipe(Schema.check(Schema.isMinLength(1)))
})
export type DeviceCapabilities = typeof DeviceCapabilities.Type

/** What an Android phone (and any device that sends no `capabilities`) can do. */
export const ANDROID_CAPABILITIES: DeviceCapabilities = { deliveryReports: true, channels: ["sms"] }

/** Simline for Mac before its first `hello`: no delivery reports, SMS and iMessage. */
export const MAC_CAPABILITIES: DeviceCapabilities = { deliveryReports: false, channels: ["sms", "imessage"] }

/** Defaults for a platform when the device did not say. */
export const defaultCapabilities = (platform: DevicePlatform): DeviceCapabilities =>
  platform === "macos" ? MAC_CAPABILITIES : ANDROID_CAPABILITIES

// ── Server → device ─────────────────────────────────────────────────────────

export const SendFrame = Schema.Struct({
  type: Schema.Literal("send"),
  id: MessageId,
  to: PhoneNumber,
  body: Body,
  simSlot: Schema.optionalKey(SimSlot),
  attempt: PositiveInt,
  expiresAt: IsoTimestamp,
  /** Omitted = `sms`. Only sent to devices whose `capabilities.channels` allow it. */
  channel: Schema.optionalKey(SendChannel)
})

export const CancelFrame = Schema.Struct({ type: Schema.Literal("cancel"), id: MessageId })

export const InboundAckFrame = Schema.Struct({ type: Schema.Literal("inboundAck"), localId: InboundLocalId })

export const ConfigFrame = Schema.Struct({
  type: Schema.Literal("config"),
  sendRatePerMinute: PositiveInt,
  heartbeatSeconds: PositiveInt,
  /**
   * Settings for the SIMs currently in the phone, one entry per slot. Sent after `hello` and
   * whenever they change in the dashboard. Absent = unchanged (older servers never send it).
   */
  sims: Schema.optionalKey(Schema.Array(SimConfig)),
  /**
   * Which incoming texts to forward. Sent after `hello` and whenever they change.
   * Absent = unchanged (older servers never send it; older apps ignore it).
   */
  inboundFilters: Schema.optionalKey(InboundFilters),
  /**
   * Soft update prompt: the newest release, present only while the app's last
   * `hello.appVersionCode` is below the server's recommended version. The app shows "Update
   * available" when this is above its own version code. Absent = no prompt.
   */
  latestVersionCode: Schema.optionalKey(PositiveInt),
  /** Where to get it (download page for Android, the iPhone guide for Simline for Mac). Sent with `latestVersionCode`. */
  updateUrl: Schema.optionalKey(Schema.String)
})

export const PingFrame = Schema.Struct({ type: Schema.Literal("ping"), t: Schema.Number })

/**
 * The app is older than the server's minimum supported version for its platform.
 * Sent in answer to `hello`, right before the server closes the socket with
 * {@link CLOSE_UPDATE_REQUIRED}. The app stops reconnecting and asks the user to update.
 * Nothing is dispatched to it; queued messages wait (until they expire) for the updated app.
 */
export const UpdateRequiredFrame = Schema.Struct({
  type: Schema.Literal("updateRequired"),
  /** The lowest version code the server accepts. */
  minVersionCode: PositiveInt,
  latestVersionCode: PositiveInt,
  /** Android: the app's download page. Simline for Mac: the iPhone guide (simline.dev/docs/guides/iphone/). */
  updateUrl: Schema.String,
  /** Android: the APK page for phones without Play. */
  fallbackUrl: Schema.optionalKey(Schema.String),
  /** Simline for Mac: the command that updates it, e.g. `npx @simline/mac@0.1.0 install`. */
  updateCommand: Schema.optionalKey(Schema.String),
  /** Optional words from the operator, e.g. why this version was retired. */
  message: Schema.optionalKey(Schema.String)
})
export type UpdateRequiredFrame = typeof UpdateRequiredFrame.Type

export const ServerFrame = Schema.Union([SendFrame, CancelFrame, InboundAckFrame, ConfigFrame, PingFrame, UpdateRequiredFrame])
export type ServerFrame = typeof ServerFrame.Type

// ── Device → server ─────────────────────────────────────────────────────────

export const HelloFrame = Schema.Struct({
  type: Schema.Literal("hello"),
  // Optional on the wire: Android builds up to 0.2.1 omit it (kotlinx skips default values), and
  // a missing version means PROTOCOL_VERSION 1. A different version is still rejected.
  protocolVersion: Schema.optionalKey(Schema.Literal(PROTOCOL_VERSION)),
  appVersionCode: PositiveInt,
  /** May be empty for Simline for Mac: the iPhone's SIM isn't visible to the Mac. */
  sims: Schema.Array(Sim),
  battery: Battery,
  network: Schema.Literals(["wifi", "lte", "5g", "3g", "2g", "none", "unknown"]),
  /** Omitted = `android`. */
  platform: Schema.optionalKey(DevicePlatform),
  /** Omitted = {@link ANDROID_CAPABILITIES}. */
  capabilities: Schema.optionalKey(DeviceCapabilities),
  /**
   * The app answers FCM check-ins (`{ "type": "checkin" }`, normal priority) by connecting
   * briefly. Android 0.2.2+ sends `true`; omitted = no check-ins are sent to it.
   */
  checkins: Schema.optionalKey(Schema.Boolean)
})

export const AckFrame = Schema.Struct({ type: Schema.Literal("ack"), id: MessageId })

export const StatusFrame = Schema.Struct({
  type: Schema.Literal("status"),
  id: MessageId,
  attempt: PositiveInt,
  state: OutboundState,
  parts: PositiveInt,
  errorCode: Schema.optionalKey(Schema.String),
  at: IsoTimestamp
})

export const InboundFrame = Schema.Struct({
  type: Schema.Literal("inbound"),
  localId: InboundLocalId,
  from: Schema.String, // senders can be alphanumeric, so not PhoneNumber
  body: Schema.String,
  simSlot: Schema.optionalKey(SimSlot),
  receivedAt: IsoTimestamp,
  /** Omitted = `sms`. */
  channel: Schema.optionalKey(MessageChannel)
})

export const HeartbeatFrame = Schema.Struct({
  type: Schema.Literal("heartbeat"),
  battery: Battery,
  queueDepth: Schema.Number.pipe(Schema.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))),
  signal: Schema.Number.pipe(Schema.check(Schema.isInt(), Schema.isBetween({ minimum: 0, maximum: 4 })))
})

export const PongFrame = Schema.Struct({ type: Schema.Literal("pong"), t: Schema.Number })

export const DeviceFrame = Schema.Union([HelloFrame, AckFrame, StatusFrame, InboundFrame, HeartbeatFrame, PongFrame])
export type DeviceFrame = typeof DeviceFrame.Type

// ── App versions ────────────────────────────────────────────────

/** WebSocket close code after `updateRequired`: the app is below the minimum supported version. */
export const CLOSE_UPDATE_REQUIRED = 4003

/**
 * Optional header on the WebSocket upgrade request with the app's version code (Android 0.2.4+,
 * Simline for Mac 0.1.1+). It only lets an updated app past the server's reconnect throttle for
 * update-required devices; `hello.appVersionCode` stays the version that counts.
 */
export const APP_VERSION_HEADER = "Simline-App-Version"

const VersionCode = Schema.Number.pipe(Schema.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)))

/**
 * The server's update policy for one platform. Version codes are `major * 10000 + minor * 100 +
 * patch` (Android 0.2.3 = 203, Simline for Mac 0.1.0 = 100).
 */
export const PlatformVersionPolicy = Schema.Struct({
  /** The newest release. */
  latestVersionCode: VersionCode,
  /** Below this the app shows "Update available" (soft prompt). Usually equal to latest. */
  recommendedVersionCode: VersionCode,
  /** Below this the server refuses the app (`updateRequired`, close 4003). 0 = no minimum. */
  minSupportedVersionCode: VersionCode,
  /** Android: the app's download page. Simline for Mac: the iPhone guide (simline.dev/docs/guides/iphone/). */
  updateUrl: Schema.String,
  /** Android: the APK page for phones without Play. */
  fallbackUrl: Schema.optionalKey(Schema.String),
  /** Simline for Mac: the update command. */
  updateCommand: Schema.optionalKey(Schema.String),
  /** Optional words shown with the update prompt (e.g. why a version was retired). */
  message: Schema.optionalKey(Schema.String)
})
export type PlatformVersionPolicy = typeof PlatformVersionPolicy.Type

/** `GET /v1/app/version` (and `app` in `GET /health`): the policy for every platform. */
export const AppVersionPolicy = Schema.Struct({ android: PlatformVersionPolicy, macos: PlatformVersionPolicy })
export type AppVersionPolicy = typeof AppVersionPolicy.Type

/**
 * Where an app version stands against a policy. `update_required`: below the minimum (refused).
 * `update_available`: below the recommended version (soft prompt). `current`: neither.
 */
export const UpdateStatus = Schema.Literals(["current", "update_available", "update_required"])
export type UpdateStatus = typeof UpdateStatus.Type

export const updateStatusOf = (policy: PlatformVersionPolicy, appVersionCode: number): UpdateStatus =>
  appVersionCode < policy.minSupportedVersionCode
    ? "update_required"
    : appVersionCode < policy.recommendedVersionCode
      ? "update_available"
      : "current"

/** 203 → "0.2.3" (the scheme both apps use for their version codes). */
export const versionNameOf = (code: number): string =>
  `${Math.floor(code / 10_000)}.${Math.floor(code / 100) % 100}.${code % 100}`

/** The `updateRequired` frame for an app refused by `policy`. */
export const updateRequiredFrame = (policy: PlatformVersionPolicy): UpdateRequiredFrame => ({
  type: "updateRequired",
  minVersionCode: Math.max(1, policy.minSupportedVersionCode),
  latestVersionCode: Math.max(1, policy.latestVersionCode, policy.minSupportedVersionCode),
  updateUrl: policy.updateUrl,
  ...(policy.fallbackUrl === undefined ? {} : { fallbackUrl: policy.fallbackUrl }),
  ...(policy.updateCommand === undefined ? {} : { updateCommand: policy.updateCommand }),
  ...(policy.message === undefined ? {} : { message: policy.message })
})

// ── Pairing (HTTP) ───────────────────────────────────────────────────────────

export const PairingCode = Schema.String.pipe(Schema.check(Schema.isPattern(/^[A-HJ-NP-Z2-9]{6}$/)))

/**
 * The device in a pairing claim. Android: `manufacturer`/`model` from `Build`, `androidVersion`
 * required. Simline for Mac: `platform: "macos"`, `manufacturer: "Apple"`, `model` e.g.
 * "MacBook Air", `osVersion` e.g. "15.1"; `androidVersion` may be omitted.
 */
export const PairingDevice = Schema.Struct({
  model: Schema.String,
  manufacturer: Schema.String,
  /** Required unless `platform` is `macos`. */
  androidVersion: Schema.optionalKey(Schema.String),
  appVersion: Schema.String,
  appVersionCode: PositiveInt,
  fcmToken: Schema.optionalKey(Schema.String),
  /** Omitted = `android`. */
  platform: Schema.optionalKey(DevicePlatform),
  /** The OS version, e.g. "15.1" for macOS (Android keeps sending `androidVersion`). */
  osVersion: Schema.optionalKey(Schema.String)
}).pipe(
  Schema.check(
    Schema.makeFilter((d: { readonly platform?: DevicePlatform; readonly androidVersion?: string }) =>
      (d.platform ?? "android") === "android" && d.androidVersion === undefined
        ? "androidVersion is required for an Android device"
        : undefined
    )
  )
)
export type PairingDevice = typeof PairingDevice.Type

export const PairingClaimRequest = Schema.Struct({
  code: PairingCode,
  device: PairingDevice
})

export const PairingClaimResponse = Schema.Struct({
  deviceId: Schema.String,
  deviceToken: Schema.String,
  workspaceName: Schema.String,
  deviceName: Schema.String
})

/**
 * The pairing QR code / deep link of a self-hosted server (Simline Community), which carries the
 * server's origin so the app knows where to pair: `simline://pair?code=KQ74XM&server=https%3A%2F%2Fsms.example.com`.
 * The hosted service keeps `https://simline.dev/pair/{code}` (its server is built into the app).
 * See docs/protocol.md "Pairing".
 */
export const PAIRING_LINK_SCHEME = "simline"

/** WHATWG URL, present in Workers, browsers and Node; typed here because this package has no DOM lib. */
interface ParsedUrl {
  readonly protocol: string
  readonly username: string
  readonly password: string
  readonly hostname: string
  readonly origin: string
}
const parseUrl = (raw: string): ParsedUrl | undefined => {
  const Url = (globalThis as unknown as { readonly URL: new (input: string) => ParsedUrl }).URL
  try {
    return new Url(raw)
  } catch {
    return undefined
  }
}

/** The query of `a=1&b=2` as a map (first value wins); `+` is a space, like a form. */
const queryParams = (query: string): ReadonlyMap<string, string> => {
  const out = new Map<string, string>()
  for (const part of query.split("&")) {
    if (part === "") continue
    const eq = part.indexOf("=")
    const decode = (s: string) => {
      try {
        return decodeURIComponent(s.replace(/\+/g, " "))
      } catch {
        return ""
      }
    }
    const key = decode(eq < 0 ? part : part.slice(0, eq))
    if (!out.has(key)) out.set(key, eq < 0 ? "" : decode(part.slice(eq + 1)))
  }
  return out
}

/** What a pairing QR code or link says: the code, and the server when the link names one. */
export interface PairingTarget {
  readonly code: string
  readonly server?: string
}

const PAIRING_CODE_SHAPE = /^[A-Z0-9]{6}$/
const normalizeCode = (raw: string): string | undefined => {
  const code = raw.toUpperCase().replace(/[-\s]/g, "")
  return PAIRING_CODE_SHAPE.test(code) ? code : undefined
}

/** An http(s) origin without credentials, or undefined. Whether plain http is OK is the app's call. */
const serverOrigin = (raw: string): string | undefined => {
  const url = parseUrl(raw)
  if (url === undefined || (url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || !url.hostname) return undefined
  return url.origin
}

/** `simline://pair?code=…&server=…` for `code` on the server at `server` (only its origin is kept). */
export const pairingLink = (code: string, server: string): string => {
  const origin = serverOrigin(server)
  if (origin === undefined) throw new Error(`not an http(s) server URL: ${server}`)
  return `${PAIRING_LINK_SCHEME}://pair?code=${encodeURIComponent(code)}&server=${encodeURIComponent(origin)}`
}

/**
 * Reads a scanned QR value or deep link: `simline://pair?code=…&server=…` (code and server),
 * `https://simline.dev/pair/{code}` (code only) or a bare code. Undefined when it is none of these
 * (or the server is not an http(s) origin). The Android app mirrors this in `link/PairingLink.kt`.
 */
export const parsePairingLink = (value: string): PairingTarget | undefined => {
  const text = value.trim()
  if (/^simline:/i.test(text)) {
    const match = /^simline:\/\/pair\/?\?(.*)$/i.exec(text)
    if (!match) return undefined
    const params = queryParams(match[1] ?? "")
    const code = normalizeCode(params.get("code") ?? "")
    if (code === undefined) return undefined
    const rawServer = params.get("server")
    if (rawServer === undefined || rawServer === "") return { code }
    const server = serverOrigin(rawServer)
    return server === undefined ? undefined : { code, server }
  }
  const hosted = /^https:\/\/(www\.)?simline\.dev\/pair\/([A-Za-z0-9-]+)\/?(\?.*)?$/.exec(text)
  if (hosted) {
    const code = normalizeCode(hosted[2] ?? "")
    return code === undefined ? undefined : { code }
  }
  const code = normalizeCode(text)
  return code === undefined ? undefined : { code }
}

// ── Codecs ───────────────────────────────────────────────────────────────────

/** Decode one WebSocket text frame from the phone. Throws on invalid input. */
export const decodeDeviceFrame = Schema.decodeUnknownSync(Schema.fromJsonString(DeviceFrame))
export const decodeServerFrame = Schema.decodeUnknownSync(Schema.fromJsonString(ServerFrame))
export const encodeServerFrame = (frame: ServerFrame): string => JSON.stringify(frame)
