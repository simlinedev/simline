import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { SignIn } from "./SignIn"

const notConfigured = () =>
  new Response(JSON.stringify({ error: "not_configured", message: "Server is not configured for this action" }), {
    status: 500,
    headers: { "Content-Type": "application/json" }
  })

/** Requests other than `GET /v1/auth/options` (which the page makes on its own). */
const signInCalls = (mock: { readonly mock: { readonly calls: ReadonlyArray<ReadonlyArray<unknown>> } }) =>
  mock.mock.calls.filter(([url]) => !String(url).endsWith("/v1/auth/options"))

const renderSignIn = () => {
  const router = createMemoryRouter([{ path: "/sign-in", element: <SignIn /> }], { initialEntries: ["/sign-in"] })
  const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
  return render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  )
}

beforeEach(() => {
  // Turnstile passes straight away.
  window.turnstile = {
    render: (_el, options) => {
      options.callback("XXXX.DUMMY.TOKEN.XXXX")
      return "widget-1"
    },
    reset: vi.fn(),
    remove: vi.fn()
  }
})

afterEach(() => {
  delete window.turnstile
  vi.unstubAllGlobals()
})

describe("SignIn", () => {
  it("explains inline when email sign-in isn't configured on the server", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => notConfigured())
    vi.stubGlobal("fetch", fetchMock)
    const user = userEvent.setup()
    renderSignIn()

    await user.type(screen.getByLabelText("Email"), "maya@example.com")
    await user.click(await screen.findByRole("button", { name: "Email me a sign-in link" }))

    expect((await screen.findByRole("alert")).textContent).toMatch(/Email sign-in isn't available yet/)
    const [url, init] = (signInCalls(fetchMock)[0] ?? []) as [unknown, RequestInit | undefined]
    expect(String(url)).toMatch(/\/v1\/auth\/email$/)
    expect(JSON.parse(String(init?.body))).toEqual({ email: "maya@example.com", turnstileToken: "XXXX.DUMMY.TOKEN.XXXX" })
    // The form is still there to try again.
    expect(screen.getByLabelText("Email")).toBeTruthy()
  })

  it("shows where the link went after a successful request", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ ok: true }), { status: 202 })))
    const user = userEvent.setup()
    renderSignIn()

    await user.type(screen.getByLabelText("Email"), "maya@example.com")
    await user.click(await screen.findByRole("button", { name: "Email me a sign-in link" }))

    expect(await screen.findByRole("heading", { name: "Check your email" })).toBeTruthy()
    expect(screen.getByText("maya@example.com")).toBeTruthy()
  })

  it("doesn't send an invalid address", async () => {
    const fetchMock = vi.fn<typeof fetch>()
    vi.stubGlobal("fetch", fetchMock)
    const user = userEvent.setup()
    renderSignIn()

    await user.type(screen.getByLabelText("Email"), "maya@")
    await user.click(await screen.findByRole("button", { name: "Email me a sign-in link" }))

    expect(screen.getByText(/Enter an email address/)).toBeTruthy()
    expect(signInCalls(fetchMock)).toEqual([])
  })

  it("keeps the person on the page when a sign-in provider isn't configured", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => notConfigured()))
    const user = userEvent.setup()
    renderSignIn()

    await user.click(screen.getByRole("button", { name: "Continue with GitHub" }))

    expect((await screen.findByRole("alert")).textContent).toMatch(/GitHub sign-in isn't available yet/)
  })
})
