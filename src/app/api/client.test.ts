import { afterEach, describe, expect, it, vi } from "vitest"
import { api, ApiError } from "./client"

const respond = (body: unknown, status = 200) =>
  vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }))

const failureOf = async (promise: Promise<unknown>): Promise<ApiError> => {
  try {
    await promise
  } catch (error) {
    if (error instanceof ApiError) return error
    throw error
  }
  throw new Error("expected the call to fail")
}

afterEach(() => vi.unstubAllGlobals())

describe("api client", () => {
  it("decodes /me and sends the session cookie", async () => {
    const fetchMock = respond({
      user: { id: "usr_1", email: "maya@example.com", name: "Maya Okafor" },
      workspaces: [{ id: "ws_1", name: "Maya's workspace", role: "owner" }]
    })
    vi.stubGlobal("fetch", fetchMock)
    const me = await api.me()
    expect(me.user.name).toBe("Maya Okafor")
    expect(me.workspaces[0]?.role).toBe("owner")
    const [url, init] = fetchMock.mock.calls[0] ?? []
    expect(String(url)).toMatch(/\/v1\/auth\/me$/)
    expect(init?.credentials).toBe("include")
  })

  it("decodes devices and pairing codes", async () => {
    vi.stubGlobal(
      "fetch",
      respond({
        devices: [
          {
            id: "dev_1",
            workspaceId: "ws_1",
            name: "Front desk",
            model: "Pixel 8",
            manufacturer: "Google",
            androidVersion: "15",
            appVersion: "0.1.0",
            appVersionCode: 1,
            createdAt: 1_790_000_000_000,
            revokedAt: null,
            connected: true,
            lastSeenAt: 1_790_000_100_000,
            battery: { level: 71, charging: false },
            sims: []
          }
        ]
      })
    )
    const devices = await api.devices("ws_1")
    expect(devices.map((d) => d.name)).toEqual(["Front desk"])

    const code = { code: "KQ74XM", workspaceId: "ws_1", expiresAt: "2026-11-27T12:05:00.000Z", qrPayload: "https://simline.dev/pair/KQ74XM" }
    const fetchMock = respond(code, 201)
    vi.stubGlobal("fetch", fetchMock)
    expect(await api.createPairingCode("ws_1")).toEqual(code)
    const init = fetchMock.mock.calls[0]?.[1]
    expect(init?.method).toBe("POST")
    expect(JSON.parse(String(init?.body))).toEqual({ workspaceId: "ws_1" })
  })

  it("rejects a response that doesn't match the contract", async () => {
    vi.stubGlobal("fetch", respond({ user: { id: "usr_1" }, workspaces: [] }))
    const error = await failureOf(api.me())
    expect(error.code).toBe("invalid_response")
  })

  it("maps API error bodies, including not_configured", async () => {
    vi.stubGlobal("fetch", respond({ error: "not_configured", message: "Server is not configured for this action" }, 500))
    const error = await failureOf(api.emailSignIn("maya@example.com", "token"))
    expect(error).toMatchObject({ status: 500, code: "not_configured" })

    vi.stubGlobal("fetch", respond({ error: "unauthorized", message: "Sign in or provide a valid token" }, 401))
    expect(await failureOf(api.me())).toMatchObject({ status: 401, code: "unauthorized" })
  })

  it("falls back to the status when the error body isn't JSON", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => new Response("<html>bad gateway</html>", { status: 502 })))
    expect(await failureOf(api.devices("ws_1"))).toMatchObject({ status: 502, code: "http_502" })
  })

  it("reports network failures", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () => {
        throw new TypeError("Failed to fetch")
      })
    )
    expect(await failureOf(api.me())).toMatchObject({ status: 0, code: "network" })
  })

  it("treats an OAuth start redirect as ready and an error body as a failure", async () => {
    const redirect = Object.assign(new Response(null, { status: 200 }), {})
    Object.defineProperty(redirect, "type", { value: "opaqueredirect" })
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => redirect))
    await expect(api.checkOAuth("google")).resolves.toBeUndefined()

    vi.stubGlobal("fetch", respond({ error: "not_configured", message: "Server is not configured for this action" }, 500))
    expect(await failureOf(api.checkOAuth("github"))).toMatchObject({ code: "not_configured" })
  })
})
