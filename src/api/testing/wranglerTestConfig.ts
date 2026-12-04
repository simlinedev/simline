import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

/** The API Worker without the dashboard: what the integration tests run. */
export const CORE_TEST_MAIN = "src/api/testing/worker.ts"

/**
 * Writes the root wrangler.jsonc with `main` set to `main` (relative to the repo root) and
 * without the dashboard assets (with test email senders), and returns its absolute path. The copy sits next to the
 * original (`wrangler.test.<entry>.generated.jsonc`, gitignored) so relative paths still resolve.
 */
export const writeWranglerTestConfig = (main: string = CORE_TEST_MAIN): string => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..")
  const source = join(root, "wrangler.jsonc")
  const target = join(root, `wrangler.test.${basename(main).replace(/\.ts$/, "")}.generated.jsonc`)
  const text = readFileSync(source, "utf8")
  const withoutAssets = text.replace(/^\s*"assets"\s*:\s*\{[^}]*\},?\s*$/m, "")
  if (withoutAssets === text) throw new Error("wrangler.jsonc: no assets block")
  // Senders for the fake email provider the tests read (EMAIL_FROM is commented out by default).
  const withSenders = withoutAssets.replace(/"vars"\s*:\s*\{/, '"vars": { "EMAIL_FROM": "Simline <login@example.com>", "NOTIFY_FROM": "Simline <notify@example.com>",')
  const withMain = withSenders.replace(/"main"\s*:\s*"[^"]*"/, `"main": ${JSON.stringify(main)}`)
  if (!/"main"/.test(withMain)) throw new Error("wrangler.jsonc has no main")
  // Unchanged content isn't rewritten: a `wrangler dev` watching this file (DeviceSession's
  // integration test) would reload and drop its Durable Objects' alarms.
  if (!existsSync(target) || readFileSync(target, "utf8") !== withMain) writeFileSync(target, withMain)
  return target
}
