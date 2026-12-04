import { afterAll, beforeAll, expect, it } from "vitest"
import { DEV_DEVICE_ID, DEV_DEVICE_TOKEN, DEV_PAIRING_CODE } from "./dev.js"
import { type Harness, startHarness } from "./testing/harness.js"

// The "test" environment rejecting DEVABC is covered in pairing.integration.test.ts.
let h: Harness

beforeAll(async () => {
  h = await startHarness("development")
}, 120_000)
afterAll(() => h?.server.close())

it("accepts the dev pairing code and dev token when ENVIRONMENT=development", async () => {
  const res = await h.claim(DEV_PAIRING_CODE)
  expect(res.status).toBe(200)
  const body = (await res.json()) as { deviceId: string; deviceToken: string }
  expect(body).toMatchObject({ deviceId: DEV_DEVICE_ID, deviceToken: DEV_DEVICE_TOKEN })
  expect((await h.connect(DEV_DEVICE_TOKEN)).status).toBe(426)
})

it("still pairs real codes in development", async () => {
  const cookie = await h.signIn(`dev-${Date.now()}@example.com`)
  const device = await h.pairDevice(cookie)
  expect((await h.connect(device.deviceToken)).status).toBe(426)
})
