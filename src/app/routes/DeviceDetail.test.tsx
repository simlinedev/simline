import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { Device, InboundFilters, Sim } from "../api/schemas"
import { WorkspaceProvider } from "../lib/workspace"
import { DeviceDetail } from "./DeviceDetail"

const sim = (over: Partial<Sim> & Pick<Sim, "id" | "slot">): Sim => ({
  deviceId: "dev_1",
  carrier: "Verizon",
  label: null,
  phoneNumber: null,
  isDefaultSender: false,
  sendingEnabled: true,
  present: true,
  isSystemDefault: false,
  firstSeenAt: 1_790_000_000_000,
  lastSeenAt: 1_790_000_000_000,
  ...over
})

const device = (sims: ReadonlyArray<Sim>, over: Partial<Device> = {}): Device => ({
  id: "dev_1",
  workspaceId: "ws_1",
  name: "Front desk",
  model: "Pixel 8",
  manufacturer: "Google",
  androidVersion: "15",
  appVersion: "0.3.0",
  appVersionCode: 300,
  createdAt: 1_790_000_000_000,
  revokedAt: null,
  connected: true,
  lastSeenAt: Date.now(),
  battery: { level: 71, charging: true },
  sims,
  ...over
})

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })

const NO_FILTERS: InboundFilters = { blockOneTimeCodes: false, rules: [], updatedAt: 0 }

/**
 * GET devices answers `current`; PATCH merges the body into that SIM and answers it. The
 * inbound filters answer `filters`; PUT replaces them and records the body.
 */
const mockApi = (initial: ReadonlyArray<Sim>, over: Partial<Device> = {}, initialFilters: InboundFilters = NO_FILTERS) => {
  let sims = [...initial]
  let filters = initialFilters
  const patches: Array<{ url: string; body: Record<string, unknown> }> = []
  const filterPuts: Array<Record<string, unknown>> = []
  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input)
    if (url.endsWith("/v1/devices/dev_1/inbound-filters")) {
      if (init?.method === "PUT") {
        const body = JSON.parse(String(init.body)) as { simSlots: Array<number> | null } & Omit<InboundFilters, "simSlots" | "updatedAt">
        filterPuts.push(body)
        const { simSlots, ...rest } = body
        filters = { ...rest, ...(simSlots === null ? {} : { simSlots }), updatedAt: Date.now() }
      }
      return json(filters)
    }
    if (init?.method === "PATCH") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      patches.push({ url, body })
      if (body.phoneNumber === "+12125550199") return json({ error: "phone_number_taken", message: "taken" }, 409)
      const id = url.split("/").at(-1)
      sims = sims.map((s) =>
        s.id === id ? { ...s, ...body } : body.isDefaultSender === true ? { ...s, isDefaultSender: false } : s
      ) as Array<Sim>
      return json(sims.find((s) => s.id === id))
    }
    return json({ devices: [device(sims, over)] })
  })
  vi.stubGlobal("fetch", fetchMock)
  return { patches, filterPuts }
}

const renderDetail = () => {
  const router = createMemoryRouter([{ path: "/devices/:deviceId", element: <DeviceDetail /> }], {
    initialEntries: ["/devices/dev_1"]
  })
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return render(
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

const TWO = [
  sim({ id: "sim_a", slot: 0, isDefaultSender: true, isSystemDefault: true }),
  sim({ id: "sim_b", slot: 1, carrier: "T-Mobile" })
]

describe("DeviceDetail", () => {
  it("lists the phone's SIMs with presence", async () => {
    mockApi(TWO)
    renderDetail()
    expect(await screen.findByRole("heading", { name: "Front desk" })).toBeTruthy()
    expect(screen.getByText("Connected")).toBeTruthy()
    expect(screen.getByRole("heading", { name: "SIM 1" })).toBeTruthy()
    expect(screen.getByRole("heading", { name: "SIM 2" })).toBeTruthy()
    expect(screen.getByText("Default sender")).toBeTruthy()
  })

  it("shows an asleep phone as fine: it wakes when a text arrives", async () => {
    mockApi(TWO, { connected: false, presence: "asleep", lastSeenAt: Date.now() - 20 * 60_000 })
    renderDetail()
    expect(await screen.findByText("Asleep")).toBeTruthy()
    expect(screen.getByText("Wakes when a text arrives")).toBeTruthy()
    expect(screen.getByText(/^Seen 20 min/)).toBeTruthy()
    expect(screen.queryByText(/Offline|Unreachable/)).toBeNull()
    expect(screen.queryByRole("note")).toBeNull()
  })

  it("explains an unreachable phone and what to do", async () => {
    mockApi(TWO, { connected: false, presence: "unreachable", lastSeenAt: Date.now() - 3 * 3_600_000 })
    renderDetail()
    expect(await screen.findByText("Unreachable")).toBeTruthy()
    expect(screen.getByText(/^Seen 3 h/)).toBeTruthy()
    expect(screen.getByRole("note").textContent).toMatch(/didn't answer when Simline tried to wake it.*battery use to Unrestricted/)
  })

  it("saves a label and a number in international format", async () => {
    const { patches } = mockApi(TWO)
    const user = userEvent.setup()
    renderDetail()
    const card = (await screen.findByRole("region", { name: "SIM 1" })) as HTMLElement
    await user.type(within(card).getByLabelText("Label"), "Support line")
    await user.type(within(card).getByLabelText("Phone number"), "+1 (212) 555-0142")
    await user.click(within(card).getByRole("button", { name: "Save" }))

    expect(await screen.findByRole("heading", { name: "Support line" })).toBeTruthy()
    expect(patches).toEqual([
      { url: expect.stringMatching(/\/v1\/devices\/dev_1\/sims\/sim_a$/), body: { label: "Support line", phoneNumber: "+12125550142" } }
    ])
  })

  it("refuses a number without a country code before calling the API", async () => {
    const { patches } = mockApi(TWO)
    const user = userEvent.setup()
    renderDetail()
    const card = (await screen.findByRole("region", { name: "SIM 2" })) as HTMLElement
    await user.type(within(card).getByLabelText("Phone number"), "0911 234 567")
    await user.click(within(card).getByRole("button", { name: "Save" }))
    expect(within(card).getByText(/international format/)).toBeTruthy()
    expect(within(card).getByLabelText("Phone number").getAttribute("aria-invalid")).toBe("true")
    expect(patches).toEqual([])
  })

  it("explains a number that another SIM already has", async () => {
    mockApi(TWO)
    const user = userEvent.setup()
    renderDetail()
    const card = (await screen.findByRole("region", { name: "SIM 2" })) as HTMLElement
    await user.type(within(card).getByLabelText("Phone number"), "+12125550199")
    await user.click(within(card).getByRole("button", { name: "Save" }))
    expect((await within(card).findByRole("alert")).textContent).toMatch(/already has this number/)
  })

  it("turns sending off and moves the default sender", async () => {
    const { patches } = mockApi(TWO)
    const user = userEvent.setup()
    renderDetail()
    const second = (await screen.findByRole("region", { name: "SIM 2" })) as HTMLElement
    await user.click(within(second).getByRole("button", { name: "Make default" }))
    expect(await within(second).findByText("Default sender")).toBeTruthy()
    const first = screen.getByRole("region", { name: "SIM 1" })
    expect(await within(first).findByRole("button", { name: "Make default" })).toBeTruthy()

    await user.click(within(first).getByRole("switch", { name: /Send from this SIM/ }))
    expect(patches.map((p) => p.body)).toEqual([{ isDefaultSender: true }, { sendingEnabled: false }])
    expect(await within(first).findByText(/no message goes out on this SIM/)).toBeTruthy()
  })

  it("shows an iPhone through Simline for Mac: its label, the delivery note and the iPhone's number", async () => {
    const { patches } = mockApi([sim({ id: "sim_iphone", slot: 0, carrier: "iPhone via Mac", isDefaultSender: true, isSystemDefault: true })], {
      name: "MacBook Air",
      model: "MacBook Air",
      manufacturer: "Apple",
      platform: "macos",
      androidVersion: null,
      osVersion: "15.1",
      capabilities: { deliveryReports: false, channels: ["sms", "imessage"] }
    })
    const user = userEvent.setup()
    renderDetail()
    expect(await screen.findByText("iPhone via Mac · MacBook Air · macOS 15.1")).toBeTruthy()
    expect(screen.getByRole("note").textContent).toMatch(/iPhones don't receive delivery reports, so Sent is the final status\./)
    expect(screen.getByRole("heading", { name: "iPhone number" })).toBeTruthy()
    expect(screen.queryByText(/Android/)).toBeNull()
    expect(screen.queryByRole("button", { name: "Make default" })).toBeNull()

    const card = screen.getByRole("region", { name: "iPhone" }) as HTMLElement
    await user.type(within(card).getByLabelText("Phone number"), "+1 (555) 010-0142")
    await user.click(within(card).getByRole("button", { name: "Save" }))
    expect(patches.map((p) => p.body)).toEqual([{ label: null, phoneNumber: "+15550100142" }])
    expect(within(card).getByRole("switch", { name: /Send from this iPhone/ })).toBeTruthy()
  })

  it("keeps SIMs that left the phone in their own group", async () => {
    mockApi([...TWO, sim({ id: "sim_c", slot: 0, carrier: "Mint", label: "Travel", present: false })])
    renderDetail()
    expect(await screen.findByRole("heading", { name: "Not in the phone" })).toBeTruthy()
    const travel = screen.getByRole("region", { name: "Travel" })
    expect((within(travel).getByRole("button", { name: "Make default" }) as HTMLButtonElement).disabled).toBe(true)
  })
})

describe("DeviceDetail · incoming text filters", () => {
  const filtersCard = async () => (await screen.findByRole("form", { name: "Incoming text filters" })) as HTMLElement

  it("starts with everything forwarded and nothing to save", async () => {
    mockApi(TWO)
    renderDetail()
    const card = await filtersCard()
    expect(within(card).getByText(/No rules: every incoming text is forwarded\./)).toBeTruthy()
    expect((within(card).getByRole("checkbox", { name: /SIM 1/ }) as HTMLInputElement).checked).toBe(true)
    expect((within(card).getByRole("checkbox", { name: /SIM 2/ }) as HTMLInputElement).checked).toBe(true)
    expect((within(card).getByRole("switch", { name: /Don't forward one-time codes/ }) as HTMLInputElement).checked).toBe(false)
    expect((within(card).getByRole("button", { name: "Save filters" }) as HTMLButtonElement).disabled).toBe(true)
  })

  it("saves SIM choice, the one-time code switch and new rules in one PUT", async () => {
    const { filterPuts } = mockApi(TWO)
    const user = userEvent.setup()
    renderDetail()
    const card = await filtersCard()
    await user.click(within(card).getByRole("checkbox", { name: /SIM 2/ }))
    await user.click(within(card).getByRole("switch", { name: /Don't forward one-time codes/ }))
    await user.type(within(card).getByLabelText("Sender or word"), "  MyBank ")
    await user.click(within(card).getByRole("button", { name: "Add rule" }))
    await user.selectOptions(within(card).getByLabelText("Action"), "allow")
    await user.selectOptions(within(card).getByLabelText("Match"), "senderPrefix")
    await user.type(within(card).getByLabelText("Sender or word"), "+2519{Enter}")
    expect(within(card).getByText(/Only texts that match an Allow rule are forwarded/)).toBeTruthy()
    await user.click(within(card).getByRole("button", { name: "Save filters" }))

    await screen.findByText(/^Changed /)
    expect(filterPuts).toHaveLength(1)
    expect(filterPuts[0]).toMatchObject({
      simSlots: [0],
      blockOneTimeCodes: true,
      rules: [
        { action: "block", match: "sender", value: "MyBank" },
        { action: "allow", match: "senderPrefix", value: "+2519" }
      ]
    })
  })

  it("removes a rule, and ticking every SIM again means every SIM", async () => {
    const { filterPuts } = mockApi(TWO, {}, {
      simSlots: [1],
      blockOneTimeCodes: false,
      rules: [{ id: "r1", action: "block", match: "keyword", value: "promo" }],
      updatedAt: Date.now() - 60_000
    })
    const user = userEvent.setup()
    renderDetail()
    const card = await filtersCard()
    expect(within(card).getByText("promo")).toBeTruthy()
    await user.click(within(card).getByRole("button", { name: /Remove rule: block text contains promo/ }))
    await user.click(within(card).getByRole("checkbox", { name: /SIM 1/ }))
    await user.click(within(card).getByRole("button", { name: "Save filters" }))
    await within(card).findByText(/No rules/)
    expect(filterPuts).toEqual([{ simSlots: null, blockOneTimeCodes: false, rules: [] }])
  })

  it("asks to update an old app, and hides filters for an iPhone through a Mac", async () => {
    mockApi(TWO, { appVersionCode: 202 })
    const { unmount } = renderDetail()
    expect((await screen.findByRole("note")).textContent).toMatch(/Update the Simline app on this phone to use filters/)
    unmount()
    mockApi([sim({ id: "sim_iphone", slot: 0, carrier: "iPhone via Mac" })], { platform: "macos", androidVersion: null })
    renderDetail()
    expect(await screen.findByRole("heading", { name: "iPhone number" })).toBeTruthy()
    expect(screen.queryByRole("heading", { name: "Incoming texts" })).toBeNull()
  })
})
