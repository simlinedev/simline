/**
 * Device events without the `DEVICE_EVENTS` queue: the DeviceSession writes them to D1 itself,
 * through the same handler as the queue consumer (`messages/consumer.ts`), with the same hooks
 * (Telegram, notification emails). Saves three queue operations per event.
 */
import type { Env } from "../env.js"
import { handleDeviceEventsNow, mergeInboundHooks } from "../messages/consumer.js"
import { notificationsHook } from "../notifications/background.js"
import { telegramHook } from "../telegram/sweep.js"

export const deliverDeviceEventsNow = (events: ReadonlyArray<unknown>, env: Env, waitUntil: (promise: Promise<unknown>) => void): Promise<void> =>
  handleDeviceEventsNow(events, env, mergeInboundHooks(telegramHook(env, waitUntil), notificationsHook(env, waitUntil)), waitUntil)
