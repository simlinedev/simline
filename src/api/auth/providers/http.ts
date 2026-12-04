import { Effect, Schema } from "effect"
import { ProviderError } from "../errors.js"

/** fetch + JSON decode with a Schema, mapping every failure to `ProviderError`. */
export const fetchJson = <T>(
  provider: string,
  schema: Schema.Decoder<T>,
  url: string,
  init: RequestInit
): Effect.Effect<T, ProviderError> =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: () => fetch(url, init),
      catch: (e) => new ProviderError({ provider, reason: `request failed: ${String(e)}` })
    })
    const body = yield* Effect.tryPromise({
      try: () => response.json(),
      catch: () => new ProviderError({ provider, reason: `non-JSON response (${response.status})` })
    })
    if (!response.ok) return yield* new ProviderError({ provider, reason: `HTTP ${response.status}` })
    return yield* Schema.decodeUnknownEffect(schema)(body).pipe(
      Effect.mapError((e) => new ProviderError({ provider, reason: `unexpected response: ${e.message}` }))
    )
  })
