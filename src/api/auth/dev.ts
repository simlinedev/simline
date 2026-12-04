/**
 * Dev-only pairing shortcut for running the phone against `wrangler dev` without an
 * account. Honoured only when `ENVIRONMENT === "development"`; everywhere else DEVABC is
 * just an unknown code and the dev token is rejected.
 */
export const DEV_PAIRING_CODE = "DEVABC"
export const DEV_DEVICE_ID = "dev_local"
export const DEV_DEVICE_TOKEN = `sdt_dev_${DEV_DEVICE_ID}`
