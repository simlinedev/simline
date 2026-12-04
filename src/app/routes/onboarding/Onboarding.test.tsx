import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { ReactNode } from "react"
import { createMemoryRouter, Outlet, RouterProvider } from "react-router"
import { afterEach, describe, expect, it, vi } from "vitest"
import { WorkspaceProvider } from "../../lib/workspace"
import { Account } from "../Account"
import { Landing } from "../messages/Landing"
import { EmailPreferences } from "./EmailPreferences"
import { createFakeApi } from "./fixtures"
import { GetStartedNavLink } from "./GetStartedNavLink"
import { Onboarding } from "./Onboarding"
import { ANDROID_APP_URL } from "../../lib/config"

const Frame = () => (
  <>
    <nav aria-label="Main">
      <GetStartedNavLink workspaceId="ws_1" icon={null} />
    </nav>
    <Outlet />
  </>
)

const setup = (opts: Parameters<typeof createFakeApi>[0] = {}, path = "/onboarding") => {
  const api = createFakeApi(opts)
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(api.handle))
  const user = userEvent.setup()
  const page = (name: string): ReactNode => <h1>{name}</h1>
  const router = createMemoryRouter(
    [
      {
        path: "/",
        element: <Frame />,
        children: [
          { index: true, element: <Landing /> },
          { path: "onboarding", element: <Onboarding /> },
          { path: "account", element: <Account /> },
          { path: "account/notifications", element: <EmailPreferences /> },
          { path: "messages", element: page("Messages page") },
          { path: "devices", element: page("Devices page") }
        ]
      }
    ],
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
  return { api, user, router }
}

const steps = () => within(screen.getByRole("region", { name: "Your first text" })).getAllByRole("listitem")

afterEach(() => vi.unstubAllGlobals())

describe("Get started checklist", () => {
  it("starts on step 1 with the Android app and the Mac option, and shows progress in the sidebar", async () => {
    setup()
    expect(await screen.findByText("0 of 3 done")).toBeTruthy()
    expect(screen.getByRole("progressbar", { name: "Checklist progress" }).getAttribute("aria-valuenow")).toBe("0")
    const [install, pair, test] = steps()
    expect(within(install!).getByRole("button", { name: /Install the app/ }).getAttribute("aria-expanded")).toBe("true")
    expect(within(install!).getByRole("link", { name: "Get the Android app" }).getAttribute("href")).toBe(
      ANDROID_APP_URL
    )
    expect(within(install!).getByRole("link", { name: "Get Simline for Mac" })).toBeTruthy()
    expect(within(pair!).getByText("To do")).toBeTruthy()
    expect(within(test!).getByText("To do")).toBeTruthy()
    const nav = screen.getByRole("navigation", { name: "Main" })
    expect(within(nav).getByRole("link", { name: /Get started/ }).textContent).toContain("0/3")
  })

  it("moves on to pairing, which opens the pair dialog", async () => {
    const { user } = setup()
    await screen.findByText("0 of 3 done")
    await user.click(screen.getByRole("button", { name: /Installed\? Pair it/ }))
    await user.click(within(steps()[1]!).getByRole("button", { name: "Pair a phone" }))
    expect(await screen.findByRole("dialog")).toBeTruthy()
  })

  it("sends a test text from the paired phone and ticks the step when it's delivered", async () => {
    const { api, user } = setup({ steps: { app: true, phone: true } })
    expect(await screen.findByText("2 of 3 done")).toBeTruthy()
    const [install, pair, test] = steps()
    expect(within(install!).getByText("Done")).toBeTruthy()
    expect(within(pair!).getByText("Done")).toBeTruthy()
    const form = within(test!).getByRole("form", { name: "Send yourself a test text" })
    // The number is required and needs a country code.
    await user.click(within(form).getByRole("button", { name: "Send" }))
    expect(within(form).getByText("Enter your mobile number.")).toBeTruthy()
    await user.type(within(form).getByLabelText("Your number"), "+1 212 555 0142")
    await user.click(within(form).getByRole("button", { name: "Send" }))
    await waitFor(() => expect(api.calls.some((c) => c.method === "POST" && c.path === "/v1/messages")).toBe(true))
    const post = api.calls.find((c) => c.method === "POST" && c.path === "/v1/messages")
    expect(post?.body).toMatchObject({ to: "+12125550142", body: "Hello from Simline", from: "auto" })
    expect(await screen.findByText(/Delivered to/)).toBeTruthy()
    // The checklist re-reads the server, which now has a delivered text.
    expect(await screen.findByRole("heading", { name: "You're all set" })).toBeTruthy()
    expect(screen.getByText("3 of 3 done")).toBeTruthy()
    expect(screen.queryByRole("link", { name: /Get started/ })).toBeNull()
  })

  it("can't send a test text before a phone is paired", async () => {
    setup({ steps: {} })
    await screen.findByText("0 of 3 done")
    await userEvent.click(within(steps()[2]!).getByRole("button", { name: /Send yourself a test text/ }))
    expect(screen.getByText("Pair a phone first; then this sends from it.")).toBeTruthy()
    expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true)
  })

  it("marks optional next steps done from real data", async () => {
    setup({ steps: { app: true, phone: true, testText: true, apiKey: true, teammate: true } })
    const next = within(await screen.findByRole("region", { name: "Next steps" }))
    expect(next.getByRole("link", { name: /Create an API key\s*\(done\)/ }).getAttribute("href")).toBe("/developers")
    expect(next.getByRole("link", { name: /Connect an AI agent/ }).textContent).not.toContain("(done)")
    expect(next.getByRole("link", { name: /Connect Telegram/ }).getAttribute("href")).toBe("/integrations/telegram")
    expect(next.getByRole("link", { name: /Invite a teammate\s*\(done\)/ })).toBeTruthy()
  })

  it("can be hidden, then shown again from Account", async () => {
    const { api, user, router } = setup()
    await screen.findByText("0 of 3 done")
    await user.click(screen.getByRole("button", { name: "Hide checklist" }))
    await waitFor(() => expect(api.calls.some((c) => c.path === "/v1/onboarding/dismiss")).toBe(true))
    // Hidden: the landing page goes on to Devices (no phone yet) and the sidebar entry is gone.
    expect(await screen.findByRole("heading", { name: "Devices page" })).toBeTruthy()
    expect(screen.queryByRole("link", { name: /Get started/ })).toBeNull()

    await router.navigate("/account")
    await user.click(await screen.findByRole("button", { name: "Show the checklist" }))
    await waitFor(() => expect(api.calls.some((c) => c.path === "/v1/onboarding/reopen")).toBe(true))
    expect(await screen.findByText("0 of 3 done")).toBeTruthy()
    expect(router.state.location.pathname).toBe("/onboarding")
  })

  it("offers to show itself again when opened while hidden", async () => {
    const { user, api } = setup({ dismissedAt: "2026-11-27T10:00:00.000Z" })
    expect(await screen.findByText("This checklist is hidden from your dashboard.")).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Hide checklist" })).toBeNull()
    await user.click(screen.getByRole("button", { name: "Show it again" }))
    await waitFor(() => expect(api.calls.some((c) => c.path === "/v1/onboarding/reopen")).toBe(true))
    expect(await screen.findByRole("button", { name: "Hide checklist" })).toBeTruthy()
  })
})

describe("dashboard landing", () => {
  it("opens the checklist until it's done", async () => {
    setup({}, "/")
    expect(await screen.findByText("0 of 3 done")).toBeTruthy()
  })

  it("opens Messages once the checklist is done", async () => {
    setup({ steps: { app: true, phone: true, testText: true } }, "/")
    expect(await screen.findByRole("heading", { name: "Messages page" })).toBeTruthy()
  })

  it("opens Messages when a paired workspace hid the checklist", async () => {
    setup({ steps: { app: true, phone: true }, dismissedAt: "2026-11-27T10:00:00.000Z" }, "/")
    expect(await screen.findByRole("heading", { name: "Messages page" })).toBeTruthy()
  })
})

describe("email preferences", () => {
  it("shows each category with its setting and saves a change", async () => {
    const { api, user } = setup({}, "/account/notifications")
    expect(await screen.findByText("maya@example.com")).toBeTruthy()
    const weekly = screen.getByRole("switch", { name: /Weekly summary/ }) as HTMLInputElement
    expect(weekly.checked).toBe(false)
    expect((screen.getByRole("switch", { name: /Phone alerts/ }) as HTMLInputElement).checked).toBe(true)
    await user.click(weekly)
    await waitFor(() => expect(api.calls.find((c) => c.method === "PATCH")?.body).toEqual({ weeklySummary: true }))
    await waitFor(() => expect((screen.getByRole("switch", { name: /Weekly summary/ }) as HTMLInputElement).checked).toBe(true))
    expect(screen.getByText(/Sign-in links and notices about your account/)).toBeTruthy()
  })

  it("is linked from Account", async () => {
    setup({}, "/account")
    expect((await screen.findByRole("link", { name: "Email preferences" })).getAttribute("href")).toBe("/account/notifications")
  })
})
