/**
 * First-run setup: creates the owner account of a new server without email or OAuth.
 *
 * Set the `SETUP_TOKEN` secret (24+ characters) when deploying, then open
 * `https://<your server>/setup?token=<SETUP_TOKEN>`. While the server has no account yet, the
 * page creates one for `OWNER_EMAIL` (or the address typed on the page) with its own workspace,
 * signs it in and opens the dashboard. Afterwards the same link signs the owner in again (the
 * `OWNER_EMAIL` account, else the first account), for servers without email or OAuth sign-in:
 * keep the token as secret as a password, and remove the secret to turn `/setup` off. Without a
 * token, `/setup` answers 404 once an account exists.
 *
 * GET only renders the page (link scanners may prefetch it); the account is made by the POST.
 */
import { Effect, Option, Schema } from "effect"
import type { Env } from "../env.js"
import { AccountsRepo } from "./AccountsRepo.js"
import { AuthConfig } from "./AuthConfig.js"
import { Db, sql } from "./Db.js"
import { authLayer } from "./index.js"
import { startSession } from "./session.js"

export const SETUP_PATH = "/setup"
export const MIN_SETUP_TOKEN_LENGTH = 24

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const CountRow = Schema.Struct({ n: Schema.Number })
const EmailRow = Schema.Struct({ email: Schema.String })

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c)

/** Compares without leaking where the strings differ. */
const sameToken = async (a: string, b: string): Promise<boolean> => {
  const enc = new TextEncoder()
  const [x, y] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(a)), crypto.subtle.digest("SHA-256", enc.encode(b))])
  const u = new Uint8Array(x)
  const v = new Uint8Array(y)
  let diff = 0
  for (let i = 0; i < u.length; i++) diff |= (u[i] ?? 0) ^ (v[i] ?? 0)
  return diff === 0
}

const page = (status: number, title: string, body: string) =>
  new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:28rem;margin:4rem auto;padding:0 1rem;color:#1b1f24}input,button{font:inherit;padding:.5rem .75rem;border-radius:.5rem;border:1px solid #c9ced6}button{background:#1b1f24;color:#fff;border-color:#1b1f24;cursor:pointer}label{display:block;margin:1rem 0 .25rem}</style>
<h1>${escapeHtml(title)}</h1>${body}`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex" } }
  )

const notFound = () => page(404, "Setup is finished", `<p>This server already has an account. <a href="/sign-in">Sign in</a> instead.</p>`)

const hasAccounts = Effect.fn("setup.hasAccounts")(function* () {
  const row = yield* (yield* Db).first(CountRow, sql("SELECT COUNT(*) AS n FROM users"))
  return Option.match(row, { onNone: () => false, onSome: (r) => r.n > 0 })
})

/** The owner: the `OWNER_EMAIL` account if it exists, else the first account. */
const ownerAccount = Effect.fn("setup.ownerAccount")(function* (ownerEmail: string) {
  const db = yield* Db
  const named = ownerEmail ? yield* db.first(EmailRow, sql("SELECT email FROM users WHERE email = ?", ownerEmail)) : Option.none()
  if (Option.isSome(named)) return named.value.email
  const first = yield* db.first(EmailRow, sql("SELECT email FROM users ORDER BY created_at, id LIMIT 1"))
  return Option.match(first, { onNone: () => null, onSome: (r) => r.email })
})

/** `GET`/`POST /setup`; null for every other path, and when `SETUP_TOKEN` isn't set. */
export const handleSetupRequest = async (request: Request, env: Env): Promise<Response | null> => {
  const url = new URL(request.url)
  if (url.pathname !== SETUP_PATH) return null
  const expected = env.SETUP_TOKEN ?? ""
  if (expected.length < MIN_SETUP_TOKEN_LENGTH) return null
  if (request.method !== "GET" && request.method !== "POST") return new Response("Method not allowed", { status: 405 })

  const form = request.method === "POST" ? await request.formData().catch(() => null) : null
  const token = (form ? form.get("token") : url.searchParams.get("token"))?.toString() ?? ""
  const typedEmail = form?.get("email")?.toString().trim().toLowerCase() ?? ""

  const program = Effect.gen(function* () {
    const existing = yield* hasAccounts()
    if (existing && token === "") return notFound()
    if (!(yield* Effect.promise(() => sameToken(token, expected)))) {
      return page(403, "Wrong setup link", "<p>The token doesn't match <code>SETUP_TOKEN</code>. Copy the link again.</p>")
    }
    const ownerEmail = env.OWNER_EMAIL?.trim().toLowerCase() ?? ""
    if (existing) {
      const owner = yield* ownerAccount(ownerEmail)
      if (owner === null) return notFound()
      if (request.method === "GET") {
        return page(
          200,
          "Sign in as the owner",
          `<p>Sign in to this server as <strong>${escapeHtml(owner)}</strong>.</p>
<form method="post" action="${SETUP_PATH}"><input type="hidden" name="token" value="${escapeHtml(token)}"><p><button type="submit">Sign in</button></p></form>`
        )
      }
      const user = yield* (yield* AccountsRepo).findOrCreateUser(owner, null)
      const cookie = yield* startSession(user.id)
      return new Response(null, { status: 303, headers: [["Location", (yield* AuthConfig).appUrl], cookie] })
    }
    if (request.method === "GET") {
      const emailField = ownerEmail
        ? `<p>The owner account will be <strong>${escapeHtml(ownerEmail)}</strong>.</p>`
        : `<label for="email">Your email</label><input id="email" name="email" type="email" required autocomplete="email">`
      return page(
        200,
        "Set up Simline",
        `<p>This server has no account yet. Create the owner account and its workspace, then pair your first phone.</p>
<form method="post" action="${SETUP_PATH}"><input type="hidden" name="token" value="${escapeHtml(token)}">${emailField}<p><button type="submit">Create the owner account</button></p></form>`
      )
    }
    const email = ownerEmail || typedEmail
    if (!EMAIL.test(email)) return page(400, "Check the email", `<p>Enter an email address like you@example.com. <a href="${SETUP_PATH}?token=${encodeURIComponent(token)}">Back</a></p>`)
    const user = yield* (yield* AccountsRepo).findOrCreateUser(email, null)
    const cookie = yield* startSession(user.id)
    return new Response(null, { status: 303, headers: [["Location", (yield* AuthConfig).appUrl], cookie] })
  })

  return Effect.runPromise(
    program.pipe(
      Effect.catch((e) =>
        Effect.sync(() => {
          console.error("setup failed", e._tag)
          return page(500, "Setup failed", `<p>${e._tag === "ConfigMissing" ? "Set the SESSION_SECRET secret (32+ characters) first." : "Try again in a moment."}</p>`)
        })
      ),
      Effect.provide(authLayer(env))
    )
  )
}
