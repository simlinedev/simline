import { ALL_EVENT_TYPES, MAX_ATTEMPTS } from "./model.js"

/** OpenAPI fragments for `/v1/webhooks*` and `/v1/webhook-deliveries/*`, merged by `http/openapi.ts`. */

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` })
const nullable = (type: string) => ({ type: [type, "null"] })
const dateTime = { type: "string", format: "date-time" }
const nullableDateTime = { type: ["string", "null"], format: "date-time" }
const errorResponse = (description: string) => ({ description, content: { "application/json": { schema: ref("Error") } } })
const ok = (description: string, schema: object) => ({ description, content: { "application/json": { schema } } })
const idParam = { name: "id", in: "path", required: true, schema: { type: "string" } }
const workspaceParam = {
  name: "workspaceId",
  in: "query",
  required: false,
  description: "Session (dashboard) callers only: the workspace to act in. Defaults to the first one.",
  schema: { type: "string" }
}
const common = {
  "401": errorResponse("Missing or invalid API key / session"),
  "403": errorResponse("API key lacks the `read` + `send` scopes"),
  "404": errorResponse("Webhook or delivery not found"),
  "500": errorResponse("Internal error")
}
const eventTypes = { type: "array", items: { enum: ALL_EVENT_TYPES }, minItems: 1 }
const secretResponse = (description: string, extra: Record<string, object> = {}) =>
  ok(description, {
    allOf: [
      ref("Webhook"),
      {
        type: "object",
        required: ["secret"],
        properties: { secret: { type: "string", description: "`whsec_…`, shown once. Verify `Simline-Signature` with it." }, ...extra }
      }
    ]
  })

export const webhookSchemas = {
  Webhook: {
    type: "object",
    required: ["id", "workspaceId", "url", "events", "enabled", "secretPrefix", "createdAt", "updatedAt"],
    properties: {
      id: { type: "string", pattern: "^whe_" },
      workspaceId: { type: "string" },
      url: { type: "string", format: "uri" },
      description: nullable("string"),
      events: { type: "array", items: { enum: ALL_EVENT_TYPES } },
      deviceIds: { type: ["array", "null"], items: { type: "string" }, description: "null = every device" },
      enabled: { type: "boolean" },
      disabledReason: { type: ["string", "null"], description: "`failing`: auto-disabled after 3 days of failed deliveries" },
      failingSince: nullableDateTime,
      secretPrefix: { type: "string" },
      createdAt: dateTime,
      updatedAt: dateTime
    }
  },
  WebhookDelivery: {
    type: "object",
    required: ["id", "endpointId", "eventId", "eventType", "status", "attempts", "createdAt"],
    properties: {
      id: { type: "string", pattern: "^whd_" },
      endpointId: { type: "string" },
      eventId: { type: "string", pattern: "^evt_", description: "Stable across retries and replays: dedupe on it." },
      eventType: { type: "string" },
      replayOf: nullable("string"),
      status: { enum: ["pending", "succeeded", "failed"], description: `\`failed\`: dead-lettered after ${MAX_ATTEMPTS} attempts` },
      attempts: { type: "integer" },
      nextAttemptAt: nullableDateTime,
      lastStatusCode: nullable("integer"),
      lastError: nullable("string"),
      createdAt: dateTime,
      completedAt: nullableDateTime
    }
  },
  WebhookAttempt: {
    type: "object",
    required: ["id", "deliveryId", "eventId", "eventType", "attempt", "ok", "latencyMs", "at"],
    properties: {
      id: { type: "integer" },
      deliveryId: { type: "string" },
      eventId: { type: "string" },
      eventType: { type: "string" },
      attempt: { type: "integer" },
      ok: { type: "boolean" },
      statusCode: nullable("integer"),
      error: { type: ["string", "null"], description: "timeout | network | redirect | blocked_url | endpoint_disabled" },
      latencyMs: { type: "integer" },
      responseSnippet: { type: ["string", "null"], description: "First 500 characters of the response body" },
      at: dateTime
    }
  },
  WebhookEvent: {
    type: "object",
    description:
      "What Simline POSTs. Headers: `Simline-Signature: t=…,v1=…` (HMAC-SHA256 of `t + \".\" + body`), `Simline-Event-Id`, `Simline-Event-Type`, `Simline-Delivery-Id`, `Simline-Attempt`.",
    required: ["id", "type", "createdAt", "data"],
    properties: {
      id: { type: "string", pattern: "^evt_" },
      type: { type: "string" },
      createdAt: dateTime,
      data: { description: "message.*: the Message; device.*: `{ deviceId, name, status, presence, at }` (presence: connected, unreachable, update_required (the app is below the minimum supported version) or unpaired)" }
    }
  }
}

export const webhookPaths = {
  "/v1/webhooks": {
    post: {
      summary: "Create a webhook endpoint (session, or a key with `read` + `send`). The secret is returned once.",
      parameters: [workspaceParam],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["url"],
              properties: {
                url: { type: "string", description: "https only; no IP addresses or private hosts" },
                events: { ...eventTypes, default: ALL_EVENT_TYPES },
                deviceIds: { type: ["array", "null"], items: { type: "string" }, description: "Only events from these devices" },
                description: nullable("string"),
                enabled: { type: "boolean", default: true }
              }
            }
          }
        }
      },
      responses: { "201": secretResponse("Created"), "400": errorResponse("Invalid body or URL"), ...common }
    },
    get: {
      summary: "List webhook endpoints.",
      parameters: [workspaceParam],
      responses: { "200": ok("Endpoints", { type: "object", properties: { webhooks: { type: "array", items: ref("Webhook") } } }), ...common }
    }
  },
  "/v1/webhooks/{id}": {
    get: { summary: "Get a webhook endpoint.", parameters: [idParam, workspaceParam], responses: { "200": ok("The endpoint", ref("Webhook")), ...common } },
    patch: {
      summary: "Update a webhook endpoint. Re-enabling clears the auto-disable state.",
      parameters: [idParam, workspaceParam],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                url: { type: "string" },
                events: eventTypes,
                deviceIds: { type: ["array", "null"], items: { type: "string" } },
                description: nullable("string"),
                enabled: { type: "boolean" }
              }
            }
          }
        }
      },
      responses: { "200": ok("Updated", ref("Webhook")), "400": errorResponse("Invalid body or URL"), ...common }
    },
    delete: { summary: "Delete a webhook endpoint and its delivery log.", parameters: [idParam, workspaceParam], responses: { "204": { description: "Deleted" }, ...common } }
  },
  "/v1/webhooks/{id}/rotate-secret": {
    post: {
      summary: "Rotate the signing secret. The old one keeps signing (a second `v1=`) for `graceSeconds` (default 24 h).",
      parameters: [idParam, workspaceParam],
      requestBody: {
        required: false,
        content: { "application/json": { schema: { type: "object", properties: { graceSeconds: { type: "integer", minimum: 0, maximum: 604800 } } } } }
      },
      responses: { "200": secretResponse("Rotated", { previousSecretExpiresAt: nullableDateTime }), ...common }
    }
  },
  "/v1/webhooks/{id}/test": {
    post: {
      summary: "Send a `webhook.test` event now (one attempt, no retries) and return the result.",
      parameters: [idParam, workspaceParam],
      responses: {
        "200": ok("The test delivery and its attempt", {
          type: "object",
          properties: { delivery: ref("WebhookDelivery"), attempt: { oneOf: [ref("WebhookAttempt"), { type: "null" }] } }
        }),
        ...common
      }
    }
  },
  "/v1/webhooks/{id}/deliveries": {
    get: {
      summary: "The endpoint's last 100 deliveries, newest first.",
      parameters: [idParam, workspaceParam],
      responses: { "200": ok("Deliveries", { type: "object", properties: { deliveries: { type: "array", items: ref("WebhookDelivery") } } }), ...common }
    }
  },
  "/v1/webhooks/{id}/attempts": {
    get: {
      summary: "Delivery log: the endpoint's last 100 attempts, newest first.",
      parameters: [idParam, workspaceParam],
      responses: { "200": ok("Attempts", { type: "object", properties: { attempts: { type: "array", items: ref("WebhookAttempt") } } }), ...common }
    }
  },
  "/v1/webhook-deliveries/{id}": {
    get: {
      summary: "A delivery with its payload and attempts.",
      parameters: [idParam, workspaceParam],
      responses: {
        "200": ok("The delivery", {
          allOf: [
            ref("WebhookDelivery"),
            {
              type: "object",
              properties: { payload: { oneOf: [ref("WebhookEvent"), { type: "null" }] }, attempts: { type: "array", items: ref("WebhookAttempt") } }
            }
          ]
        }),
        ...common
      }
    }
  },
  "/v1/webhook-deliveries/{id}/replay": {
    post: {
      summary: "Deliver the same event (same `evt_` id) again as a new delivery.",
      parameters: [idParam, workspaceParam],
      responses: { "202": ok("The new delivery", ref("WebhookDelivery")), "400": errorResponse("The webhook is disabled"), ...common }
    }
  }
}
