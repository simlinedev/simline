import react from "@vitejs/plugin-react"
import { defineConfig, loadEnv } from "vite"

/** The dashboard (src/app), built into dist/ and served by the Worker from the same origin. */
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "")
  // `pnpm dev:dashboard` calls the API through this proxy (same origin, so the session cookie
  // works on localhost). Point it at `wrangler dev` (default) or another server.
  const proxyTarget = env.API_PROXY_TARGET ?? "http://localhost:8787"
  return {
    plugins: [react()],
    server: {
      port: 5173,
      proxy: {
        // Run the API with APP_ORIGIN=http://localhost:5173 so it accepts cookie-authenticated writes.
        "/v1": { target: proxyTarget, changeOrigin: true }
      }
    },
    build: { outDir: "dist", emptyOutDir: true }
  }
})
