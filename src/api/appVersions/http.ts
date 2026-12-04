import type { Env } from "../env.js"
import { appVersionPolicy } from "./policy.js"

/** Public, cacheable for 5 minutes (a policy change reaches clients within that). */
const CACHE = "public, max-age=300"

const headers = { "Cache-Control": CACHE, "Access-Control-Allow-Origin": "*" }

/**
 * `GET /health` → `{ ok: true, app: AppVersionPolicy }` (the `ok` field is unchanged for
 * monitors) and `GET /v1/app/version` → `AppVersionPolicy`. No auth. Simline for Mac checks it
 * at startup; the dashboard and anyone else may read it. Null for any other path.
 */
export const handleAppVersionRequest = (request: Request, env: Env): Response | null => {
  const { pathname } = new URL(request.url)
  if (pathname !== "/health" && pathname !== "/v1/app/version") return null
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...headers, "Access-Control-Allow-Methods": "GET" } })
  const policy = appVersionPolicy(env.APP_VERSION_POLICY)
  return Response.json(pathname === "/health" ? { ok: true, app: policy } : policy, { headers })
}
