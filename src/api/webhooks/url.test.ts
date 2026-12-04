import { describe, expect, it } from "vitest"
import { isBlockedIp, validateWebhookUrl } from "./url.js"

const prod = { allowLoopbackHttp: false, blockedHosts: ["api.simline.dev"] }
const dev = { allowLoopbackHttp: true, blockedHosts: ["api.simline.dev"] }
const reason = (url: string, options = prod) => {
  const check = validateWebhookUrl(url, options)
  return check.ok ? null : check.reason
}

describe("validateWebhookUrl (SSRF guard)", () => {
  it("accepts public https URLs", () => {
    expect(reason("https://hooks.example.com/simline?x=1")).toBeNull()
    expect(reason("https://example.com:8443/hook")).toBeNull()
  })

  it("requires https", () => {
    expect(reason("http://hooks.example.com/")).toBe("url must use https")
    expect(reason("ftp://hooks.example.com/")).toBe("url must use https")
    expect(reason("not a url")).toBe("url is not a valid URL")
  })

  it("rejects IP literals in every notation", () => {
    for (const url of [
      "https://10.0.0.1/",
      "https://8.8.8.8/",
      "https://2130706433/", // 127.0.0.1 as a decimal
      "https://0x7f.1/", // hex shorthand
      "https://017700000001/", // octal
      "https://[::1]/",
      "https://[fd00::1]/",
      "https://[::ffff:169.254.169.254]/"
    ]) {
      expect(reason(url), url).toBe("url must use a domain name, not an IP address")
    }
  })

  it("rejects localhost, single-label and internal hosts, and the API itself", () => {
    for (const url of ["https://localhost/", "https://foo.localhost/", "https://intranet/", "https://db.internal/", "https://printer.local/"]) {
      expect(reason(url), url).toBe("url must be a public host")
    }
    expect(reason("https://api.simline.dev/v1/messages")).toBe("url must not point at the Simline API")
    expect(reason("https://user:pass@example.com/")).toBe("url must not contain credentials")
  })

  it("allows http://localhost only outside production", () => {
    expect(reason("http://localhost:8788/hook", dev)).toBeNull()
    expect(reason("http://127.0.0.1:8788/hook", dev)).toBeNull()
    expect(reason("http://[::1]:8788/hook", dev)).toBeNull()
    expect(reason("http://localhost:8788/hook")).toBe("url must use https")
    expect(reason("http://10.0.0.1/", dev)).toBe("url must use https")
  })
})

describe("isBlockedIp (DNS answers in production)", () => {
  it("blocks private, loopback, link-local, CGNAT, reserved and mapped addresses", () => {
    for (const ip of [
      "10.1.2.3",
      "127.0.0.1",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.1",
      "100.64.0.1",
      "0.0.0.0",
      "224.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "ff02::1",
      "::ffff:10.0.0.1",
      "::ffff:a00:1",
      "64:ff9b::a00:1",
      "2001:db8::1",
      "bogus"
    ]) {
      expect(isBlockedIp(ip), ip).toBe(true)
    }
  })

  it("allows public addresses", () => {
    for (const ip of ["1.1.1.1", "8.8.8.8", "172.32.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) {
      expect(isBlockedIp(ip), ip).toBe(false)
    }
  })
})
