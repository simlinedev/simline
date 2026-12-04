/**
 * The test Worker's route for device events (`testing/worker.ts`): `POST` a JSON array and it is
 * processed like a DeviceSession without a queue does. Only with ENVIRONMENT=test.
 */
export const TEST_DEVICE_EVENTS_PATH = "/__test/device-events"
