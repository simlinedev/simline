import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Conversation, Message } from "../../api/messages"
import type { Device } from "../../api/schemas"
import { WorkspaceProvider } from "../../lib/workspace"
import { backOffice, conversation, frontDesk, message } from "./fixtures"
import { Messages } from "./Messages"

const CONTACT = "+12125550101"
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString()

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })

interface Calls {
  sends: Array<Record<string, unknown>>
  reads: Array<string>
  /** Resolves the next POST /v1/messages; until then it hangs. */
  answerSend: ((response: Response) => void) | null
}

const mockApi = (opts: {
  devices?: ReadonlyArray<Device>
  conversations?: ReadonlyArray<Conversation>
  thread?: ReadonlyArray<Message>
  holdSends?: boolean
  sendResponse?: (body: Record<string, unknown>) => Response
}) => {
  const devices = opts.devices ?? [frontDesk, backOffice]
  const thread = [...(opts.thread ?? [])]
  const conversations = opts.conversations ?? []
  const calls: Calls = { sends: [], reads: [], answerSend: null }
  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input), "http://localhost")
    const method = init?.method ?? "GET"
    if (url.pathname.endsWith("/devices")) return json({ devices })
    if (method === "POST" && url.pathname === "/v1/messages") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      calls.sends.push(body)
      const response =
        opts.sendResponse?.(body) ??
        json(
          message({
            id: "msg_server",
            contact: String(body.to),
            body: String(body.body),
            status: "dispatched",
            idempotencyKey: String(body.idempotencyKey),
            sentAt: null,
            deliveredAt: null
          }),
          202
        )
      // Like the API, a stored message shows up in later thread reads.
      const store = async (r: Response) => {
        if (r.ok) thread.push((await r.clone().json()) as Message)
        return r
      }
      if (opts.holdSends) return new Promise<Response>((resolve) => (calls.answerSend = resolve)).then(store)
      return store(response)
    }
    if (method === "POST" && url.pathname.endsWith("/read")) {
      calls.reads.push(decodeURIComponent(url.pathname.split("/")[3] ?? ""))
      return new Response(null, { status: 204 })
    }
    if (url.pathname === "/v1/conversations") return json({ conversations, nextCursor: null })
    if (url.pathname.startsWith("/v1/conversations/")) {
      const contact = decodeURIComponent(url.pathname.split("/")[3] ?? "")
      const c = conversations.find((x) => x.contact === contact)
      if (!c) return json({ error: "not_found", message: "conversation not found" }, 404)
      return json({ conversation: c, messages: thread.slice().reverse(), nextCursor: null })
    }
    if (url.pathname.startsWith("/v1/messages/")) {
      const id = url.pathname.split("/")[3]
      const m = thread.find((x) => x.id === id)
      if (!m) return json({ error: "not_found", message: "message not found" }, 404)
      return json({
        ...m,
        events: [
          { state: "queued", attempt: 1, at: m.createdAt },
          { state: "dispatched", attempt: 1, at: m.createdAt },
          { state: "accepted", attempt: 1, at: m.createdAt },
          { state: "failed", attempt: 1, at: m.updatedAt, errorCode: "RESULT_ERROR_NO_SERVICE" }
        ]
      })
    }
    return json({ error: "not_found", message: `unmocked ${method} ${url.pathname}` }, 404)
  })
  vi.stubGlobal("fetch", fetchMock)
  return calls
}

const renderInbox = (path: string) => {
  const router = createMemoryRouter(
    [{ path: "/messages", element: <Messages />, children: [{ path: "new" }, { path: ":contact" }] }, { path: "/devices", element: <p>Devices page</p> }],
    { initialEntries: [path] }
  )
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
  return router
}

// Midday, so "minutes ago" never crosses midnight.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(new Date(2026, 10, 27, 12, 0))
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const makeThread = () => [
  message({ contact: CONTACT, body: "Your order #1042 shipped.", createdAt: ago(60), status: "delivered" }),
  message({ contact: CONTACT, body: "Can I change the address?", direction: "inbound", status: "received", createdAt: ago(50) }),
  message({ contact: CONTACT, body: "Sure, reply with it.", status: "sent", createdAt: ago(40), deliveredAt: null }),
  message({ contact: CONTACT, body: "Reminder: tomorrow 9am", status: "failed", errorCode: "RESULT_ERROR_NO_SERVICE", createdAt: ago(30), sentAt: null, deliveredAt: null }),
  message({ contact: CONTACT, body: "Queued one", status: "queued", createdAt: ago(3), sentAt: null, deliveredAt: null }),
  message({ contact: CONTACT, body: "Dispatched one", status: "dispatched", createdAt: ago(2), sentAt: null, deliveredAt: null }),
  message({ contact: CONTACT, body: "Accepted one", status: "accepted", createdAt: ago(1), sentAt: null, deliveredAt: null }),
  message({ contact: CONTACT, body: "Offline one", status: "queued", deviceId: "dev_back", createdAt: ago(0), sentAt: null, deliveredAt: null })
]
let threadMessages: Array<Message> = []
let lastInThread: Message
beforeEach(() => {
  threadMessages = makeThread()
  lastInThread = threadMessages.at(-1) as Message
})

/** The status line under the bubble with this text. */
const statusOf = (body: string) => {
  const bubble = screen.getByText(body)
  const item = bubble.closest("li") as HTMLElement
  return (item.querySelector(".msg-meta") as HTMLElement).textContent
}

describe("Messages inbox", () => {
  it("renders the status of every message state", async () => {
    mockApi({ conversations: [conversation(lastInThread)], thread: threadMessages })
    renderInbox(`/messages/${encodeURIComponent(CONTACT)}`)
    await screen.findByText("Your order #1042 shipped.")

    expect(statusOf("Your order #1042 shipped.")).toMatch(/^Delivered \d/)
    expect(statusOf("Can I change the address?")).toMatch(/^\d{1,2}:\d{2}/)
    expect(statusOf("Sure, reply with it.")).toMatch(/^Sent \d/)
    expect(statusOf("Reminder: tomorrow 9am")).toBe("Failed · No signal")
    expect(statusOf("Queued one")).toBe("Queued")
    expect(statusOf("Dispatched one")).toBe("Sent to phone")
    expect(statusOf("Accepted one")).toBe("Phone is sending")
    expect(statusOf("Offline one")).toBe("Queued · phone offline")
    expect(screen.getByRole("separator").textContent).toBe("Today")
  })

  it("opens a status timeline for a message", async () => {
    mockApi({ conversations: [conversation(lastInThread)], thread: threadMessages })
    const user = userEvent.setup()
    renderInbox(`/messages/${encodeURIComponent(CONTACT)}`)
    await user.click(await screen.findByRole("button", { name: /Failed · No signal/ }))
    const timeline = await screen.findByRole("dialog", { name: "Message status timeline" })
    expect(await within(timeline).findByText("Phone is sending")).toBeTruthy()
    expect(within(timeline).getByText("No signal")).toBeTruthy()
  })

  it("lists conversations with previews, unread badges and SIM labels", async () => {
    const a = message({ contact: "+12125550101", body: "Where is my package?", direction: "inbound", status: "received" })
    const b = message({ contact: "+12125550102", body: "Reminder: appointment", status: "failed", errorCode: "EXPIRED", deviceId: "dev_back" })
    mockApi({ conversations: [conversation(a, { unreadCount: 2 }), conversation(b)] })
    renderInbox("/messages")
    await screen.findByText("Where is my package?")
    const rows = Array.from(document.querySelectorAll<HTMLElement>(".convo-list .convo"))
    expect(rows[0]?.textContent).toContain("+1 212 555 0101")
    expect(within(rows[0] as HTMLElement).getByLabelText("2 unread")).toBeTruthy()
    expect(rows[0]?.textContent).toContain("Support line")
    expect(rows[1]?.textContent).toContain("Failed · Reminder: appointment")
    expect(rows[1]?.textContent).toContain("Back office · SIM 1")
  })

  it("marks the conversation read when it opens", async () => {
    const calls = mockApi({ conversations: [conversation(lastInThread, { unreadCount: 2 })], thread: threadMessages })
    renderInbox(`/messages/${encodeURIComponent(CONTACT)}`)
    await waitFor(() => expect(calls.reads).toEqual([CONTACT]))
  })

  it("sends optimistically and reconciles with the server's message", async () => {
    const calls = mockApi({ conversations: [conversation(threadMessages[1] as Message)], thread: threadMessages.slice(0, 2), holdSends: true })
    const user = userEvent.setup()
    renderInbox(`/messages/${encodeURIComponent(CONTACT)}`)
    const box = await screen.findByLabelText("Message")
    await user.type(box, "On my way")
    await user.keyboard("{Enter}")

    expect(await screen.findByText("Sending…")).toBeTruthy()
    expect(screen.getAllByText("On my way")).toHaveLength(1)
    expect((box as HTMLTextAreaElement).value).toBe("")
    expect(calls.sends).toEqual([
      { to: CONTACT, body: "On my way", from: "sim_support", idempotencyKey: expect.stringMatching(/^dash_/) }
    ])

    const key = String(calls.sends[0]?.idempotencyKey)
    await act(async () => {
      calls.answerSend?.(
        json(message({ id: "msg_server", contact: CONTACT, body: "On my way", status: "dispatched", idempotencyKey: key }), 202)
      )
    })
    await waitFor(() => expect(screen.queryByText("Sending…")).toBeNull())
    expect(screen.getAllByText("On my way")).toHaveLength(1)
    expect(statusOf("On my way")).toBe("Sent to phone")
  })

  it("keeps a refused send as a failed bubble with retry", async () => {
    const calls = mockApi({
      conversations: [conversation(threadMessages[1] as Message)],
      thread: threadMessages.slice(0, 2),
      sendResponse: () => json({ error: "no_device", message: "no phone" }, 409)
    })
    const user = userEvent.setup()
    renderInbox(`/messages/${encodeURIComponent(CONTACT)}`)
    await user.type(await screen.findByLabelText("Message"), "Hello?{Enter}")
    expect((await screen.findByRole("alert")).textContent).toBe("Not sent · No phone can send right now")
    await user.click(screen.getByRole("button", { name: "Retry" }))
    await waitFor(() => expect(calls.sends).toHaveLength(2))
    expect(calls.sends[1]?.idempotencyKey).toBe(calls.sends[0]?.idempotencyKey)
  })

  it("adds a newline with Shift+Enter instead of sending", async () => {
    const calls = mockApi({ conversations: [conversation(threadMessages[1] as Message)], thread: threadMessages.slice(0, 2) })
    const user = userEvent.setup()
    renderInbox(`/messages/${encodeURIComponent(CONTACT)}`)
    const box = (await screen.findByLabelText("Message")) as HTMLTextAreaElement
    await user.type(box, "line one{Shift>}{Enter}{/Shift}line two")
    expect(box.value).toBe("line one\nline two")
    expect(calls.sends).toEqual([])
  })

  it("counts SMS parts for GSM-7 and UCS-2", async () => {
    mockApi({ conversations: [conversation(threadMessages[1] as Message)], thread: threadMessages.slice(0, 2) })
    const user = userEvent.setup()
    renderInbox(`/messages/${encodeURIComponent(CONTACT)}`)
    const box = await screen.findByLabelText("Message")
    const counter = () => (document.getElementById(box.getAttribute("aria-describedby") ?? "") as HTMLElement).textContent
    expect(counter()).toBe("0 / 160 · 1 SMS")
    await user.click(box)
    await user.paste("a".repeat(161))
    expect(counter()).toBe("161 / 306 · 2 SMS")
    await user.clear(box)
    await user.paste("Thanks 👋")
    expect(counter()).toBe("9 / 70 · 1 SMS · Unicode")
    await user.clear(box)
    await user.paste("x".repeat(1601))
    expect(counter()).toBe("1601 / 1600 characters")
    expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true)
  })

  it("lists phones and SIMs in the sender picker, greying SIMs that can't send", async () => {
    mockApi({ conversations: [conversation(threadMessages[1] as Message)], thread: threadMessages.slice(0, 2) })
    const user = userEvent.setup()
    renderInbox(`/messages/${encodeURIComponent(CONTACT)}`)
    const picker = await screen.findByRole("button", { name: /From:/ })
    await waitFor(() => expect(picker.textContent).toContain("Support line"))
    await user.click(picker)
    const menu = screen.getByRole("menu", { name: "Send from" })
    const sales = within(menu).getByRole("menuitemradio", { name: /Sales line/ })
    expect(sales.getAttribute("aria-disabled")).toBe("true")
    expect(sales.textContent).toContain("Sending turned off")
    expect(within(menu).getByText(/Unreachable · seen/)).toBeTruthy()
    await user.click(within(menu).getByRole("menuitemradio", { name: /AT&T/ }))
    expect(screen.getByRole("button", { name: /From:/ }).textContent).toContain("AT&T")
  })

  it("validates the number of a new message before sending", async () => {
    const calls = mockApi({ conversations: [conversation(threadMessages[1] as Message)] })
    const user = userEvent.setup()
    const router = renderInbox("/messages/new")
    const to = await screen.findByLabelText("To")
    await user.type(to, "555 01")
    await user.type(screen.getByLabelText("Message"), "Hi there{Enter}")
    expect(calls.sends).toEqual([])
    expect(to.getAttribute("aria-invalid")).toBe("true")

    await user.clear(to)
    await user.type(to, "+1 (212) 555-0199")
    expect(screen.getByText("Sends to +1 212 555 0199")).toBeTruthy()
    await user.click(screen.getByRole("button", { name: "Send" }))
    expect(calls.sends[0]).toMatchObject({ to: "+12125550199", body: "Hi there", from: "auto" })
    await waitFor(() => expect(router.state.location.pathname).toBe("/messages/%2B12125550199"))
  })

  it("points to pairing when there are no phones", async () => {
    mockApi({ devices: [] })
    renderInbox("/messages")
    expect(await screen.findByRole("heading", { name: "Pair a phone to start texting" })).toBeTruthy()
    expect(screen.getByRole("link", { name: "Pair a phone" }).getAttribute("href")).toBe("/devices")
  })

  it("offers a first text when there are no conversations", async () => {
    mockApi({ conversations: [] })
    const user = userEvent.setup()
    const router = renderInbox("/messages")
    expect(await screen.findByRole("heading", { name: "Send your first text" })).toBeTruthy()
    await user.click(screen.getByRole("button", { name: "New message" }))
    expect(router.state.location.pathname).toBe("/messages/new")
  })

  it("moves through conversations with j and k and focuses search with /", async () => {
    const a = message({ contact: "+12125550101", body: "first", createdAt: ago(1) })
    const b = message({ contact: "+12125550102", body: "second", createdAt: ago(2) })
    mockApi({ conversations: [conversation(a), conversation(b)], thread: [] })
    const user = userEvent.setup()
    const router = renderInbox("/messages")
    await screen.findByText("first", { exact: false })
    Element.prototype.scrollIntoView = vi.fn()
    await user.keyboard("j")
    expect(router.state.location.pathname).toBe("/messages/%2B12125550101")
    ;(document.activeElement as HTMLElement | null)?.blur()
    await user.keyboard("j")
    expect(router.state.location.pathname).toBe("/messages/%2B12125550102")
    ;(document.activeElement as HTMLElement | null)?.blur()
    await user.keyboard("k")
    expect(router.state.location.pathname).toBe("/messages/%2B12125550101")
    ;(document.activeElement as HTMLElement | null)?.blur()
    await user.keyboard("/")
    expect(document.activeElement).toBe(screen.getByLabelText("Search conversations"))
  })
})
