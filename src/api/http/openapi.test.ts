import { describe, expect, it } from "vitest"
import { openApiSpec } from "./openapi.js"
import { apiRoutes, matchApiRoute } from "./router.js"

describe("openapi.json", () => {
  const spec = openApiSpec("https://api.simline.dev")
  const paths = spec.paths as Record<string, Record<string, unknown>>

  it("documents exactly the routes the router serves", () => {
    const documented = Object.entries(paths)
      .flatMap(([path, ops]) => Object.keys(ops).map((method) => `${method.toUpperCase()} ${path}`))
      .sort()
    // `GET /v1/devices` needs SIMs and presence, so src/devices serves it.
    const served = [...apiRoutes.map((r) => `${r.method} ${r.path}`), "GET /v1/devices"].sort()
    expect(documented).toEqual(served)
  })

  it("only references schemas it defines", () => {
    const refs = [...JSON.stringify(spec).matchAll(/"#\/components\/schemas\/([A-Za-z]+)"/g)].map((m) => m[1])
    const defined = Object.keys(spec.components.schemas)
    for (const ref of refs) expect(defined).toContain(ref)
  })
})

describe("matchApiRoute", () => {
  it("matches templates, extracts params and reports 405", () => {
    const route = matchApiRoute("POST", "/v1/conversations/+251911234567/read")
    expect(route).not.toBeNull()
    expect(route !== null && route !== "method-not-allowed" ? route.params : []).toEqual(["+251911234567"])
    expect(matchApiRoute("PUT", "/v1/messages")).toBe("method-not-allowed")
    expect(matchApiRoute("GET", "/v1/messages/a/b")).toBeNull()
    expect(matchApiRoute("GET", "/v1/auth/me")).toBeNull()
  })
})
