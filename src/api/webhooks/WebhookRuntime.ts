import { Context, Data, Effect, Layer, Schema } from "effect"
import { EmailSender } from "../auth/providers/EmailSender.js"
import type { Env } from "../env.js"
import { DELIVERY_TIMEOUT_MS, RESPONSE_SNIPPET_LENGTH } from "./model.js"
import { isBlockedIp, type UrlCheck, validateWebhookUrl } from "./url.js"

/** Body of a `simline-webhooks` Queue message: attempt this delivery now. */
export interface WebhookJob {
  readonly deliveryId: string
}

export class WebhookQueueError extends Data.TaggedError("WebhookQueueError")<{ readonly detail: string }> {}

/** How one HTTP attempt went. `error` is set when there was no usable response. */
export interface HttpOutcome {
  readonly ok: boolean
  readonly statusCode: number | null
  readonly error: "timeout" | "network" | "redirect" | null
  readonly snippet: string | null
  readonly latencyMs: number
}

export interface WebhookRuntimeService {
  /**
   * Schedules delivery attempts on the `simline-webhooks` Queue. Without the `WEBHOOKS`
   * binding, due attempts run in the background of the current request when it has one
   * (`background`), and the cron sweep picks up the rest (`next_attempt_at` in D1).
   */
  readonly enqueue: (jobs: ReadonlyArray<{ readonly deliveryId: string; readonly delaySeconds?: number }>) => Effect.Effect<void, WebhookQueueError>
  /** POSTs a signed payload: 10 s timeout, redirects not followed. */
  readonly post: (url: string, headers: Record<string, string>, body: string) => Effect.Effect<HttpOutcome>
  /** The SSRF guard (`url.ts`), plus DNS resolution in production. */
  readonly checkUrl: (raw: string) => Effect.Effect<UrlCheck>
  /** Emails a workspace owner; failures are logged, never raised. */
  readonly notify: (to: string, subject: string, text: string) => Effect.Effect<void>
  /** Dashboard URL, for links in emails. */
  readonly appUrl: string
}

/** I/O the webhooks engine needs from the Worker: queue, outbound HTTP, URL policy, email. */
export class WebhookRuntime extends Context.Service<WebhookRuntime, WebhookRuntimeService>()(
  "simline/api/webhooks/WebhookRuntime"
) {
  /**
   * `deliverInBackground`: runs attempts for these deliveries outside the response (the
   * request's `waitUntil`); used only when the `WEBHOOKS` queue isn't bound.
   */
  static readonly layer = (env: Env, deliverInBackground?: (deliveryIds: ReadonlyArray<string>) => void): Layer.Layer<WebhookRuntime, never, EmailSender> =>
    Layer.effect(
      WebhookRuntime,
      Effect.gen(function* () {
        const email = yield* EmailSender
        const production = env.ENVIRONMENT !== "development" && env.ENVIRONMENT !== "test"
        const apiHost = env.API_ORIGIN ? new URL(env.API_ORIGIN).hostname : "api.simline.dev"
        const queue = env.WEBHOOKS
        return WebhookRuntime.of({
          enqueue: (jobs) =>
            jobs.length === 0
              ? Effect.void
              : queue
                ? Effect.forEach(chunks(jobs, 100), (chunk) =>
                    Effect.tryPromise({
                      try: () =>
                        queue.sendBatch(
                          chunk.map((job) => ({
                            body: { deliveryId: job.deliveryId },
                            contentType: "json" as const,
                            ...(job.delaySeconds ? { delaySeconds: Math.min(job.delaySeconds, MAX_QUEUE_DELAY_SECONDS) } : {})
                          }))
                        ),
                      catch: (e) => new WebhookQueueError({ detail: String(e) })
                    })
                  ).pipe(Effect.asVoid)
                : Effect.sync(() => {
                    const due = jobs.filter((job) => !job.delaySeconds).map((job) => job.deliveryId)
                    if (due.length > 0 && deliverInBackground) deliverInBackground(due)
                  }),
          post: (url, headers, body) => Effect.promise(() => postOnce(url, headers, body)),
          checkUrl: (raw) => {
            const check = validateWebhookUrl(raw, { allowLoopbackHttp: !production, blockedHosts: [apiHost] })
            return production && check.ok ? resolvesPublic(check.url) : Effect.succeed(check)
          },
          notify: (to, subject, text) =>
            email
              .send({ to, subject, text, html: `<p>${escapeHtml(text).replace(/\n/g, "<br>")}</p>` })
              .pipe(Effect.catch((e) => Effect.logWarning("webhook notification email failed", e._tag))),
          appUrl: env.APP_ORIGIN ?? "https://app.simline.dev"
        })
      })
    )
}

/** Queues accept delays up to 12 hours. */
export const MAX_QUEUE_DELAY_SECONDS = 12 * 3600

const chunks = <T>(items: ReadonlyArray<T>, size: number): Array<ReadonlyArray<T>> => {
  const out: Array<ReadonlyArray<T>> = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

/** Reads at most `RESPONSE_SNIPPET_LENGTH` characters of a response body, then cancels it. */
const readSnippet = async (response: Response): Promise<string | null> => {
  if (!response.body) return null
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ""
  try {
    while (text.length < RESPONSE_SNIPPET_LENGTH) {
      const { done, value } = await reader.read()
      if (done) break
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  return text.length === 0 ? null : text.slice(0, RESPONSE_SNIPPET_LENGTH)
}

const postOnce = async (url: string, headers: Record<string, string>, body: string): Promise<HttpOutcome> => {
  const started = Date.now()
  const signal = AbortSignal.timeout(DELIVERY_TIMEOUT_MS)
  try {
    const response = await fetch(url, { method: "POST", headers, body, redirect: "manual", signal })
    const snippet = await readSnippet(response).catch(() => null)
    const redirect = response.status >= 300 && response.status < 400
    return {
      ok: response.status >= 200 && response.status < 300,
      statusCode: response.status,
      error: redirect ? "redirect" : null,
      snippet,
      latencyMs: Date.now() - started
    }
  } catch (e) {
    const timeout = signal.aborted || (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError"))
    return { ok: false, statusCode: null, error: timeout ? "timeout" : "network", snippet: null, latencyMs: Date.now() - started }
  }
}

const DnsAnswer = Schema.Struct({
  Status: Schema.Number,
  Answer: Schema.optionalKey(Schema.Array(Schema.Struct({ type: Schema.Number, data: Schema.String })))
})
const decodeDns = Schema.decodeUnknownEffect(DnsAnswer)

/** Per-isolate cache of DNS verdicts, so a burst of deliveries resolves a host once. */
const dnsCache = new Map<string, { readonly verdict: UrlCheck; readonly until: number }>()
const DNS_CACHE_MS = 5 * 60_000

/** Resolves A + AAAA over DNS-over-HTTPS (1.1.1.1) and refuses non-public addresses. */
const resolvesPublic = (url: URL): Effect.Effect<UrlCheck> => {
  const host = url.hostname.toLowerCase()
  const cached = dnsCache.get(host)
  if (cached && cached.until > Date.now()) return Effect.succeed(cached.verdict.ok ? { ok: true, url } : cached.verdict)
  const query = (type: "A" | "AAAA") =>
    Effect.tryPromise(() =>
      fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, {
        headers: { Accept: "application/dns-json" },
        signal: AbortSignal.timeout(5_000)
      }).then((r) => r.json())
    ).pipe(
      Effect.flatMap(decodeDns),
      Effect.map((r) => (r.Answer ?? []).filter((a) => a.type === 1 || a.type === 28).map((a) => a.data))
    )
  return Effect.all([query("A"), query("AAAA")], { concurrency: 2 }).pipe(
    Effect.map(([a, aaaa]): UrlCheck => {
      const ips = [...a, ...aaaa]
      if (ips.length === 0) return { ok: false, reason: "url host does not resolve" }
      if (ips.some(isBlockedIp)) return { ok: false, reason: "url host resolves to a private or reserved address" }
      return { ok: true, url }
    }),
    Effect.tap((verdict) => Effect.sync(() => dnsCache.set(host, { verdict, until: Date.now() + DNS_CACHE_MS }))),
    Effect.catch(() => Effect.succeed<UrlCheck>({ ok: false, reason: "url host could not be resolved" }))
  )
}
