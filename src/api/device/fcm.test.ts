import { Effect } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import { FCM_SCOPE, fcmFromSecret, FcmError, makeFcmHttpV1, type ServiceAccount, signServiceAccountJwt } from "./fcm.js"

let sa: ServiceAccount
let publicKey: CryptoKey

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"]
  )) as CryptoKeyPair
  publicKey = pair.publicKey
  const der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer)
  let bin = ""
  for (const b of der) bin += String.fromCharCode(b)
  const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(bin).replace(/(.{64})/g, "$1\n")}\n-----END PRIVATE KEY-----\n`
  sa = { project_id: "simline-test", client_email: "fcm@simline-test.iam.gserviceaccount.com", private_key: pem }
})

const b64urlDecode = (s: string) => {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"))
  return Uint8Array.from(bin, (c) => c.charCodeAt(0))
}

interface Call {
  readonly url: string
  readonly init: RequestInit
}

/** A fake Google: token endpoint + FCM send endpoint with scripted responses. */
const fakeGoogle = (send: (call: Call) => Response = () => Response.json({ name: "projects/x/messages/1" })) => {
  const calls: Array<Call> = []
  const fetchMock = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} }
    calls.push(call)
    if (call.url === "https://oauth2.googleapis.com/token") {
      return Response.json({ access_token: `ya29.token${calls.length}`, expires_in: 3600, token_type: "Bearer" })
    }
    return send(call)
  }) as typeof fetch
  return { calls, fetchMock }
}

const failure = (effect: Effect.Effect<void, FcmError>) =>
  Effect.runPromise(Effect.flip(effect))

describe("service-account JWT", () => {
  it("is RS256-signed with the FCM scope and verifies with the public key", async () => {
    const jwt = await Effect.runPromise(signServiceAccountJwt(sa, 1_800_000_000))
    const [h, c, s] = jwt.split(".")
    expect(JSON.parse(new TextDecoder().decode(b64urlDecode(h!)))).toEqual({ alg: "RS256", typ: "JWT" })
    expect(JSON.parse(new TextDecoder().decode(b64urlDecode(c!)))).toEqual({
      iss: sa.client_email,
      scope: FCM_SCOPE,
      aud: "https://oauth2.googleapis.com/token",
      iat: 1_800_000_000,
      exp: 1_800_003_600
    })
    const ok = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      publicKey,
      b64urlDecode(s!),
      new TextEncoder().encode(`${h}.${c}`)
    )
    expect(ok).toBe(true)
  })

  it("fails with a tagged error on a bad key", async () => {
    const e = await Effect.runPromise(Effect.flip(signServiceAccountJwt({ ...sa, private_key: "nope" }, 1)))
    expect(e).toBeInstanceOf(FcmError)
    expect(e.reason).toBe("auth")
  })
})

describe("FCM HTTP v1", () => {
  it("exchanges the JWT for a token, caches it, and sends a high-priority wake data message", async () => {
    const google = fakeGoogle()
    let now = 1_800_000_000
    const fcm = makeFcmHttpV1({ serviceAccount: sa, fetch: google.fetchMock, now: () => now })

    await Effect.runPromise(fcm.wake("device-token-1"))
    now += 600
    await Effect.runPromise(fcm.wake("device-token-2"))

    expect(google.calls.map((c) => c.url)).toEqual([
      "https://oauth2.googleapis.com/token",
      "https://fcm.googleapis.com/v1/projects/simline-test/messages:send",
      "https://fcm.googleapis.com/v1/projects/simline-test/messages:send"
    ])
    const form = new URLSearchParams(String(google.calls[0]!.init.body))
    expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer")
    expect(form.get("assertion")?.split(".")).toHaveLength(3)

    const send = google.calls[1]!
    expect(new Headers(send.init.headers).get("Authorization")).toBe("Bearer ya29.token1")
    expect(JSON.parse(String(send.init.body))).toEqual({
      message: { token: "device-token-1", data: { type: "wake" }, android: { priority: "HIGH", ttl: "300s" } }
    })
  })

  it("sends a check-in as a normal-priority, collapsible { type: checkin } data message", async () => {
    const google = fakeGoogle()
    const fcm = makeFcmHttpV1({ serviceAccount: sa, fetch: google.fetchMock, now: () => 1_800_000_000 })
    await Effect.runPromise(fcm.wake("device-token-1", { kind: "checkin" }))
    expect(JSON.parse(String(google.calls[1]!.init.body))).toEqual({
      message: {
        token: "device-token-1",
        data: { type: "checkin" },
        android: { priority: "NORMAL", ttl: "900s", collapse_key: "checkin" }
      }
    })
  })

  it("refreshes the access token when it is about to expire", async () => {
    const google = fakeGoogle()
    let now = 1_800_000_000
    const fcm = makeFcmHttpV1({ serviceAccount: sa, fetch: google.fetchMock, now: () => now })
    await Effect.runPromise(fcm.wake("t"))
    now += 3600 - 30
    await Effect.runPromise(fcm.wake("t"))
    expect(google.calls.filter((c) => c.url.includes("oauth2")).length).toBe(2)
  })

  it("classifies UNREGISTERED, quota, auth and server errors", async () => {
    const respond = (status: number, errorCode?: string) => () =>
      Response.json(
        { error: { code: status, status: "X", details: errorCode ? [{ "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode }] : [] } },
        { status }
      )
    const reason = async (status: number, errorCode?: string) =>
      (await failure(makeFcmHttpV1({ serviceAccount: sa, fetch: fakeGoogle(respond(status, errorCode)).fetchMock }).wake("t")))
        .reason

    expect(await reason(404, "UNREGISTERED")).toBe("unregistered")
    expect(await reason(400, "UNREGISTERED")).toBe("unregistered")
    expect(await reason(400, "INVALID_ARGUMENT")).toBe("invalid_argument")
    expect(await reason(429, "QUOTA_EXCEEDED")).toBe("quota")
    expect(await reason(401)).toBe("auth")
    expect(await reason(503, "UNAVAILABLE")).toBe("unavailable")
  })

  it("drops the cached token after a 401", async () => {
    let first = true
    const google = fakeGoogle(() => {
      if (first) {
        first = false
        return new Response("unauthenticated", { status: 401 })
      }
      return Response.json({})
    })
    const fcm = makeFcmHttpV1({ serviceAccount: sa, fetch: google.fetchMock, now: () => 1_800_000_000 })
    await failure(fcm.wake("t"))
    await Effect.runPromise(fcm.wake("t"))
    expect(google.calls.filter((c) => c.url.includes("oauth2")).length).toBe(2)
  })

  it("maps network failures", async () => {
    const fcm = makeFcmHttpV1({
      serviceAccount: sa,
      fetch: (async () => {
        throw new TypeError("connection refused")
      }) as typeof fetch
    })
    expect((await failure(fcm.wake("t"))).reason).toBe("network")
  })
})

describe("fcmFromSecret", () => {
  it("is not_configured without a secret or with an invalid one", async () => {
    for (const secret of [undefined, "{not json"]) {
      const fcm = await Effect.runPromise(fcmFromSecret(secret))
      expect((await failure(fcm.wake("t"))).reason).toBe("not_configured")
    }
  })

  it("builds the HTTP client from service-account JSON", async () => {
    const google = fakeGoogle()
    const fcm = await Effect.runPromise(fcmFromSecret(JSON.stringify(sa), { fetch: google.fetchMock }))
    await Effect.runPromise(fcm.wake("t"))
    expect(google.calls).toHaveLength(2)
  })
})
