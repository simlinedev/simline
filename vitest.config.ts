/// <reference types="vitest/config" />
import react from "@vitejs/plugin-react"
import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    projects: [
      { test: { name: "api", include: ["src/*.test.ts", "src/api/**/*.test.ts", "src/protocol/**/*.test.ts"], environment: "node" } },
      {
        plugins: [react()],
        test: { name: "dashboard", include: ["src/app/**/*.test.{ts,tsx}"], environment: "jsdom", setupFiles: ["./src/app/test/setup.ts"], css: false }
      }
    ]
  }
})
