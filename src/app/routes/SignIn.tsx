import { useMutation, useQuery } from "@tanstack/react-query"
import { ArrowLeft, Check, MailCheck } from "lucide-react"
import { type FormEvent, useState } from "react"
import { useSearchParams } from "react-router"
import { api, type OAuthProvider, oauthStartUrl } from "../api/client"
import { ErrorAlert } from "../components/ErrorAlert"
import { GitHubIcon, GoogleIcon } from "../components/ProviderIcons"
import { Brand } from "../components/Logo"
import { Turnstile } from "../components/Turnstile"
import { TURNSTILE_SITE_KEY } from "../lib/config"

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

const PROVIDER_NAMES: Record<OAuthProvider, string> = { google: "Google", github: "GitHub" }

const emailErrors = {
  not_configured: "Email sign-in isn't available yet. Try another option or come back later.",
  bad_request: "The bot check didn't pass. Wait for the check to finish, then try again.",
  rate_limited: "Too many sign-in emails from this network. Wait 10 minutes and try again."
}

const oauthErrors = (provider: OAuthProvider) => ({
  not_configured: `${PROVIDER_NAMES[provider]} sign-in isn't available yet. Use another option for now.`,
  provider_error: `${PROVIDER_NAMES[provider]} didn't answer. Try again in a moment.`
})

/** Until the server answers (or if it can't): every method, with the built-in Turnstile key. */
const ALL_METHODS = { email: true, google: true, github: true, turnstile: true, turnstileSiteKey: null }

export const SignIn = () => {
  const [params] = useSearchParams()
  const options = useQuery({ queryKey: ["auth", "options"], queryFn: ({ signal }) => api.signInOptions(signal), retry: false, staleTime: Infinity })
  const methods = options.data ?? ALL_METHODS
  const siteKey = methods.turnstile ? (methods.turnstileSiteKey ?? TURNSTILE_SITE_KEY) : null
  const providers = (["google", "github"] as const).filter((p) => methods[p])
  const [email, setEmail] = useState("")
  const [emailInvalid, setEmailInvalid] = useState(false)
  const [token, setToken] = useState<string | null>(null)
  const [resetKey, setResetKey] = useState(0)

  const emailSignIn = useMutation({
    mutationFn: (input: { readonly email: string; readonly token: string }) => api.emailSignIn(input.email, input.token),
    // Turnstile tokens are single use: get a fresh one whatever happened.
    onSettled: () => setResetKey((k) => k + 1)
  })

  const oauth = useMutation({
    mutationFn: (provider: OAuthProvider) => api.checkOAuth(provider),
    onSuccess: (_, provider) => window.location.assign(oauthStartUrl(provider))
  })

  const submit = (e: FormEvent) => {
    e.preventDefault()
    const address = email.trim()
    if (!EMAIL_PATTERN.test(address)) {
      setEmailInvalid(true)
      return
    }
    setEmailInvalid(false)
    if (siteKey && !token) return
    oauth.reset()
    emailSignIn.mutate({ email: address, token: token ?? "" })
  }

  const notice = params.get("deleted")
    ? "Your account and its data were deleted."
    : params.get("signedOut")
      ? "You're signed out."
      : null

  return (
    <div className="auth">
      <main className="auth-panel" id="main">
        <Brand />
        <div className="auth-form">
          {emailSignIn.isSuccess ? (
            <div className="sent" aria-live="polite">
              <span className="empty-icon">
                <MailCheck size={20} aria-hidden />
              </span>
              <h1 className="auth-title">Check your email</h1>
              <p className="muted">
                We sent a sign-in link to <strong>{emailSignIn.variables.email}</strong>. It works once and expires in 15
                minutes.
              </p>
              <div>
                <button type="button" className="btn btn-ghost" onClick={() => emailSignIn.reset()}>
                  <ArrowLeft size={16} aria-hidden />
                  Use a different email
                </button>
              </div>
            </div>
          ) : (
            <div className="stack-lg">
              <div>
                <h1 className="auth-title">Sign in to Simline</h1>
                <p className="auth-lede">Turn the Android phones you already own into an SMS API.</p>
              </div>

              {notice ? (
                <p className="alert alert-note" role="status">
                  {notice}
                </p>
              ) : null}

              {providers.length > 0 ? (
              <div className="stack">
                {providers.map((provider) => (
                  <button
                    key={provider}
                    type="button"
                    className="btn btn-secondary btn-block"
                    disabled={oauth.isPending}
                    onClick={() => {
                      emailSignIn.reset()
                      oauth.mutate(provider)
                    }}
                  >
                    {provider === "google" ? <GoogleIcon /> : <GitHubIcon />}
                    {oauth.isPending && oauth.variables === provider ? "Redirecting…" : `Continue with ${PROVIDER_NAMES[provider]}`}
                  </button>
                ))}
                {oauth.isError ? <ErrorAlert error={oauth.error} overrides={oauthErrors(oauth.variables)} /> : null}
              </div>
              ) : null}

              {providers.length > 0 && methods.email ? <div className="divider">or</div> : null}

              {methods.email ? (
              <form className="stack-lg" onSubmit={submit} noValidate>
                <div className="field">
                  <label className="label" htmlFor="email">
                    Email
                  </label>
                  <input
                    id="email"
                    className="input"
                    type="email"
                    autoComplete="email"
                    inputMode="email"
                    placeholder="you@company.com"
                    value={email}
                    aria-invalid={emailInvalid}
                    aria-describedby={emailInvalid ? "email-error" : undefined}
                    onChange={(e) => setEmail(e.target.value)}
                  />
                  {emailInvalid ? (
                    <span id="email-error" className="hint" style={{ color: "var(--danger)" }}>
                      Enter an email address like you@company.com.
                    </span>
                  ) : null}
                </div>
                {siteKey ? <Turnstile siteKey={siteKey} onToken={setToken} resetKey={resetKey} /> : null}
                {emailSignIn.isError ? <ErrorAlert error={emailSignIn.error} overrides={emailErrors} /> : null}
                <button type="submit" className="btn btn-primary btn-block" disabled={emailSignIn.isPending || (siteKey !== null && !token)}>
                  {emailSignIn.isPending ? "Sending…" : "Email me a sign-in link"}
                </button>
                <p className="hint">No password. We email you a link that signs you in.</p>
              </form>
              ) : null}
              {options.isSuccess && providers.length === 0 && !methods.email ? (
                <p className="alert alert-note" role="status">
                  This server has no sign-in method set up yet. Its owner can sign in with the owner link (/setup?token=…) or add email, Google or GitHub sign-in.
                </p>
              ) : null}
            </div>
          )}
        </div>
        <p className="auth-foot">
          <a href="https://simline.dev/privacy">Privacy</a> · <a href="https://simline.dev">simline.dev</a>
        </p>
      </main>
      <aside className="auth-aside" aria-label="About Simline">
        <div className="auth-aside-inner">
          <h2>
            Your phones. Your SIMs.
            <br />A real SMS API.
          </h2>
          <p>Pair an Android phone in a minute. Its own SIM sends and receives the texts, on your existing plan.</p>
          <ul className="auth-facts">
            <li>
              <Check size={16} aria-hidden />
              <span>A personal workspace is created the first time you sign in.</span>
            </li>
            <li>
              <Check size={16} aria-hidden />
              <span>Phones pair with a 6-character code or a QR scan.</span>
            </li>
            <li>
              <Check size={16} aria-hidden />
              <span>Invite teammates once they've signed in.</span>
            </li>
          </ul>
        </div>
      </aside>
    </div>
  )
}
