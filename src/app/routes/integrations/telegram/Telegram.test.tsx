import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { Role } from "../../../api/schemas"
import { WorkspaceProvider } from "../../../lib/workspace"
import type { TelegramState } from "./api"
import { Telegram } from "./Telegram"

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })

export const notConnected = (over: Partial<TelegramState> = {}): TelegramState => ({
  workspaceId: "ws_1",
  available: true,
  canManage: true,
  connection: null,
  chats: [],
  ...over
})

export const connected = (over: Partial<TelegramState> = {}): TelegramState => ({
  ...notConnected(),
  connection: {
    id: "tgc_1",
    bot: { id: 123456789, username: "okafor_bakery_bot", name: "Okafor Bakery texts", link: "https://t.me/okafor_bakery_bot" },
    settings: { forwardTexts: true, includeText: true, approvals: true, alerts: { deviceOffline: true, webhookDisabled: false, usage: false } },
    timeZone: "America/New_York",
    connectedAt: "2026-11-20T15:00:00.000Z",
    updatedAt: "2026-11-27T15:00:00.000Z"
  },
  chats: [
    {
      id: "tgch_1",
      kind: "private",
      title: "Maya Okafor",
      username: "maya_okafor",
      linkedBy: "Maya Okafor",
      active: true,
      inactiveReason: null,
      linkedAt: "2026-11-20T15:02:00.000Z"
    },
    {
      id: "tgch_2",
      kind: "group",
      title: "Okafor Bakery team",
      username: null,
      linkedBy: "Maya Okafor",
      active: true,
      inactiveReason: null,
      linkedAt: "2026-11-21T09:30:00.000Z"
    }
  ],
  ...over
})

interface Sent {
  readonly method: string
  readonly path: string
  readonly body: unknown
}

const renderPage = (initial: TelegramState, role: Role = "owner") => {
  let state = initial
  const sent: Array<Sent> = []
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), "http://localhost")
      const method = init?.method ?? "GET"
      const body = init?.body === undefined ? undefined : (JSON.parse(String(init.body)) as unknown)
      sent.push({ method, path: url.pathname, body })
      if (url.pathname === "/v1/telegram" && method === "GET") return json(state)
      if (url.pathname === "/v1/telegram/connection" && method === "POST") {
        state = connected({ chats: [] })
        return json(state)
      }
      if (url.pathname === "/v1/telegram/connection" && method === "DELETE") {
        state = notConnected()
        return new Response(null, { status: 204 })
      }
      if (url.pathname === "/v1/telegram/settings" && method === "PATCH" && state.connection) {
        const patch = body as { includeText?: boolean; alerts?: Record<string, boolean> }
        const settings = state.connection.settings
        state = {
          ...state,
          connection: {
            ...state.connection,
            settings: { ...settings, ...patch, alerts: { ...settings.alerts, ...patch.alerts } } as typeof settings
          }
        }
        return json(state)
      }
      if (url.pathname === "/v1/telegram/link-codes") {
        return json(
          {
            code: "Zq3vN1x8KpLw0aRt5YbC2dEf",
            url: "https://t.me/okafor_bakery_bot?start=Zq3vN1x8KpLw0aRt5YbC2dEf",
            groupUrl: "https://t.me/okafor_bakery_bot?startgroup=Zq3vN1x8KpLw0aRt5YbC2dEf",
            groupCommand: "/link Zq3vN1x8KpLw0aRt5YbC2dEf",
            expiresAt: new Date(Date.now() + 15 * 60_000).toISOString()
          },
          201
        )
      }
      if (url.pathname.startsWith("/v1/telegram/chats/") && method === "DELETE") {
        state = { ...state, chats: state.chats.filter((c) => !url.pathname.endsWith(c.id)) }
        return new Response(null, { status: 204 })
      }
      return json({ error: "not_found", message: "unmocked" }, 404)
    })
  )
  const router = createMemoryRouter([{ path: "/integrations/telegram", element: <Telegram /> }], { initialEntries: ["/integrations/telegram"] })
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <WorkspaceProvider user={{ id: "usr_1", email: "maya@example.com", name: "Maya Okafor" }} workspaces={[{ id: "ws_1", name: "Okafor Bakery", role }]}>
        <RouterProvider router={router} />
      </WorkspaceProvider>
    </QueryClientProvider>
  )
  return sent
}

afterEach(() => vi.unstubAllGlobals())

describe("Integrations → Telegram", () => {
  it("connects a bot with a pasted token and then only shows its username", async () => {
    const sent = renderPage(notConnected())
    const token = await screen.findByLabelText("Bot token")
    expect(token).toHaveProperty("type", "password")

    await userEvent.type(token, "not-a-token")
    await userEvent.click(screen.getByRole("button", { name: "Connect bot" }))
    expect(await screen.findByText(/Paste the whole token/)).toBeTruthy()
    expect(sent.some((s) => s.method === "POST")).toBe(false)

    await userEvent.clear(token)
    await userEvent.type(token, "123456789:AAEsecretSECRETsecretSECRET0123456789")
    await userEvent.click(screen.getByRole("button", { name: "Connect bot" }))
    expect(await screen.findByRole("heading", { name: "@okafor_bakery_bot connected" })).toBeTruthy()
    const post = sent.find((s) => s.method === "POST" && s.path === "/v1/telegram/connection")
    expect(post?.body).toMatchObject({ token: "123456789:AAEsecretSECRETsecretSECRET0123456789" })
    expect(document.body.textContent).not.toContain("AAEsecret")
  })

  it("lists linked chats, changes settings and makes a one-time link", async () => {
    const sent = renderPage(connected())
    const chats = await screen.findByRole("list", { name: "Linked chats" })
    expect(within(chats).getAllByRole("listitem")).toHaveLength(2)
    expect(within(chats).getByText("Okafor Bakery team")).toBeTruthy()

    await userEvent.click(screen.getByRole("switch", { name: /Include message text/ }))
    await waitFor(() => expect(sent.find((s) => s.method === "PATCH")?.body).toEqual({ includeText: false }))
    await waitFor(() => expect(screen.getByRole("switch", { name: /Include message text/ })).toHaveProperty("checked", false))
    await userEvent.click(screen.getByRole("switch", { name: /Daily limit almost reached/ }))
    await waitFor(() => expect(sent.filter((s) => s.method === "PATCH").at(-1)?.body).toEqual({ alerts: { usage: true } }))

    await userEvent.click(screen.getByRole("button", { name: "Link a chat" }))
    const dialog = await screen.findByRole("dialog", { name: "Link a chat" })
    expect(within(dialog).getByRole("link", { name: "Open in Telegram" }).getAttribute("href")).toBe(
      "https://t.me/okafor_bakery_bot?start=Zq3vN1x8KpLw0aRt5YbC2dEf"
    )
    expect(within(dialog).getByText("/link Zq3vN1x8KpLw0aRt5YbC2dEf")).toBeTruthy()
    expect(within(dialog).getByText(/Expires in/)).toBeTruthy()
  })

  it("removes a chat and disconnects after confirming", async () => {
    const sent = renderPage(connected())
    await userEvent.click(await screen.findByRole("button", { name: "Remove Okafor Bakery team" }))
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove" }))
    await waitFor(() => expect(sent.some((s) => s.method === "DELETE" && s.path === "/v1/telegram/chats/tgch_2")).toBe(true))
    await waitFor(() => expect(screen.queryByText("Okafor Bakery team")).toBeNull())

    await userEvent.click(screen.getByRole("button", { name: "Disconnect" }))
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Disconnect" }))
    expect(await screen.findByRole("heading", { name: "Connect your bot" })).toBeTruthy()
  })

  it("shows members the connection without the controls", async () => {
    renderPage(connected({ canManage: false }), "member")
    expect(await screen.findByText("Only workspace owners can change these.")).toBeTruthy()
    expect(screen.getByRole("switch", { name: /New texts/ })).toHaveProperty("disabled", true)
    expect(screen.queryByRole("button", { name: "Disconnect" })).toBeNull()
    expect(screen.queryByRole("button", { name: /Remove/ })).toBeNull()
    // Members can still link themselves.
    expect(screen.getByRole("button", { name: "Link a chat" })).toBeTruthy()
  })

  it("marks chats the bot can't reach", async () => {
    renderPage(connected({ chats: [{ ...connected().chats[0]!, active: false, inactiveReason: "blocked" }] }))
    expect(await screen.findByText("Not reachable")).toBeTruthy()
    expect(screen.getByText(/Blocked the bot/)).toBeTruthy()
  })
})
