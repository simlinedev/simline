import { Context, Effect, Layer, Schema } from "effect"
import type { OAuthProviderName } from "../AccountsRepo.js"
import { ConfigMissing, ProviderError } from "../errors.js"
import { fetchJson } from "./http.js"

export interface OAuthProfile {
  readonly accountId: string
  /** Only ever a provider-verified address. */
  readonly email: string
  readonly name: string | null
}

export interface AuthorizeParams {
  readonly state: string
  readonly redirectUri: string
  /** PKCE S256 challenge. */
  readonly codeChallenge: string
}

export interface ExchangeParams {
  readonly code: string
  readonly redirectUri: string
  readonly codeVerifier: string
}

export interface ClientConfig {
  readonly clientId: string | undefined
  readonly clientSecret: string | undefined
}

type OAuthError = ProviderError | ConfigMissing

/** Google and GitHub sign-in (authorization code flow). */
export class OAuth extends Context.Service<
  OAuth,
  {
    authorizeUrl(provider: OAuthProviderName, params: AuthorizeParams): Effect.Effect<string, ConfigMissing>
    exchange(provider: OAuthProviderName, params: ExchangeParams): Effect.Effect<OAuthProfile, OAuthError>
  }
>()("simline/api/auth/OAuth") {
  static readonly layerLive = (config: { readonly google: ClientConfig; readonly github: ClientConfig }) =>
    Layer.succeed(
      OAuth,
      OAuth.of({
        authorizeUrl: (provider, params) =>
          requireClient(provider, config[provider]).pipe(
            Effect.map(({ clientId }) => (provider === "google" ? googleAuthorizeUrl : githubAuthorizeUrl)(clientId, params))
          ),
        exchange: (provider, params) =>
          requireClient(provider, config[provider]).pipe(
            Effect.flatMap((client) => (provider === "google" ? googleExchange : githubExchange)(client, params))
          )
      })
    )

  /**
   * Development/test: no provider round trip. The authorize URL points straight back at the
   * callback, and a code of the form `test:<accountId>:<email>` exchanges to that profile.
   */
  static readonly layerTest = Layer.succeed(
    OAuth,
    OAuth.of({
      authorizeUrl: (_provider, params) => {
        const url = new URL(params.redirectUri)
        url.searchParams.set("state", params.state)
        url.searchParams.set("code", "test:local:dev@simline.test")
        return Effect.succeed(url.toString())
      },
      exchange: (provider, params) => {
        const [prefix, accountId, email] = params.code.split(":")
        return prefix === "test" && accountId && email
          ? Effect.succeed({ accountId, email, name: null })
          : Effect.fail(new ProviderError({ provider, reason: "invalid test code" }))
      }
    })
  )
}

const requireClient = (
  provider: OAuthProviderName,
  client: ClientConfig
): Effect.Effect<{ clientId: string; clientSecret: string }, ConfigMissing> => {
  const upper = provider.toUpperCase()
  if (!client.clientId) return Effect.fail(new ConfigMissing({ name: `${upper}_CLIENT_ID` }))
  if (!client.clientSecret) return Effect.fail(new ConfigMissing({ name: `${upper}_CLIENT_SECRET` }))
  return Effect.succeed({ clientId: client.clientId, clientSecret: client.clientSecret })
}

// ── Google (OpenID Connect) ─────────────────────────────────────────────────

const googleAuthorizeUrl = (clientId: string, params: AuthorizeParams) => {
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth")
  url.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: params.redirectUri,
    response_type: "code",
    scope: "openid email profile",
    state: params.state,
    code_challenge: params.codeChallenge,
    code_challenge_method: "S256",
    prompt: "select_account"
  }).toString()
  return url.toString()
}

const TokenResponse = Schema.Struct({ access_token: Schema.String })

const GoogleUserInfo = Schema.Struct({
  sub: Schema.String,
  email: Schema.String,
  email_verified: Schema.Boolean,
  name: Schema.optionalKey(Schema.String)
})

const googleExchange = Effect.fn("OAuth.googleExchange")(function* (
  client: { clientId: string; clientSecret: string },
  params: ExchangeParams
) {
  const token = yield* fetchJson("google", TokenResponse, "https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code: params.code,
      client_id: client.clientId,
      client_secret: client.clientSecret,
      redirect_uri: params.redirectUri,
      grant_type: "authorization_code",
      code_verifier: params.codeVerifier
    })
  })
  const info = yield* fetchJson("google", GoogleUserInfo, "https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { Authorization: `Bearer ${token.access_token}` }
  })
  if (!info.email_verified) return yield* new ProviderError({ provider: "google", reason: "email not verified" })
  return { accountId: info.sub, email: info.email, name: info.name ?? null }
})

// ── GitHub ──────────────────────────────────────────────────────────────────

const githubAuthorizeUrl = (clientId: string, params: AuthorizeParams) => {
  const url = new URL("https://github.com/login/oauth/authorize")
  url.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: params.redirectUri,
    scope: "read:user user:email",
    state: params.state,
    code_challenge: params.codeChallenge,
    code_challenge_method: "S256",
    allow_signup: "true"
  }).toString()
  return url.toString()
}

const GitHubUser = Schema.Struct({ id: Schema.Number, login: Schema.String, name: Schema.NullOr(Schema.String) })
const GitHubEmails = Schema.Array(Schema.Struct({ email: Schema.String, primary: Schema.Boolean, verified: Schema.Boolean }))

const githubExchange = Effect.fn("OAuth.githubExchange")(function* (
  client: { clientId: string; clientSecret: string },
  params: ExchangeParams
) {
  const token = yield* fetchJson("github", TokenResponse, "https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code: params.code,
      client_id: client.clientId,
      client_secret: client.clientSecret,
      redirect_uri: params.redirectUri,
      code_verifier: params.codeVerifier
    })
  })
  const headers = {
    Authorization: `Bearer ${token.access_token}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "simline-api"
  }
  const user = yield* fetchJson("github", GitHubUser, "https://api.github.com/user", { headers })
  const emails = yield* fetchJson("github", GitHubEmails, "https://api.github.com/user/emails", { headers })
  const email = emails.find((e) => e.primary && e.verified) ?? emails.find((e) => e.verified)
  if (!email) return yield* new ProviderError({ provider: "github", reason: "no verified email" })
  return { accountId: String(user.id), email: email.email, name: user.name ?? user.login }
})
