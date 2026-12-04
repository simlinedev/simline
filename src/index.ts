/**
 * Simline Community: one Worker for the API, the phones' WebSockets (DeviceSession Durable
 * Objects) and the dashboard (static assets on the same origin).
 */
import { createWorker, type WorkerEnv } from "./api/worker.js"
import { withAndroidReleases } from "./appUpdates.js"

export { DeviceSession } from "./api/device/DeviceSession.js"

interface Assets {
  readonly ASSETS: Fetcher
}

type Env = WorkerEnv & Assets

/** API paths (wrangler.jsonc `run_worker_first`): an unknown one is a 404, never the dashboard. */
const API_PATH = /^\/(v1|mcp|setup|health|telegram)(\/|$)/

const worker = createWorker<Env>({
  // Everything that isn't an API path or a file is the dashboard (single-page app).
  otherwise: (request, env) =>
    API_PATH.test(new URL(request.url).pathname)
      ? Response.json({ error: "not_found", message: "Not found" }, { status: 404 })
      : env.ASSETS.fetch(request)
})

/**
 * The API and the dashboard share one origin: unless configured, it's the one called. Pairing QR
 * codes name this server (`simline://pair?code=…&server=…`), so the app knows where to connect.
 * App update links point to the Community app's releases (./appUpdates).
 */
const withOrigin = (env: Env, request: Request): Env => {
  const pairing = { PAIRING_QR: env.PAIRING_QR ?? "server", APP_VERSION_POLICY: withAndroidReleases(env.APP_VERSION_POLICY) }
  if (env.APP_ORIGIN && env.API_ORIGIN) return { ...env, ...pairing }
  const origin = env.APP_ORIGIN || env.API_ORIGIN || new URL(request.url).origin
  return { ...env, ...pairing, APP_ORIGIN: origin, API_ORIGIN: origin }
}

export default {
  fetch: (request, env, ctx) => worker.fetch(request, withOrigin(env, request), ctx),
  queue: worker.queue,
  scheduled: worker.scheduled
} satisfies ExportedHandler<Env>
