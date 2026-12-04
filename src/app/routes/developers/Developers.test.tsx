import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, describe, expect, it, vi } from "vitest"
import { WorkspaceProvider } from "../../lib/workspace"
import { Developers } from "./Developers"
import { createFakeApi } from "./fixtures"

const KEY_SECRET = "sl_live_test_key"
const HOOK_SECRET = "whsec_test_new"

const setup = (opts: Parameters<typeof createFakeApi>[0] = {}) => {
  const api = createFakeApi(opts)
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(api.handle))
  // After userEvent.setup(), which installs its own clipboard stub.
  const user = userEvent.setup()
  const writeText = vi.fn(async () => {})
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true })
  const router = createMemoryRouter([{ path: "/developers", element: <Developers /> }, { path: "/devices", element: <p>Devices</p> }], {
    initialEntries: ["/developers"]
  })
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  render(
    <QueryClientProvider client={queryClient}>
      <WorkspaceProvider
        user={{ id: "usr_1", email: "maya@example.com", name: "Maya Okafor" }}
        workspaces={[{ id: "ws_1", name: "Maya's workspace", role: "owner" }]}
      >
        <RouterProvider router={router} />
      </WorkspaceProvider>
    </QueryClientProvider>
  )
  return { api, queryClient, writeText, user }
}

/** Everything TanStack holds, queries and mutations, as one string. */
const cacheDump = (qc: QueryClient) =>
  JSON.stringify([qc.getQueryCache().getAll().map((q) => q.state.data), qc.getMutationCache().getAll().map((m) => m.state.data)])

/** The quickstart's code panel (not the copy button, which shares its label). */
const quickstartCode = () => document.querySelector("#quickstart-title")?.closest("section")?.querySelector("pre")?.textContent ?? ""

afterEach(() => vi.unstubAllGlobals())

describe("Developers page", () => {
  it("links to the developer docs", async () => {
    setup()
    const link = await screen.findByRole("link", { name: /Docs & API reference/ })
    expect(link.getAttribute("href")).toBe("https://simline.dev/docs/")
  })
})

describe("API keys", () => {
  it("lists keys with prefix, scopes and last use", async () => {
    setup()
    const table = await screen.findByRole("table", { name: "API keys" })
    const rows = within(table).getAllByRole("row")
    expect(rows).toHaveLength(4)
    expect(within(rows[1]!).getByText("Production backend")).toBeTruthy()
    expect(within(rows[1]!).getByText("sl_live_8f2a…")).toBeTruthy()
    expect(within(rows[1]!).getByText("Send + read")).toBeTruthy()
    expect(within(rows[2]!).getByText("Send only")).toBeTruthy()
    expect(within(rows[3]!).getByText("Never")).toBeTruthy()
  })

  it("reveals a new key once, then forgets it", async () => {
    const { api, queryClient, writeText, user } = setup()
    await screen.findByRole("table", { name: "API keys" })
    await user.click(screen.getByRole("button", { name: "Create key" }))

    const create = screen.getByRole("dialog", { name: "Create an API key" })
    // Name is required.
    await user.click(within(create).getByRole("button", { name: "Create key" }))
    expect(within(create).getByText(/Give the key a name/)).toBeTruthy()
    expect(api.calls.some((c) => c.method === "POST")).toBe(false)

    await user.type(within(create).getByLabelText("Name"), "Order bot")
    await user.click(within(create).getByLabelText(/^Read/))
    await user.click(within(create).getByRole("button", { name: "Create key" }))

    const reveal = await screen.findByRole("dialog", { name: "Your new API key" })
    expect(within(reveal).getByText("You won't see this again.")).toBeTruthy()
    expect((within(reveal).getByLabelText("API key") as HTMLInputElement).value).toBe(KEY_SECRET)
    expect(api.calls.find((c) => c.method === "POST" && c.path === "/v1/keys")?.body).toEqual({ name: "Order bot", scopes: ["send"], workspaceId: "ws_1" })

    await user.click(within(reveal).getByRole("button", { name: "Copy API key" }))
    expect(writeText).toHaveBeenCalledWith(KEY_SECRET)
    // The list has the key, never its secret.
    expect(cacheDump(queryClient)).not.toContain(KEY_SECRET)

    await user.click(within(reveal).getByRole("button", { name: "Done" }))
    expect(screen.queryByRole("dialog", { name: "Your new API key" })).toBeNull()
    expect(document.body.textContent).not.toContain(KEY_SECRET)
    expect(document.querySelector(`input[value="${KEY_SECRET}"]`)).toBeNull()
    expect(within(screen.getByRole("table", { name: "API keys" })).getByText("Order bot")).toBeTruthy()
    expect(cacheDump(queryClient)).not.toContain(KEY_SECRET)
  })

  it("revokes a key only after confirming", async () => {
    const { api, user } = setup()
    await screen.findByRole("table", { name: "API keys" })
    await user.click(screen.getByRole("button", { name: "Revoke Zapier" }))
    const confirm = screen.getByRole("dialog", { name: "Revoke Zapier?" })
    await user.click(within(confirm).getByRole("button", { name: "Cancel" }))
    expect(api.calls.some((c) => c.method === "DELETE")).toBe(false)

    await user.click(screen.getByRole("button", { name: "Revoke Zapier" }))
    await user.click(within(screen.getByRole("dialog", { name: "Revoke Zapier?" })).getByRole("button", { name: "Revoke key" }))
    await waitFor(() => expect(screen.queryByText("Zapier")).toBeNull())
    expect(api.calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual(["/v1/keys/key_zap"])
  })
})

describe("Quickstart", () => {
  it("prefills the first phone's default SIM and follows the chosen one", async () => {
    const { user } = setup()
    const code = () => quickstartCode()
    const from = screen.getByLabelText("From") as HTMLSelectElement
    await waitFor(() => expect(from.value).toBe("sim_support"))
    expect(code()).toContain(`"from": "sim_support"`)
    expect(code()).toContain("https://api.simline.dev/v1/messages")
    // The Sales line has sending off, so it isn't offered.
    expect(within(from).queryByText(/Sales line/)).toBeNull()

    await user.selectOptions(from, "sim_back")
    expect(code()).toContain(`"from": "sim_back"`)
    await user.click(screen.getByRole("tab", { name: "Python" }))
    expect(code()).toContain(`"from": "sim_back",`)
    expect(code()).toContain("requests.post(")
    await user.click(screen.getByRole("tab", { name: "Node" }))
    expect(code()).toContain(`from: "sim_back"`)
  })

  it("sends a test text and shows its live status", async () => {
    const { api, user } = setup()
    await waitFor(() => expect((screen.getByLabelText("From") as HTMLSelectElement).value).toBe("sim_support"))
    await user.type(screen.getByLabelText("To"), "+1 212 555 0199")
    expect(quickstartCode()).toContain(`"to": "+12125550199"`)
    await user.click(screen.getByRole("button", { name: "Send" }))

    expect(api.calls.find((c) => c.method === "POST" && c.path === "/v1/messages")).toMatchObject({
      search: "?workspaceId=ws_1",
      body: { to: "+12125550199", body: "Hello from Simline", from: "sim_support" }
    })
    const status = await screen.findByRole("status", { name: "Test text status" })
    await waitFor(() => expect(within(status).getByText(/Delivered to \+1 212 555 0199/)).toBeTruthy(), { timeout: 9000 })
  }, 12_000)
})

describe("Webhooks", () => {
  it("shows each endpoint's status", async () => {
    setup()
    const list = await screen.findByRole("list", { name: "Webhook endpoints" })
    expect(within(list).getByText("Active")).toBeTruthy()
    expect(within(list).getByText(/Failing since/)).toBeTruthy()
    expect(within(list).getByText("Disabled · kept failing")).toBeTruthy()
  })

  it("validates the form: https only, at least one event", async () => {
    const { api, user } = setup()
    await screen.findByRole("list", { name: "Webhook endpoints" })
    await user.click(screen.getByRole("button", { name: "Add endpoint" }))
    const form = screen.getByRole("dialog", { name: "Add a webhook endpoint" })
    const submit = () => user.click(within(form).getByRole("button", { name: "Add endpoint" }))

    await submit()
    expect(within(form).getByText(/Enter the URL/)).toBeTruthy()

    await user.type(within(form).getByLabelText("Endpoint URL"), "http://example.com/hook")
    await submit()
    expect(within(form).getByText("Use an https:// URL.")).toBeTruthy()

    await user.clear(within(form).getByLabelText("Endpoint URL"))
    await user.type(within(form).getByLabelText("Endpoint URL"), "https://example.com/hook")
    for (const box of within(form).getAllByRole("checkbox")) await user.click(box)
    await submit()
    expect(within(form).getByText("Pick at least one event.")).toBeTruthy()
    expect(api.calls.some((c) => c.method === "POST")).toBe(false)

    await user.click(within(form).getByLabelText(/message\.received/))
    await user.click(within(form).getByLabelText("Only these phones"))
    await user.click(within(form).getByLabelText("Back office"))
    await submit()

    const reveal = await screen.findByRole("dialog", { name: "Endpoint added" })
    expect(api.calls.find((c) => c.method === "POST" && c.path === "/v1/webhooks")?.body).toEqual({
      url: "https://example.com/hook",
      events: ["message.received"],
      deviceIds: ["dev_back"],
      description: null
    })
    expect(within(reveal).getByText("You won't see this again.")).toBeTruthy()
    expect((within(reveal).getByLabelText("Signing secret") as HTMLInputElement).value).toBe(HOOK_SECRET)
    expect(within(reveal).getByLabelText("Node verification code").textContent).toContain("createHmac")
    await user.click(within(reveal).getByRole("button", { name: "Done" }))
    expect(document.body.textContent).not.toContain(HOOK_SECRET)
    expect(within(screen.getByRole("list", { name: "Webhook endpoints" })).getByText("https://example.com/hook")).toBeTruthy()
  })

  it("replays a delivery from the endpoint's log", async () => {
    const { api, user } = setup()
    await user.click(await screen.findByRole("button", { name: /hooks\.acme\.dev\/sms, Failing since/ }))
    const drawer = screen.getByRole("dialog", { name: "https://hooks.acme.dev/sms" })
    const table = await within(drawer).findByRole("table", { name: "Deliveries" })
    expect(within(table).getByText("Failed")).toBeTruthy()
    expect(within(table).getByText("timed out after 10 s")).toBeTruthy()

    await user.click(within(table).getByRole("button", { name: "Replay message.delivered delivery whd_0002" }))
    expect(await within(drawer).findByText(/Replay queued as/)).toBeTruthy()
    expect(api.calls.filter((c) => c.method === "POST").map((c) => c.path + c.search)).toEqual(["/v1/webhook-deliveries/whd_0002/replay?workspaceId=ws_1"])
    await waitFor(() => expect(within(drawer).getAllByText("replay", { exact: false }).length).toBeGreaterThan(0))
  })

  it("sends a test event and shows the answer", async () => {
    const { user } = setup()
    await user.click(await screen.findByRole("button", { name: /api\.acme\.dev\/simline\/events, Active/ }))
    const drawer = screen.getByRole("dialog", { name: "https://api.acme.dev/simline/events" })
    await user.click(within(drawer).getByRole("button", { name: "Send test event" }))
    expect(await within(drawer).findByText("Test event delivered")).toBeTruthy()
    expect(within(drawer).getByText(/HTTP 200 · 91 ms/)).toBeTruthy()
  })

  it("rotates the secret and reveals the new one once", async () => {
    const { api, queryClient, user } = setup()
    await user.click(await screen.findByRole("button", { name: /api\.acme\.dev\/simline\/events/ }))
    const drawer = screen.getByRole("dialog", { name: "https://api.acme.dev/simline/events" })
    await user.click(within(drawer).getByRole("button", { name: "Rotate secret" }))
    const confirm = screen.getByRole("dialog", { name: "Rotate the signing secret?" })
    await user.selectOptions(within(confirm).getByLabelText(/Keep the old secret/), "3600")
    await user.click(within(confirm).getByRole("button", { name: "Rotate secret" }))

    const reveal = await screen.findByRole("dialog", { name: "New signing secret" })
    expect(api.calls.find((c) => c.path.endsWith("/rotate-secret"))?.body).toEqual({ graceSeconds: 3600 })
    expect(within(reveal).getByText("You won't see this again.")).toBeTruthy()
    expect(within(reveal).getByText(/old secret keeps signing/)).toBeTruthy()
    expect((within(reveal).getByLabelText("Signing secret") as HTMLInputElement).value).toBe("whsec_test_rotated")
    expect(cacheDump(queryClient)).not.toContain("whsec_R0tatedSecret")
    await user.click(within(reveal).getByRole("button", { name: "Done" }))
    expect(screen.queryByRole("dialog", { name: "New signing secret" })).toBeNull()
    expect(within(drawer).getByText("whsec_R0ta…")).toBeTruthy()
  })

  it("re-enables an auto-disabled endpoint", async () => {
    const { api, user } = setup()
    await user.click(await screen.findByRole("button", { name: /legacy\.acme\.dev/ }))
    const drawer = screen.getByRole("dialog", { name: "https://legacy.acme.dev/sms-webhook" })
    expect(within(drawer).getByText(/after 3 days of failed deliveries/)).toBeTruthy()
    expect(within(drawer).getByText("Back office")).toBeTruthy()
    await user.click(within(drawer).getByRole("checkbox", { name: "Disabled" }))
    await waitFor(() => expect(within(drawer).getAllByText("Active").length).toBeGreaterThan(0))
    expect(api.calls.find((c) => c.method === "PATCH")?.body).toEqual({ enabled: true })
  })
})
