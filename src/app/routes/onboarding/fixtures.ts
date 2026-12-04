/** A scripted API for the onboarding and email-preferences tests. */
import type { Device } from "../../api/schemas"
import { frontDesk, message } from "../messages/fixtures"
import type { OnboardingSteps, Preferences } from "./api"

export interface Call {
  readonly method: string
  readonly path: string
  readonly body: unknown
}

export const NO_STEPS: OnboardingSteps = { app: false, phone: false, testText: false, apiKey: false, agent: false, telegram: false, teammate: false }

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })

export const createFakeApi = (
  opts: {
    readonly steps?: Partial<OnboardingSteps>
    readonly dismissedAt?: string | null
    readonly devices?: ReadonlyArray<Device>
    readonly preferences?: Partial<Preferences>
  } = {}
) => {
  const state = {
    steps: { ...NO_STEPS, ...opts.steps },
    dismissedAt: opts.dismissedAt ?? null,
    devices: opts.devices ?? (opts.steps?.phone ? [frontDesk] : []),
    preferences: { onboarding: true, phoneAlerts: true, usage: true, weeklySummary: false, ...opts.preferences } as Preferences,
    /** Status the test text reports on each poll, in order (the last one repeats). */
    statuses: ["delivered"] as Array<"dispatched" | "sent" | "delivered">,
    polls: 0
  }
  const calls: Array<Call> = []
  const sent = message({ id: "msg_test", contact: "+12125550142", body: "Hello from Simline", status: "queued", deliveredAt: null, sentAt: null })

  const handle = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, "http://localhost")
    const method = init?.method ?? "GET"
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined
    calls.push({ method, path: url.pathname, body })
    const complete = state.steps.phone && state.steps.testText
    switch (`${method} ${url.pathname}`) {
      case "GET /v1/onboarding":
        return json({ workspaceId: url.searchParams.get("workspaceId"), steps: state.steps, complete, dismissedAt: state.dismissedAt })
      case "POST /v1/onboarding/dismiss":
        state.dismissedAt = "2026-11-28T10:00:00.000Z"
        return new Response(null, { status: 204 })
      case "POST /v1/onboarding/reopen":
        state.dismissedAt = null
        return new Response(null, { status: 204 })
      case "GET /v1/notifications/preferences":
        return json({ email: "maya@example.com", preferences: state.preferences })
      case "PATCH /v1/notifications/preferences":
        state.preferences = { ...state.preferences, ...(body as Partial<Preferences>) }
        return json({ email: "maya@example.com", preferences: state.preferences })
      case "GET /v1/workspaces/ws_1/devices":
        return json({ devices: state.devices })
      case "POST /v1/messages":
        return json({ ...sent, contact: (body as { to: string }).to }, 202)
      case "GET /v1/messages/msg_test": {
        const status = state.statuses[Math.min(state.polls++, state.statuses.length - 1)] ?? "delivered"
        if (status === "delivered") state.steps = { ...state.steps, testText: true }
        return json({ ...sent, status, finalStatus: status === "delivered", events: [] })
      }
      default:
        return json({ error: "not_found", message: `${method} ${url.pathname}` }, 404)
    }
  }
  return { state, calls, handle }
}
