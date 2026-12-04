import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { ReactNode } from "react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, describe, expect, it, vi } from "vitest"
import { AgentDetail } from "./AgentDetail"
import { type Agent, type Approval, agentKeys, DEFAULT_POLICY } from "./api"
import { ApprovalCard } from "./Approvals"
import { CreateAgentDialog } from "./CreateAgentDialog"
import { fromForm, toForm } from "./PolicyEditor"
import { KEY_PLACEHOLDER, MCP_URL } from "./snippets"

const KEY = "sl_agent_x7QaV3kq9Lr2Wm8TnB4cYh6PdJ1sF5gZ0eUoA"
const WS = "ws_acme"

const agent: Agent = {
  id: "agt_1",
  workspaceId: WS,
  name: "Claude Desktop",
  keyPrefix: "sl_agent_x7Qa",
  policy: DEFAULT_POLICY,
  enabled: true,
  createdBy: "usr_maya",
  createdAt: "2026-11-20T10:00:00.000Z",
  updatedAt: "2026-11-20T10:00:00.000Z",
  lastUsedAt: null,
  sentLast24h: 0,
  pendingApprovals: 0
}

const approval: Approval = {
  id: "apr_1",
  workspaceId: WS,
  agentId: "agt_1",
  agentName: "Support concierge",
  contact: "+251965550199",
  body: "Your replacement part arrives Friday.",
  originalBody: null,
  from: null,
  reasons: ["+251965550199 has never texted you; this agent may only reply to people who texted first"],
  status: "pending",
  messageId: null,
  error: null,
  decidedBy: null,
  decidedAt: null,
  createdAt: new Date(Date.now() - 60_000).toISOString(),
  expiresAt: new Date(Date.now() + 59 * 60_000).toISOString()
}

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })

const renderWith = (ui: ReactNode, queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } })) => {
  const router = createMemoryRouter([{ path: "*", element: ui }], { initialEntries: ["/agents"] })
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  )
  return { queryClient, router }
}

afterEach(() => vi.unstubAllGlobals())

describe("CreateAgentDialog", () => {
  it("creates the agent, reveals the key once with ready-to-paste config, and never caches the key", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse({ ...agent, key: KEY }, 201))
    vi.stubGlobal("fetch", fetchMock)
    const onCreated = vi.fn()
    const user = userEvent.setup()
    const { queryClient } = renderWith(<CreateAgentDialog workspaceId={WS} onClose={() => {}} onCreated={onCreated} />)

    await user.type(screen.getByLabelText("Name"), "Claude Desktop")
    await user.click(screen.getByLabelText(/Ask outside the rules/))
    await user.click(screen.getByRole("button", { name: "Create agent" }))

    expect((await screen.findByTestId("agent-key")).textContent).toBe(KEY)
    expect(screen.getByText(/can't be shown again/)).toBeTruthy()
    const [url, init] = fetchMock.mock.calls[0] ?? []
    expect(String(url)).toMatch(/\/v1\/agents$/)
    expect(JSON.parse(String(init?.body))).toMatchObject({ name: "Claude Desktop", workspaceId: WS, policy: { approval: "rules" } })
    expect(onCreated).toHaveBeenCalledWith("agt_1")

    // Claude Desktop config by default, with the key and the MCP URL.
    const code = () => screen.getByTestId("snippet-code").textContent ?? ""
    expect(code()).toContain(KEY)
    expect(code()).toContain(MCP_URL)
    expect(code()).toContain("mcp-remote")
    await user.click(screen.getByRole("tab", { name: "Claude Code" }))
    expect(code()).toBe(`claude mcp add --transport http simline ${MCP_URL} \\\n  --header "Authorization: Bearer ${KEY}"`)
    await user.click(screen.getByRole("tab", { name: "Cursor" }))
    expect(JSON.parse(code())).toEqual({ mcpServers: { simline: { url: MCP_URL, headers: { Authorization: `Bearer ${KEY}` } } } })

    // The list cache gets the agent without its key.
    const cached = queryClient.getQueryData<ReadonlyArray<Agent>>(agentKeys.agents(WS))
    expect(cached?.[0]?.id).toBe("agt_1")
    expect(JSON.stringify(cached)).not.toContain(KEY)
  })

  it("afterwards the agent page only shows the key prefix and a placeholder", () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => jsonResponse({})))
    renderWith(<AgentDetail workspaceId={WS} agent={agent} devices={[]} />)
    expect(document.body.textContent).not.toContain(KEY)
    expect(screen.getByText(`${agent.keyPrefix}…`)).toBeTruthy()
    expect(screen.getByTestId("snippet-code").textContent).toContain(KEY_PLACEHOLDER)
  })
})

describe("ApprovalCard", () => {
  const setup = (response: () => Response = () => jsonResponse({ approval: { ...approval, status: "approved" } })) => {
    const fetchMock = vi.fn<typeof fetch>(async () => response())
    vi.stubGlobal("fetch", fetchMock)
    renderWith(<ApprovalCard workspaceId={WS} approval={approval} />)
    return { fetchMock, user: userEvent.setup() }
  }
  const call = (fetchMock: ReturnType<typeof vi.fn<typeof fetch>>) => {
    const [url, init] = fetchMock.mock.calls[0] ?? []
    return { url: String(url), body: JSON.parse(String(init?.body)) as unknown, method: init?.method }
  }

  it("shows who asks, the number, the text and why it needs you", () => {
    setup()
    expect(screen.getByText("Support concierge")).toBeTruthy()
    expect(screen.getByText("+251965550199")).toBeTruthy()
    expect(screen.getByText("Your replacement part arrives Friday.")).toBeTruthy()
    expect(within(screen.getByRole("list", { name: "Outside its rules" })).getByText(/never texted you/)).toBeTruthy()
  })

  it("approve sends the text as written", async () => {
    const { fetchMock, user } = setup()
    await user.click(screen.getByRole("button", { name: "Approve & send" }))
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled())
    expect(call(fetchMock)).toEqual({ url: `/v1/approvals/apr_1/approve?workspaceId=${WS}`, body: {}, method: "POST" })
  })

  it("edit, then send the edited text", async () => {
    const { fetchMock, user } = setup()
    await user.click(screen.getByRole("button", { name: "Edit" }))
    const box = screen.getByLabelText("Text to send")
    await user.clear(box)
    await user.type(box, "Your part arrives Friday. Reply YES to confirm.")
    await user.click(screen.getByRole("button", { name: "Send edited text" }))
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled())
    expect(call(fetchMock).body).toEqual({ body: "Your part arrives Friday. Reply YES to confirm." })
  })

  it("deny", async () => {
    const { fetchMock, user } = setup(() => jsonResponse({ approval: { ...approval, status: "denied" } }))
    await user.click(screen.getByRole("button", { name: "Deny" }))
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled())
    expect(call(fetchMock).url).toBe(`/v1/approvals/apr_1/deny?workspaceId=${WS}`)
  })

  it("explains when someone else already decided", async () => {
    const { user } = setup(() => jsonResponse({ error: "approval_closed", message: "This approval is already approved" }, 409))
    await user.click(screen.getByRole("button", { name: "Approve & send" }))
    expect((await screen.findByRole("alert")).textContent).toMatch(/already decided this, or it expired/)
  })
})

describe("policy form", () => {
  it("round-trips a policy", () => {
    const policy = {
      approval: "rules" as const,
      rules: {
        contacts: "list" as const,
        allowedContacts: ["+14155550123"],
        maxPerHour: 5,
        senders: [{ deviceId: "dev_a", simSlot: 1 }],
        quietHours: { start: "22:00", end: "07:00", timezone: "Africa/Addis_Ababa" }
      }
    }
    expect(fromForm(toForm(policy))).toEqual({ policy })
  })

  it("flags numbers without a country code and bad limits", () => {
    const form = { ...toForm(DEFAULT_POLICY), contacts: "list" as const, contactList: "0911234567", maxPerHour: "0" }
    const result = fromForm(form)
    expect("errors" in result && result.errors.contactList).toMatch(/international format/)
    expect("errors" in result && result.errors.maxPerHour).toBeTruthy()
  })

  it("accepts spaced and dashed numbers and empty limit", () => {
    const form = { ...toForm(DEFAULT_POLICY), contacts: "list" as const, contactList: "+1 (415) 555-0123\n+251911234567", maxPerHour: "" }
    expect(fromForm(form)).toMatchObject({ policy: { rules: { allowedContacts: ["+14155550123", "+251911234567"], maxPerHour: null } } })
  })
})
