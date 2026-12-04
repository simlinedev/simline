import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { Message } from "../../api/messages"
import { message } from "./fixtures"
import { isSettled, statusSummary } from "./status"
import { StatusLine } from "./StatusLine"

const at = "2026-11-28T10:42:00.000Z"
const CONTACT = "+12125550101"

/** Sent from an iPhone through Simline for Mac: no delivery report will come. */
const iphoneSent = message({
  contact: CONTACT,
  body: "Table for two at 7?",
  status: "sent",
  finalStatus: true,
  channel: "imessage",
  deviceId: "dev_mac",
  createdAt: at,
  sentAt: at,
  deliveredAt: null
})
const androidSent = message({ contact: CONTACT, body: "On my way", status: "sent", finalStatus: false, channel: "sms", createdAt: at, sentAt: at, deliveredAt: null })

const renderLine = (m: Message) => {
  const fetchMock = vi.fn<typeof fetch>(async () =>
    new Response(JSON.stringify({ ...m, events: [{ state: "queued", attempt: 1, at }, { state: "sent", attempt: 1, at }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    })
  )
  vi.stubGlobal("fetch", fetchMock)
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={queryClient}>
      <StatusLine message={m} deviceOnline workspaceId="ws_1" />
    </QueryClientProvider>
  )
  return fetchMock
}

afterEach(() => vi.unstubAllGlobals())

describe("status of a text from an iPhone (no delivery reports)", () => {
  it("shows Sent as final, with the iMessage tag and the reason in the title", () => {
    renderLine(iphoneSent)
    const button = screen.getByRole("button")
    expect(button.textContent).toMatch(/^iMessageSent /)
    expect(button.getAttribute("data-tone")).toBe("sent")
    expect(button.getAttribute("data-final")).toBe("true")
    expect(button.getAttribute("title")).toMatch(/iPhones don't receive delivery reports, so Sent is the final status\./)
  })

  it("explains it in the timeline and stops polling", async () => {
    const fetchMock = renderLine(iphoneSent)
    await userEvent.setup().click(screen.getByRole("button"))
    const timeline = await screen.findByRole("dialog", { name: "Message status timeline" })
    expect(timeline.textContent).toMatch(/iPhones don't receive delivery reports, so Sent is the final status\./)
    expect(isSettled(iphoneSent)).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("an Android text that is only sent is still waiting for its delivery report", () => {
    renderLine(androidSent)
    const button = screen.getByRole("button")
    expect(button.textContent).toMatch(/^Sent /)
    expect(button.getAttribute("data-final")).toBe("false")
    expect(button.getAttribute("title")).not.toMatch(/delivery reports/)
    expect(screen.queryByText("iMessage")).toBeNull()
    expect(isSettled(androidSent)).toBe(false)
  })

  it("tags an inbound iMessage", () => {
    renderLine(message({ contact: CONTACT, body: "Perfect", direction: "inbound", status: "received", channel: "imessage", createdAt: at }))
    expect(screen.getByText("iMessage")).toBeTruthy()
  })

  it("treats messages from an older API (no finalStatus / channel) as before", () => {
    const old = message({ contact: CONTACT, body: "hi", status: "sent", createdAt: at, sentAt: at, deliveredAt: null })
    expect(statusSummary(old, true)).toMatchObject({ tone: "sent", final: false })
    expect(isSettled({ ...old, status: "delivered" })).toBe(true)
  })
})
