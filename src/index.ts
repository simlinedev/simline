/**
 * Simline Community: one Worker for the API, the phones' WebSockets (DeviceSession Durable
 * Objects) and the dashboard (static assets on the same origin).
 */
import { createWorker, type WorkerEnv } from "./api/worker.js"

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

/** The API and the dashboard share one origin: unless configured, it's the one called. */
const withOrigin = (env: Env, request: Request): Env => {
  if (env.APP_ORIGIN && env.API_ORIGIN) return env
  const origin = env.APP_ORIGIN || env.API_ORIGIN || new URL(request.url).origin
  return { ...env, APP_ORIGIN: origin, API_ORIGIN: origin }
}

export default {
  fetch: (request, env, ctx) => worker.fetch(request, withOrigin(env, request), ctx),
  queue: worker.queue,
  scheduled: worker.scheduled
} satisfies ExportedHandler<Env>
