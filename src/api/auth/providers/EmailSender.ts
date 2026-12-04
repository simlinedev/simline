import { Context, Effect, Layer, Schema } from "effect"
import { ConfigMissing, ProviderError } from "../errors.js"
import { fetchJson } from "./http.js"

export interface Email {
  readonly to: string
  readonly subject: string
  readonly text: string
  readonly html: string
  /** Sender for this email (`Name <addr>` or a bare address); defaults to the layer's `from`. */
  readonly from?: string
  /** Extra headers, e.g. `List-Unsubscribe` (Cloudflare allows a fixed list, see notifications/). */
  readonly headers?: Readonly<Record<string, string>>
}

/** Marker for log lines emitted by `EmailSender.layerLog`; tests read magic links from it. */
export const EMAIL_LOG_PREFIX = "[simline:email]"

/** Sends transactional email (magic links). Provider-agnostic. */
export class EmailSender extends Context.Service<
  EmailSender,
  { send(email: Email): Effect.Effect<void, ProviderError | ConfigMissing> }
>()("simline/api/auth/EmailSender") {
  /** Resend (https://resend.com) HTTP API. Needs `RESEND_API_KEY` and `EMAIL_FROM`. */
  static readonly layerResend = (config: { readonly apiKey: string | undefined; readonly from: string | undefined }) =>
    Layer.succeed(
      EmailSender,
      EmailSender.of({
        send: Effect.fn("EmailSender.send")(function* (email: Email) {
          if (!config.apiKey) return yield* new ConfigMissing({ name: "RESEND_API_KEY" })
          if (!config.from) return yield* new ConfigMissing({ name: "EMAIL_FROM" })
          yield* fetchJson("resend", Schema.Struct({ id: Schema.String }), "https://api.resend.com/emails", {
            method: "POST",
            headers: { Authorization: `Bearer ${config.apiKey}`, "Content-Type": "application/json" },
            body: JSON.stringify({
              from: email.from ?? config.from,
              to: [email.to],
              subject: email.subject,
              text: email.text,
              html: email.html,
              ...(email.headers ? { headers: email.headers } : {})
            })
          })
        })
      })
    )

  /**
   * Cloudflare Email Service (`send_email` binding, an Email Routing domain).
   * Sending to arbitrary recipients needs Workers Paid; on Free only verified addresses work.
   */
  static readonly layerCloudflare = (config: { readonly binding: SendEmail | undefined; readonly from: string | undefined }) =>
    Layer.succeed(
      EmailSender,
      EmailSender.of({
        send: Effect.fn("EmailSender.send")(function* (email: Email) {
          const binding = config.binding
          if (!binding) return yield* new ConfigMissing({ name: "EMAIL (send_email binding)" })
          if (!config.from) return yield* new ConfigMissing({ name: "EMAIL_FROM" })
          const from = email.from ?? config.from
          yield* Effect.tryPromise({
            try: () =>
              binding.send({
                to: email.to,
                from: parseAddress(from),
                subject: email.subject,
                text: email.text,
                html: email.html,
                ...(email.headers ? { headers: { ...email.headers } } : {})
              }),
            catch: (e) =>
              new ProviderError({
                provider: "cloudflare-email",
                reason: typeof e === "object" && e !== null && "code" in e ? String(e.code) : String(e)
              })
          })
        })
      })
    )

  /** Development/test: writes the email to the Worker log instead of sending it. */
  static readonly layerLog = Layer.succeed(
    EmailSender,
    EmailSender.of({
      send: (email) =>
        Effect.sync(() => console.log(`${EMAIL_LOG_PREFIX} ${JSON.stringify({ to: email.to, from: email.from, subject: email.subject, text: email.text, headers: email.headers })}`))
    })
  )

  /** Unit tests: collects emails in `outbox`. */
  static readonly layerMemory = (outbox: Array<Email>) =>
    Layer.succeed(EmailSender, EmailSender.of({ send: (email) => Effect.sync(() => void outbox.push(email)) }))
}

/** `Simline <login@example.com>` → `{ name, email }`; a bare address is passed through. */
export const parseAddress = (from: string): string | { email: string; name: string } => {
  const m = /^\s*(.+?)\s*<([^>]+)>\s*$/.exec(from)
  return m?.[1] && m[2] ? { name: m[1], email: m[2] } : from.trim()
}
