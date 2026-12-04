import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, screen, within } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, describe, expect, it, vi } from "vitest"
import { WorkspaceProvider } from "../lib/workspace"
import { Devices } from "./Devices"
import { device, frontDesk, sim } from "./messages/fixtures"
import { ANDROID_APP_SOURCE, ANDROID_APP_URL, macUpdateCommand } from "../lib/config"

const macbook = device({
  id: "dev_mac",
  name: "Maya's MacBook",
  model: "MacBook Air",
  manufacturer: "Apple",
  platform: "macos",
  androidVersion: null,
  osVersion: "15.1",
  capabilities: { deliveryReports: false, channels: ["sms", "imessage"] },
  sims: [
    sim({ id: "sim_iphone", deviceId: "dev_mac", slot: 0, carrier: "iPhone via Mac", phoneNumber: "+15550100142", isDefaultSender: true })
  ]
})

const renderDevices = (devices: ReadonlyArray<unknown> = [frontDesk, macbook]) => {
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ devices }), { status: 200, headers: { "Content-Type": "application/json" } })
    )
  )
  const router = createMemoryRouter([{ path: "/devices", element: <Devices /> }], { initialEntries: ["/devices"] })
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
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
}

afterEach(() => vi.unstubAllGlobals())

describe("Devices", () => {
  it("labels an iPhone through Simline for Mac and explains that Sent is final", async () => {
    renderDevices()
    const rows = await screen.findAllByRole("row")
    const iphone = rows.find((r) => within(r).queryByText("Maya's MacBook")) as HTMLElement
    expect(within(iphone).getByText("iPhone via Mac · MacBook Air")).toBeTruthy()
    expect(within(iphone).getByText("iPhones don't receive delivery reports, so Sent is the final status.")).toBeTruthy()
    const chips = within(iphone).getByLabelText("Number of the iPhone connected to Maya's MacBook")
    expect(chips.textContent).toMatch(/iPhone/)
    expect(chips.textContent).toMatch(/555/)

    const android = rows.find((r) => within(r).queryByText("Front desk")) as HTMLElement
    expect(within(android).getByText("Google Pixel 8 · Android 15")).toBeTruthy()
    expect(within(android).queryByText(/delivery reports/)).toBeNull()
  })

  it("shows Connected, Asleep (wakes when a text arrives) and Unreachable with help", async () => {
    const hour = 3_600_000
    renderDevices([
      { ...frontDesk, presence: "connected" },
      device({ id: "dev_sleep", name: "Tecno Spark", connected: false, presence: "asleep", lastSeenAt: Date.now() - hour }),
      device({ id: "dev_gone", name: "Old Galaxy", connected: false, presence: "unreachable", lastSeenAt: Date.now() - 5 * hour })
    ])
    const rows = await screen.findAllByRole("row")
    const row = (name: string) => rows.find((r) => within(r).queryByText(name)) as HTMLElement
    expect(within(row("Front desk")).getByText("Connected")).toBeTruthy()
    const asleep = row("Tecno Spark")
    expect(within(asleep).getByText("Asleep")).toBeTruthy()
    expect(within(asleep).getByText("Wakes when a text arrives")).toBeTruthy()
    expect(within(asleep).queryByText(/battery use/)).toBeNull()
    const gone = row("Old Galaxy")
    expect(within(gone).getByText("Unreachable")).toBeTruthy()
    expect(within(gone).getByText(/^Seen 5 h/)).toBeTruthy()
    expect(within(gone).getByText("Open Simline on the phone and set its battery use to Unrestricted.")).toBeTruthy()
    expect(document.body.textContent).not.toMatch(/Offline/)
  })

  it("shows Update required with how to update, and a small Update available note", async () => {
    const play = ANDROID_APP_URL
    renderDevices([
      { ...frontDesk, presence: "connected", updateStatus: "current", latestVersionCode: 203, updateUrl: play },
      device({
        id: "dev_old",
        name: "Old Galaxy",
        connected: false,
        presence: "update_required",
        appVersion: "0.2.1",
        appVersionCode: 201,
        updateStatus: "update_required",
        latestVersionCode: 203,
        updateUrl: play
      }),
      device({ id: "dev_behind", name: "Tecno Spark", presence: "connected", appVersion: "0.2.2", appVersionCode: 202, updateStatus: "update_available", latestVersionCode: 203, updateUrl: play }),
      { ...macbook, presence: "update_required", appVersion: "0.1.0", updateStatus: "update_required", updateUrl: "https://simline.dev/docs/guides/iphone/", latestVersionCode: 102 }
    ])
    const rows = await screen.findAllByRole("row")
    const row = (name: string) => rows.find((r) => within(r).queryByText(name)) as HTMLElement
    const old = row("Old Galaxy")
    expect(within(old).getByText("Update required")).toBeTruthy()
    expect(within(old).getByText("App 0.2.1 no longer sends or receives")).toBeTruthy()
    expect(within(old).getByText(new RegExp(`Update Simline on the phone from ${ANDROID_APP_SOURCE}`))).toBeTruthy()
    expect(within(old).getByRole("link", { name: "Get the update" }).getAttribute("href")).toBe(play)
    expect(within(old).queryByText(/Update available/)).toBeNull()

    const behind = row("Tecno Spark")
    expect(within(behind).getByText("Connected")).toBeTruthy()
    expect(within(behind).getByRole("link", { name: "Update available · 0.2.3" }).getAttribute("href")).toBe(play)

    expect(within(row("Front desk")).queryByText(/Update/)).toBeNull()
    expect(within(row("Maya's MacBook")).getByText(macUpdateCommand("0.1.2"), { exact: false })).toBeTruthy()
  })
})
