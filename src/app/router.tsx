import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query"
import { createBrowserRouter, Navigate, redirect, type RouteObject } from "react-router"
import { api, isApiError } from "./api/client"
import { meQuery } from "./api/queries"
import { Account } from "./routes/Account"
import { Agents } from "./routes/agents/Agents"
import { Approvals } from "./routes/agents/Approvals"
import { AppLayout } from "./routes/AppLayout"
import { extensions } from "./extensions"
import { Developers } from "./routes/developers/Developers"
import { DeviceDetail } from "./routes/DeviceDetail"
import { Telegram } from "./routes/integrations/telegram/Telegram"
import { Devices } from "./routes/Devices"
import { Members } from "./routes/Members"
import { Landing } from "./routes/messages/Landing"
import { Messages } from "./routes/messages/Messages"
import { EmailPreferences } from "./routes/onboarding/EmailPreferences"
import { Onboarding } from "./routes/onboarding/Onboarding"
import { NotFound, RouteError } from "./routes/RouteError"
import { SignIn } from "./routes/SignIn"

/** Blank while the first loader checks the session (usually one quick request). */
const Booting = () => <div className="center-state" aria-busy="true" aria-label="Loading Simline" />

const isUnauthorized = (error: unknown) => isApiError(error) && error.status === 401

/** A 401 anywhere means the session ended: go to sign-in (once). */
export const createQueryClient = (onUnauthorized: () => void) =>
  new QueryClient({
    queryCache: new QueryCache({
      onError: (error) => {
        if (isUnauthorized(error)) onUnauthorized()
      }
    }),
    mutationCache: new MutationCache({
      onError: (error) => {
        if (isUnauthorized(error)) onUnauthorized()
      }
    }),
    defaultOptions: {
      queries: {
        // 4xx won't fix itself; retry network blips and 5xx twice.
        retry: (count, error) => count < 2 && !(isApiError(error) && error.status >= 400 && error.status < 500),
        refetchOnWindowFocus: true
      }
    }
  })

export const createRoutes = (queryClient: QueryClient): Array<RouteObject> => [
  {
    path: "/sign-in",
    element: <SignIn />,
    errorElement: <RouteError />,
    hydrateFallbackElement: <Booting />,
    // Already signed in: go straight in. Always asks the API (outside the query cache, so
    // its 401 isn't treated as "session ended"), never trusts a cached session.
    loader: async ({ request }) => {
      const me = await api.me(request.signal).catch(() => null)
      if (!me) return null
      queryClient.setQueryData(meQuery.queryKey, me)
      return redirect("/")
    }
  },
  {
    path: "/",
    element: <AppLayout />,
    errorElement: <RouteError />,
    hydrateFallbackElement: <Booting />,
    loader: async () => {
      try {
        await queryClient.ensureQueryData(meQuery)
        return null
      } catch (error) {
        if (isUnauthorized(error)) return redirect("/sign-in")
        throw error
      }
    },
    children: [
      // The "Get started" checklist until done or hidden; then Messages once a phone is paired, else Devices.
      { index: true, element: <Landing /> },
      { path: "onboarding", element: <Onboarding /> },
      // `new` and `:contact` render inside the inbox (it reads the params), so the list keeps its state.
      { path: "messages", element: <Messages />, children: [{ path: "new" }, { path: ":contact" }] },
      { path: "devices", element: <Devices /> },
      { path: "devices/:deviceId", element: <DeviceDetail /> },
      { path: "members", element: <Members /> },
      { path: "agents/:agentId?", element: <Agents /> },
      { path: "approvals", element: <Approvals /> },
      { path: "integrations", element: <Navigate to="/integrations/telegram" replace /> },
      { path: "integrations/telegram", element: <Telegram /> },
      { path: "developers", element: <Developers /> },
      { path: "account", element: <Account /> },
      { path: "account/notifications", element: <EmailPreferences /> },
      ...extensions.routes
    ]
  },
  { path: "*", element: <NotFound /> }
]

export const createAppRouter = () => {
  // The query client's 401 handler needs the router, which needs the query client.
  let router: ReturnType<typeof createBrowserRouter> | null = null
  const queryClient = createQueryClient(() => {
    // Loaders handle 401s during navigation themselves (the layout loader redirects).
    if (!router || router.state.navigation.state !== "idle") return
    if (router.state.location.pathname !== "/sign-in") void router.navigate("/sign-in", { replace: true })
  })
  router = createBrowserRouter(createRoutes(queryClient))
  return { router, queryClient }
}
