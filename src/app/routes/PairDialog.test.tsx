import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { Device } from "../api/schemas"
import { device } from "./messages/fixtures"
import { PairDialog } from "./PairDialog"
import { ANDROID_APP_NAME, ANDROID_APP_SOURCE, ANDROID_APP_URL, macPairCommand } from "../lib/config"

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })

const mac: Device = device({
  id: "dev_mac",
  name: "MacBook Air",
  model: "MacBook Air",
  manufacturer: "Apple",
  platform: "macos",
  androidVersion: null,
  osVersion: "15.1",
  capabilities: { deliveryReports: false, channels: ["sms", "imessage"] }
})

/** POST /v1/pairing/codes answers KQ74XM; the device list answers `devices()`. */
const mockApi = (devices: () => ReadonlyArray<Device> = () => []) => {
  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input), "http://localhost")
    if (init?.method === "POST" && url.pathname === "/v1/pairing/codes") {
      return json(
        {
          code: "KQ74XM",
          workspaceId: "ws_1",
          expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
          qrPayload: "https://simline.dev/pair/KQ74XM"
        },
        201
      )
    }
    if (url.pathname.endsWith("/devices")) return json({ devices: devices() })
    return json({ error: "not_found", message: "not found" }, 404)
  })
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

const renderDialog = (props: Partial<Parameters<typeof PairDialog>[0]> = {}) => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  const onClose = vi.fn()
  render(
    <QueryClientProvider client={queryClient}>
      <PairDialog workspaceId="ws_1" knownDeviceIds={new Set()} onClose={onClose} {...props} />
    </QueryClientProvider>
  )
  return { onClose }
}

afterEach(() => vi.unstubAllGlobals())

describe("PairDialog", () => {
  it("opens on the Android phone tab with the QR code and the app steps", async () => {
    mockApi()
    renderDialog()
    const tabs = screen.getAllByRole("tab")
    expect(tabs.map((t) => [t.textContent, t.getAttribute("aria-selected")])).toEqual([
      ["Android phone", "true"],
      ["iPhone (with a Mac)", "false"]
    ])
    expect(await screen.findByRole("img", { name: "QR code for pairing code KQ74XM" })).toBeTruthy()
    const panel = screen.getByRole("tabpanel")
    expect(within(panel).getByText(`Install ${ANDROID_APP_NAME}`)).toBeTruthy()
    expect(within(panel).getByRole("link", { name: ANDROID_APP_SOURCE }).getAttribute("href")).toBe(
      ANDROID_APP_URL
    )
    expect(within(panel).getByText("Allow SMS permissions")).toBeTruthy()
    expect(within(panel).getByText("Waiting for the phone…")).toBeTruthy()
  })

  it("the iPhone tab shows the Mac steps with the same code and countdown", async () => {
    const fetchMock = mockApi()
    const user = userEvent.setup()
    renderDialog()
    await screen.findByRole("img", { name: /QR code/ })
    await user.click(screen.getByRole("tab", { name: "iPhone (with a Mac)" }))

    const panel = screen.getByRole("tabpanel")
    expect(panel.getAttribute("aria-labelledby")).toBe(screen.getByRole("tab", { name: "iPhone (with a Mac)" }).id)
    expect(within(panel).getByText("Turn on Text Message Forwarding")).toBeTruthy()
    expect(within(panel).getByText(/Settings → Apps → Messages → Text Message Forwarding/)).toBeTruthy()
    expect(within(panel).getByText("Install Simline for Mac")).toBeTruthy()
    expect(within(panel).getByText(macPairCommand("KQ74XM"))).toBeTruthy()
    expect(within(panel).getByText("Keep the Mac awake")).toBeTruthy()
    expect(within(panel).getByText(/signed in to Messages/)).toBeTruthy()
    expect(within(panel).getByLabelText("Pairing code K Q 7 4 X M")).toBeTruthy()
    expect(within(panel).getByText(/Expires in|left/i)).toBeTruthy()
    expect(within(panel).getByText("iPhones don't receive delivery reports, so Sent is the final status.")).toBeTruthy()
    expect(within(panel).getByText("Waiting for the Mac…")).toBeTruthy()
    expect(within(panel).queryByRole("img", { name: /QR code/ })).toBeNull()

    // Same code on both tabs: switching doesn't create a new one.
    const codeRequests = fetchMock.mock.calls.filter(([input]) => String(input).endsWith("/v1/pairing/codes"))
    expect(codeRequests).toHaveLength(1)
  })

  it("switches tabs with the arrow keys", async () => {
    mockApi()
    const user = userEvent.setup()
    renderDialog()
    await screen.findByRole("img", { name: /QR code/ })
    screen.getByRole("tab", { name: "Android phone" }).focus()
    await user.keyboard("{ArrowRight}")
    expect(screen.getByRole("tab", { name: "iPhone (with a Mac)" }).getAttribute("aria-selected")).toBe("true")
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: "iPhone (with a Mac)" }))
    await user.keyboard("{ArrowRight}")
    expect(screen.getByRole("tab", { name: "Android phone" }).getAttribute("aria-selected")).toBe("true")
  })

  it("says when the Mac has paired", async () => {
    let devices: ReadonlyArray<Device> = []
    mockApi(() => devices)
    renderDialog({ initialKind: "iphone" })
    expect(await screen.findByText(macPairCommand("KQ74XM"))).toBeTruthy()
    devices = [mac]
    await waitFor(() => expect(screen.getByRole("status").textContent).toMatch(/MacBook Air is paired\. Your iPhone's texts now go through it\./), {
      timeout: 5000
    })
    expect(screen.getByRole("button", { name: "Done" })).toBeTruthy()
  }, 10_000)
})
