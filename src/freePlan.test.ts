/** wrangler.jsonc stays deployable on the Workers Free plan, with the dashboard on the same origin. */
import { describe, expect, it } from "vitest"
import { experimental_readRawConfig } from "wrangler"

// Run from the folder that holds wrangler.jsonc (vitest's root).
const config = experimental_readRawConfig({ config: "wrangler.jsonc" }).rawConfig
const assets = config.assets ?? {}
const vars = config.vars ?? {}

describe("wrangler.jsonc on the Free plan", () => {
  it("uses no Queues, no AI binding and at most 5 cron triggers", () => {
    expect(config.queues).toBeUndefined()
    expect(config.ai).toBeUndefined()
    expect(config.triggers?.crons?.length ?? 0).toBeLessThanOrEqual(5)
  })

  it("keeps DeviceSession on SQLite storage, the only kind on the Free plan", () => {
    expect(config.durable_objects?.bindings).toEqual([{ name: "DEVICE_SESSION", class_name: "DeviceSession" }])
    expect((config.migrations ?? []).flatMap((m) => m.new_sqlite_classes ?? [])).toContain("DeviceSession")
    expect((config.migrations ?? []).flatMap((m) => m.new_classes ?? [])).toEqual([])
  })

  it("lets Deploy to Cloudflare create the database (no database id checked in)", () => {
    expect((config.d1_databases ?? []).map((d) => d.binding)).toEqual(["DB"])
    expect(config.d1_databases?.[0]?.database_id).toBeUndefined()
  })

  it("serves the dashboard from the same origin and sends API paths to the Worker first", () => {
    expect(assets.binding).toBe("ASSETS")
    expect(assets.not_found_handling).toBe("single-page-application")
    for (const path of ["/v1/*", "/mcp", "/setup", "/health", "/telegram/*"]) expect(assets.run_worker_first).toContain(path)
  })

  it("leaves the origins unset so the Worker uses the URL it was called on", () => {
    expect(vars["APP_ORIGIN"]).toBeUndefined()
    expect(vars["API_ORIGIN"]).toBeUndefined()
  })
})
