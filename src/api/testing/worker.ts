/** The core Worker with nothing added: what the integration tests run (wrangler.jsonc, `main` replaced). */
import { deliverDeviceEventsNow } from "../device/inlineEvents.js"
import { createWorker } from "../worker.js"
import { TEST_DEVICE_EVENTS_PATH } from "./deviceEvents.js"

export { DeviceSession } from "../device/DeviceSession.js"


export default createWorker({
  first: [
    async (request, env, ctx) => {
      if (env.ENVIRONMENT !== "test" || new URL(request.url).pathname !== TEST_DEVICE_EVENTS_PATH || request.method !== "POST") return null
      const events = (await request.json()) as ReadonlyArray<unknown>
      await deliverDeviceEventsNow(events, env, (promise) => ctx.waitUntil(promise))
      return new Response(null, { status: 204 })
    }
  ]
})
