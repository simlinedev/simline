import { MAX_BODY_LENGTH } from "../../protocol/index.js"
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from "../messages/model.js"
import { webhookPaths, webhookSchemas } from "../webhooks/openapi.js"

/**
 * Hand-written OpenAPI 3.1 document for REST API v1, served at `GET /v1/openapi.json`.
 * `openapi.test.ts` checks it lists exactly the routes in `router.ts`.
 */

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` })
const nullable = (type: string) => ({ type: [type, "null"] })
const errorResponse = (description: string) => ({
  description,
  content: { "application/json": { schema: ref("Error") } }
})
const ok = (description: string, schema: object) => ({ description, content: { "application/json": { schema } } })

const workspaceParam = {
  name: "workspaceId",
  in: "query",
  required: false,
  description: "Session (dashboard) callers only: the workspace to act in. Defaults to the first one.",
  schema: { type: "string" }
}
const cursorParams = [
  { name: "cursor", in: "query", required: false, schema: { type: "string" }, description: "`nextCursor` from the previous page." },
  {
    name: "limit",
    in: "query",
    required: false,
    schema: { type: "integer", minimum: 1, maximum: MAX_PAGE_SIZE, default: DEFAULT_PAGE_SIZE }
  }
]
const contactParam = {
  name: "contact",
  in: "path",
  required: true,
  description: "E.164 number or alphanumeric sender, URL-encoded.",
  schema: { type: "string" }
}

const common = {
  "401": errorResponse("Missing or invalid API key / session"),
  "403": errorResponse("API key lacks the required scope"),
  "500": errorResponse("Internal error")
}

const messageSchema = {
  type: "object",
  required: ["id", "direction", "status", "finalStatus", "channel", "contact", "body", "attempt", "createdAt", "updatedAt"],
  properties: {
    id: { type: "string", pattern: "^msg_[A-Za-z0-9]+$" },
    direction: { enum: ["outbound", "inbound"] },
    status: { enum: ["queued", "dispatched", "accepted", "sent", "delivered", "failed", "received"] },
    finalStatus: {
      type: "boolean",
      description:
        "True once `status` will not change: delivered, failed, received, or sent from a device without delivery reports (an iPhone through Simline for Mac). Stop polling or waiting for webhooks when it is true."
    },
    channel: {
      enum: ["sms", "imessage", "sms_or_imessage"],
      description: "Outbound: the channel asked for (narrowed to what the device can do). Inbound: what the text arrived as."
    },
    contact: { type: "string", description: "The other party: E.164, or an alphanumeric sender for inbound." },
    body: { type: "string" },
    deviceId: nullable("string"),
    simSlot: nullable("integer"),
    parts: nullable("integer"),
    attempt: { type: "integer" },
    errorCode: nullable("string"),
    idempotencyKey: nullable("string"),
    apiKeyId: nullable("string"),
    userId: nullable("string"),
    agentId: nullable("string"),
    createdAt: { type: "string", format: "date-time" },
    updatedAt: { type: "string", format: "date-time" },
    sentAt: { type: ["string", "null"], format: "date-time" },
    deliveredAt: { type: ["string", "null"], format: "date-time" },
    readAt: { type: ["string", "null"], format: "date-time" }
  }
}

export const openApiSpec = (serverUrl: string) => ({
  openapi: "3.1.0",
  info: {
    title: "Simline API",
    version: "1.0.0",
    description:
      "Send and receive SMS through your own Android phones. Authenticate with `Authorization: Bearer sl_live_…` (create keys in the dashboard)."
  },
  servers: [{ url: serverUrl }],
  security: [{ apiKey: [] }],
  components: {
    securitySchemes: {
      apiKey: { type: "http", scheme: "bearer", description: "API key `sl_live_…` with scopes `send` and/or `read`." },
      session: { type: "apiKey", in: "cookie", name: "simline_session", description: "Dashboard session." }
    },
    schemas: {
      Error: {
        type: "object",
        required: ["error", "message"],
        properties: { error: { type: "string" }, message: { type: "string" } }
      },
      ApiKey: {
        type: "object",
        required: ["id", "workspaceId", "name", "prefix", "scopes", "createdAt"],
        properties: {
          id: { type: "string" },
          workspaceId: { type: "string" },
          name: { type: "string" },
          prefix: { type: "string", description: "First characters of the key, for recognising it." },
          scopes: { type: "array", items: { enum: ["send", "read"] } },
          createdBy: nullable("string"),
          createdAt: { type: "string", format: "date-time" },
          lastUsedAt: { type: ["string", "null"], format: "date-time" }
        }
      },
      Message: messageSchema,
      TimelineEntry: {
        type: "object",
        required: ["state", "attempt", "at"],
        properties: {
          state: { type: "string" },
          attempt: { type: "integer" },
          at: { type: "string", format: "date-time" },
          errorCode: { type: "string" },
          parts: { type: "integer" }
        }
      },
      Conversation: {
        type: "object",
        required: ["contact", "unreadCount", "lastMessageAt", "lastMessage"],
        properties: {
          contact: { type: "string" },
          unreadCount: { type: "integer" },
          lastMessageAt: { type: "string", format: "date-time" },
          lastMessage: ref("Message"),
          lastDeviceId: nullable("string"),
          lastSimSlot: nullable("integer")
        }
      },
      From: {
        description:
          '"auto" (least-busy connected phone, default SIM), a device id (`dev_…`), a SIM id (`sim_…`), the SIM\'s phone number, or `{ deviceId, simSlot }`.',
        oneOf: [
          { type: "string" },
          {
            type: "object",
            required: ["deviceId", "simSlot"],
            properties: { deviceId: { type: "string" }, simSlot: { type: "integer", minimum: 0, maximum: 7 } }
          }
        ]
      },
      Sim: {
        type: "object",
        required: ["id", "deviceId", "slot", "carrier", "isDefaultSender", "sendingEnabled", "present"],
        properties: {
          id: { type: "string", description: "`sim_…`: pass it as `from` to send from this SIM." },
          deviceId: { type: "string" },
          slot: { type: "integer", description: "SIM slot, from 0." },
          carrier: { type: "string" },
          label: nullable("string"),
          phoneNumber: { type: ["string", "null"], description: "E.164, as typed in the dashboard (phones can't read their own number)." },
          isDefaultSender: { type: "boolean", description: "Used when `from` names the device or is `auto`." },
          sendingEnabled: { type: "boolean" },
          present: { type: "boolean", description: "In the phone at its last check-in." },
          isSystemDefault: { type: "boolean" },
          firstSeenAt: { type: "integer", description: "Epoch milliseconds." },
          lastSeenAt: { type: "integer", description: "Epoch milliseconds." }
        }
      },
      Device: {
        type: "object",
        required: ["id", "name", "platform", "capabilities", "connected", "presence", "sims"],
        properties: {
          id: { type: "string", description: "`dev_…`: pass it as `from` to send from this phone's default SIM." },
          workspaceId: { type: "string" },
          name: { type: "string" },
          model: { type: "string" },
          manufacturer: { type: "string" },
          platform: { enum: ["android", "macos"], description: "`macos`: an iPhone through Simline for Mac." },
          androidVersion: nullable("string"),
          osVersion: nullable("string"),
          capabilities: {
            type: "object",
            properties: {
              deliveryReports: { type: "boolean" },
              channels: { type: "array", items: { enum: ["sms", "imessage"] } }
            }
          },
          appVersion: { type: "string" },
          appVersionCode: { type: "integer" },
          createdAt: { type: "integer", description: "Epoch milliseconds." },
          connected: { type: "boolean", description: "Has a live connection right now." },
          presence: {
            enum: ["connected", "asleep", "unreachable", "update_required", "unpaired"],
            description: "`asleep` phones wake when a text is sent to them."
          },
          updateStatus: { enum: ["current", "update_available", "update_required"] },
          lastSeenAt: { type: ["integer", "null"], description: "Epoch milliseconds." },
          battery: {
            type: ["object", "null"],
            properties: { level: { type: "integer", minimum: 0, maximum: 100 }, charging: { type: "boolean" } }
          },
          sims: { type: "array", items: ref("Sim") }
        }
      },
      ...webhookSchemas
    }
  },
  paths: {
    "/v1/keys": {
      post: {
        summary: "Create an API key (session only). The key is returned once.",
        security: [{ session: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["name"],
                properties: {
                  name: { type: "string", minLength: 1, maxLength: 100 },
                  scopes: { type: "array", items: { enum: ["send", "read"] }, default: ["send", "read"] },
                  workspaceId: { type: "string" }
                }
              }
            }
          }
        },
        responses: {
          "201": ok("Created", { allOf: [ref("ApiKey"), { type: "object", required: ["key"], properties: { key: { type: "string" } } }] }),
          "400": errorResponse("Invalid body"),
          "404": errorResponse("Workspace not found"),
          ...common
        }
      },
      get: {
        summary: "List live API keys (session only).",
        security: [{ session: [] }],
        parameters: [workspaceParam],
        responses: { "200": ok("Keys", { type: "object", properties: { keys: { type: "array", items: ref("ApiKey") } } }), ...common }
      }
    },
    "/v1/keys/{id}": {
      delete: {
        summary: "Revoke an API key (session only).",
        security: [{ session: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: { "204": { description: "Revoked" }, "404": errorResponse("Key not found"), ...common }
      }
    },
    "/v1/messages": {
      post: {
        summary: "Send an SMS (scope `send`).",
        parameters: [
          {
            name: "Idempotency-Key",
            in: "header",
            required: false,
            schema: { type: "string", maxLength: 255 },
            description: "Same as the body field. The same key within 24 h returns the original message (200)."
          },
          workspaceParam
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["to", "body"],
                properties: {
                  to: { type: "string", pattern: "^\\+[1-9]\\d{6,14}$", description: "E.164" },
                  body: { type: "string", minLength: 1, maxLength: MAX_BODY_LENGTH },
                  from: ref("From"),
                  idempotencyKey: { type: "string", minLength: 1, maxLength: 255 },
                  channel: {
                    enum: ["sms", "imessage", "sms_or_imessage"],
                    default: "sms",
                    description:
                      "`imessage` and `sms_or_imessage` need an iPhone connected through Simline for Mac (400 if `from` names a device that can't; `auto` picks one that can). `sms_or_imessage` sends by SMS first and uses iMessage only if the SMS fails; on an Android phone it is plain SMS."
                  }
                }
              }
            }
          }
        },
        responses: {
          "202": ok("Queued and handed to the phone's session", ref("Message")),
          "200": ok("Idempotent replay: the original message", ref("Message")),
          "400": errorResponse("Invalid body or sender"),
          "409": errorResponse("No phone can send (`no_device`), `from` names a device whose app must be updated first (`device_update_required`), or the contact texted STOP and opted out (`contact_opted_out`; they opt back in by texting START)"),
          "429": errorResponse(
            "Daily send limit reached (`usage_limit`), or a new workspace's daily ramp (`ramp_limit`, with `limit`, `used`, `liftsAt`, `nextLimit`, `nextStepAt`, `graduatesAt` and `Retry-After`; replies to contacts who texted first are never refused by it)"
          ),
          "503": errorResponse("The phone's session could not take the message (`dispatch_failed`)"),
          ...common,
          "403": errorResponse(
            "API key lacks the required scope (`forbidden`)."
          )
        }
      },
      get: {
        summary: "List messages, newest first (scope `read`).",
        parameters: [
          { name: "contact", in: "query", required: false, schema: { type: "string" } },
          { name: "status", in: "query", required: false, schema: messageSchema.properties.status },
          { name: "deviceId", in: "query", required: false, schema: { type: "string" } },
          { name: "direction", in: "query", required: false, schema: messageSchema.properties.direction },
          ...cursorParams,
          workspaceParam
        ],
        responses: {
          "200": ok("A page of messages", {
            type: "object",
            properties: { messages: { type: "array", items: ref("Message") }, nextCursor: nullable("string") }
          }),
          "400": errorResponse("Invalid filter or cursor"),
          ...common
        }
      }
    },
    "/v1/messages/{id}": {
      get: {
        summary: "Get a message with its status timeline (scope `read`).",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }, workspaceParam],
        responses: {
          "200": ok("The message", {
            allOf: [ref("Message"), { type: "object", properties: { events: { type: "array", items: ref("TimelineEntry") } } }]
          }),
          "404": errorResponse("Not found"),
          ...common
        }
      }
    },
    "/v1/conversations": {
      get: {
        summary: "One row per contact, most recent first (scope `read`).",
        parameters: [...cursorParams, workspaceParam],
        responses: {
          "200": ok("A page of conversations", {
            type: "object",
            properties: { conversations: { type: "array", items: ref("Conversation") }, nextCursor: nullable("string") }
          }),
          ...common
        }
      }
    },
    "/v1/conversations/{contact}": {
      get: {
        summary: "A thread with one contact, newest first (scope `read`).",
        parameters: [contactParam, ...cursorParams, workspaceParam],
        responses: {
          "200": ok("The thread", {
            type: "object",
            properties: {
              conversation: ref("Conversation"),
              messages: { type: "array", items: ref("Message") },
              nextCursor: nullable("string")
            }
          }),
          "404": errorResponse("No messages with this contact"),
          ...common
        }
      }
    },
    "/v1/conversations/{contact}/read": {
      post: {
        summary: "Mark every inbound message from this contact read (scope `read`).",
        parameters: [contactParam, workspaceParam],
        responses: { "204": { description: "Marked read" }, "404": errorResponse("No messages with this contact"), ...common }
      }
    },
    "/v1/devices": {
      get: {
        summary: "List the workspace's paired phones with presence and SIMs (scope `read`).",
        parameters: [workspaceParam],
        responses: {
          "200": ok("Devices, oldest pairing first", { type: "object", properties: { devices: { type: "array", items: ref("Device") } } }),
          ...common
        }
      }
    },
    "/v1/openapi.json": {
      get: {
        summary: "This document.",
        security: [],
        responses: { "200": { description: "OpenAPI 3.1 document", content: { "application/json": {} } } }
      }
    },
    ...webhookPaths
  }
})
