import "@fontsource-variable/figtree"
import "@fontsource-variable/jetbrains-mono"
import "./styles/tokens.css"
import "./styles/app.css"
import { QueryClientProvider } from "@tanstack/react-query"
import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { RouterProvider } from "react-router"
import { createAppRouter } from "./router"

const { router, queryClient } = createAppRouter()

const root = document.getElementById("root")
if (!root) throw new Error("#root missing")

createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>
)
