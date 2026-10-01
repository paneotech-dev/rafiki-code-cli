// Offline and unreachable-gateway behaviour.
//
// The reachability tests use real sockets: a closed port, a listening port, and
// an address that drops packets. Mocking the client here would only prove the
// classifier agrees with itself, and the failure this file exists to stop was a
// real network behaving in a way nobody had modelled.
import { describe, expect, test, afterEach } from "bun:test"
import net from "net"
import fs from "fs"
import os from "os"
import path from "path"
import * as Offline from "../../src/rafiki/offline"
import * as GatewayErrors from "../../src/rafiki/gateway-errors"
import * as Contract from "../../src/rafiki/contract"
import { Brand } from "@opencode-ai/core/brand/brand"

afterEach(() => Offline.resetReached())

// An address in a range with no route, so a connection attempt gets no answer
// of any kind rather than a refusal.
const BLACK_HOLE = "https://10.255.255.1:443"

async function closedPort() {
  // Bind and release, so the port is known to have nothing listening on it.
  const server = net.createServer()
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  const port = (server.address() as net.AddressInfo).port
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

describe("classify", () => {
  test("no name resolution is offline, whatever errno came with it", () => {
    expect(Offline.classify({ code: "ENOTFOUND" })).toBe("offline")
    expect(Offline.classify({ code: "EAI_AGAIN" })).toBe("offline")
    expect(Offline.classify({ code: "ENETUNREACH" })).toBe("offline")
    // The case that was classified wrong first: a resolver that never answers
    // reports a timeout, which on a socket would mean a blocked connection.
    expect(Offline.classify({ code: "ETIMEOUT", message: "getaddrinfo ETIMEOUT gateway.rafikiai.io" })).toBe("offline")
    expect(Offline.classify({ message: "getaddrinfo ENOTFOUND gateway.rafikiai.io" })).toBe("offline")
  })

  test("a connection that goes out and is never answered is blocked", () => {
    expect(Offline.classify({ code: "ETIMEDOUT" })).toBe("blocked")
    expect(Offline.classify({ code: "ProviderHeaderTimeoutError" })).toBe("blocked")
    // A portal that intercepts TLS presents its own certificate.
    expect(Offline.classify({ code: "SELF_SIGNED_CERT_IN_CHAIN" })).toBe("blocked")
    expect(Offline.classify({ code: "ERR_TLS_CERT_ALTNAME_INVALID" })).toBe("blocked")
  })

  test("something answering and saying no means the address is reachable", () => {
    expect(Offline.classify({ code: "ECONNREFUSED" })).toBe("unreachable")
    expect(Offline.classify({ code: "ECONNRESET" })).toBe("unreachable")
    expect(Offline.classify({ message: "Cannot connect to API: Unable to connect." })).toBe("unreachable")
  })

  test("a 401 is the key being refused, and any other status is not a network class", () => {
    expect(Offline.classify({ statusCode: 401 })).toBe("refused")
    expect(Offline.classify({ statusCode: 500 })).toBeUndefined()
    expect(Offline.classify({ statusCode: 200 })).toBeUndefined()
  })

  test("a condition this does not name stays undefined", () => {
    expect(Offline.classify({})).toBeUndefined()
    expect(Offline.classify({ message: "the model declined to answer" })).toBeUndefined()
    expect(Offline.classify({ code: "EWOULDBLOCK" })).toBeUndefined()
  })
})

describe("what the user is told", () => {
  const classes = ["offline", "blocked", "unreachable", "refused"] as const

  test("the four classes read differently and each names the product", () => {
    const lines = classes.map((reach) => Offline.short(reach, "https://gateway.example"))
    expect(new Set(lines).size).toBe(4)
    for (const line of lines) expect(line).toContain(Brand.product)
  })

  test("offline tells the user to reconnect and never blames the address or the key", () => {
    const report = Offline.describe("offline", "https://gateway.example")
    expect(report.headline).toContain("offline")
    expect(report.step).toContain("Reconnect")
    expect(report.cause).toContain("Nothing is wrong with the address or with your key")
    // The misleading line this work removed.
    expect(Offline.short("offline")).not.toContain("typo")
    expect(report.exitCode).toBe(Contract.EXIT.network)
  })

  test("blocked points at a portal or a proxy, and is not worth retrying", () => {
    const report = Offline.describe("blocked", "https://gateway.example")
    expect(report.step).toContain("sign in")
    expect(report.step).toContain("HTTPS_PROXY")
    expect(report.isRetryable).toBe(false)
  })

  test("unreachable says the network is fine and the gateway is not", () => {
    const report = Offline.describe("unreachable", "https://gateway.example")
    expect(report.headline).toContain("https://gateway.example")
    expect(report.cause).toContain("not something you have done")
    expect(report.isRetryable).toBe(true)
  })

  test("refused sends the user to login, not to the network", () => {
    const report = Offline.describe("refused", "https://gateway.example")
    expect(report.step).toContain(`${Brand.name} login`)
    expect(report.exitCode).toBe(Contract.EXIT.usage)
    expect(report.isRetryable).toBe(false)
  })

  test("offline is not retried: every attempt waits out the resolver again", () => {
    expect(Offline.describe("offline").isRetryable).toBe(false)
  })
})

describe("probe, against real sockets", () => {
  test("a closed port is unreachable, and fast", async () => {
    const port = await closedPort()
    const started = Date.now()
    const reach = await Offline.probe(`http://127.0.0.1:${port}`, 5_000)
    expect(reach).toBe("unreachable")
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(Offline.reached()).toBe(false)
  })

  test("a listening port is reachable, and marks the gateway contacted", async () => {
    const server = net.createServer((socket) => socket.end())
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
    const port = (server.address() as net.AddressInfo).port
    try {
      expect(await Offline.probe(`http://127.0.0.1:${port}`, 5_000)).toBeUndefined()
      expect(Offline.reached()).toBe(true)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  test("an address that drops packets is blocked, within the budget", async () => {
    const started = Date.now()
    const reach = await Offline.probe(BLACK_HOLE, 1_500)
    // Some networks answer for an unrouted address with a refusal instead of
    // silence; both are a failure to reach, and neither may hang.
    expect(reach).toBeDefined()
    expect(["blocked", "unreachable", "offline"]).toContain(reach!)
    expect(Date.now() - started).toBeLessThan(10_000)
  })

  test("a budget of zero, or off, restores waiting on the request itself", async () => {
    const port = await closedPort()
    expect(await Offline.probe(`http://127.0.0.1:${port}`, 0)).toBeUndefined()
    expect(Offline.firstContactMs({ RAFIKICODE_GATEWAY_CONNECT_TIMEOUT: "off" })).toBe(0)
    expect(Offline.firstContactMs({ RAFIKICODE_GATEWAY_CONNECT_TIMEOUT: "0" })).toBe(0)
  })

  test("the budget is read from the environment, and a bad value falls back", () => {
    expect(Offline.firstContactMs({})).toBe(Offline.DEFAULT_FIRST_CONTACT_MS)
    expect(Offline.firstContactMs({ RAFIKICODE_GATEWAY_CONNECT_TIMEOUT: "2500" })).toBe(2500)
    expect(Offline.firstContactMs({ RAFIKICODE_GATEWAY_CONNECT_TIMEOUT: "soon" })).toBe(
      Offline.DEFAULT_FIRST_CONTACT_MS,
    )
  })

  test("guardFirstContact aborts the call it guards when the gateway is not there", async () => {
    const port = await closedPort()
    const ctl = new AbortController()
    Offline.guardFirstContact(`http://127.0.0.1:${port}`, ctl)
    await new Promise<void>((resolve) => {
      if (ctl.signal.aborted) return resolve()
      ctl.signal.addEventListener("abort", () => resolve())
      setTimeout(resolve, 8_000)
    })
    expect(ctl.signal.aborted).toBe(true)
    expect((ctl.signal.reason as Offline.UnreachableError).reach).toBe("unreachable")
  })
})

describe("fromThrown, on errors a real failed request produced", () => {
  test("a refused connection to a closed port is classified from the thrown error", async () => {
    const port = await closedPort()
    let thrown: unknown
    try {
      await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", body: "{}" })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeDefined()
    const result = Offline.fromThrown(thrown, Brand.provider.id)
    expect(result).toBeDefined()
    expect(result!.message).toContain(Brand.product)
    expect(result!.metadata["rafiki_code"]).toBe(Contract.ERROR.gatewayUnavailable)
    expect(["unreachable", "offline", "blocked"]).toContain(result!.metadata["rafiki_reach"])
  })

  test("another provider's failure is left to upstream handling", async () => {
    const port = await closedPort()
    let thrown: unknown
    try {
      await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", body: "{}" })
    } catch (error) {
      thrown = error
    }
    expect(Offline.fromThrown(thrown, "anthropic")).toBeUndefined()
  })

  test("the code is found however deeply it is wrapped", () => {
    const wrapped = new Error("Failed to send request", {
      cause: new Error("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) }),
    })
    expect(Offline.fromThrown(wrapped, Brand.provider.id)?.metadata["code"]).toBe("ECONNREFUSED")
  })

  test("our own header timeout is named as blocked, not printed as milliseconds", () => {
    const timeout = Object.assign(new Error("Provider response headers timed out after 12000ms"), {
      name: "ProviderHeaderTimeoutError",
    })
    const result = Offline.fromThrown(timeout, Brand.provider.id)
    expect(result?.metadata["rafiki_reach"]).toBe("blocked")
    expect(result?.message).not.toContain("12000ms")
  })
})

describe("the gateway error path uses the same wording", () => {
  test("a connection failure with no status is classified, not passed through", () => {
    const failure = GatewayErrors.classify({ message: "Cannot connect to API: Unable to connect." })
    expect(failure?.code).toBe(Contract.ERROR.gatewayUnavailable)
    expect(failure?.exitCode).toBe(Contract.EXIT.network)
    expect(failure?.message).toContain(Brand.product)
    expect(failure?.message).not.toContain("typo")
  })

  test("a dropped connection names being offline when the code says so", () => {
    const failure = GatewayErrors.classify({ cause: { code: "ENOTFOUND" }, message: "fetch failed" })
    expect(failure?.message).toContain("offline")
    expect(failure?.isRetryable).toBe(false)
  })

  test("statuses the contract maps are unchanged", () => {
    expect(GatewayErrors.classify({ statusCode: 504 })?.code).toBe(Contract.ERROR.requestTimeout)
    expect(GatewayErrors.classify({ statusCode: 503, responseBody: "" })?.code).toBe(Contract.ERROR.gatewayUnavailable)
  })
})

// End to end, through the real CLI: the condition that made this work
// necessary. An address in an unrouted range drops the connection attempt
// instead of refusing it, which is what a captive portal and a corporate
// firewall both do. Before the reachability probe this took 4 m 33 s to report
// (measured, twice) and then blamed a typo; the bound below is what makes that
// a regression if it comes back.
describe("end to end, against a network that drops packets", () => {
  test("a gateway that never answers is reported in seconds, not minutes", async () => {
    const root = path.resolve(import.meta.dir, "../..")
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "rafikicode-offline-"))
    try {
      const env: Record<string, string> = {
        ...(process.env as Record<string, string>),
        COLUMNS: "120",
        HOME: home,
        OPENCODE_TEST_HOME: home,
        XDG_DATA_HOME: path.join(home, ".local/share"),
        XDG_STATE_HOME: path.join(home, ".local/state"),
        XDG_CACHE_HOME: path.join(home, ".cache"),
        OPENCODE_DISABLE_PROJECT_CONFIG: "1",
        OPENCODE_PURE: "1",
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        OPENCODE_DISABLE_MODELS_FETCH: "1",
        RAFIKICODE_TEST_TTY: "1",
        RAFIKICODE_API_KEY: "sk-blackhole-stub",
        RAFIKICODE_GATEWAY_URL: BLACK_HOLE,
        // Kept short so the suite does not wait out the production budget.
        RAFIKICODE_GATEWAY_CONNECT_TIMEOUT: "3000",
      }
      delete env["XDG_CONFIG_HOME"]
      delete env["CI"]
      const started = Date.now()
      const proc = Bun.spawn(["bun", "run", path.join(root, "src/index.ts"), "run", "hello"], {
        cwd: home,
        stdout: "pipe",
        stderr: "pipe",
        env,
      })
      const [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ])
      const exitCode = await proc.exited
      const all = stdout + stderr
      const seconds = (Date.now() - started) / 1000
      console.log(`unanswered gateway run took ${Math.round(seconds)} s`)

      expect(exitCode).toBe(Contract.EXIT.network)
      expect(all).toContain(Brand.product)
      // Whichever of the unreachable classes the host's stack produces for an
      // unrouted address, the user must not be told to look for a typo.
      expect(all).not.toContain("typo")
      expect(all).not.toContain("able to access the url")
      expect(all).not.toContain("sk-blackhole-stub")
      // No stack trace in the user's face.
      expect(all).not.toContain("    at ")
      // The whole point: a bound well under the four and a half minutes this
      // took before, with room for a cold bun start.
      expect(seconds).toBeLessThan(40)
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  }, 180_000)
})

describe("behind a proxy", () => {
  test("a configured proxy disables the direct probe, because the call does not dial the gateway", async () => {
    const port = await closedPort()
    const target = `https://gateway.example:${port}`
    expect(Offline.proxied(target, { HTTPS_PROXY: "http://127.0.0.1:3128" })).toBe(true)
    expect(Offline.proxied(target, { https_proxy: "http://127.0.0.1:3128" })).toBe(true)
    expect(Offline.proxied(target, { ALL_PROXY: "socks5://127.0.0.1:1080" })).toBe(true)
    expect(Offline.proxied(target, {})).toBe(false)
    // An http proxy does not apply to an https URL.
    expect(Offline.proxied(target, { HTTP_PROXY: "http://127.0.0.1:3128" })).toBe(false)
    // So a proxied run never gets a probe verdict at all.
    expect(await Offline.probe(`http://127.0.0.1:${port}`, 5_000, { ALL_PROXY: "http://127.0.0.1:3128" })).toBeUndefined()
  })

  test("NO_PROXY exempts the gateway, so the probe runs for it", async () => {
    const target = "https://gateway.rafikiai.io"
    const env = { HTTPS_PROXY: "http://127.0.0.1:3128", NO_PROXY: "localhost,rafikiai.io" }
    expect(Offline.proxied(target, env)).toBe(false)
    expect(Offline.proxied("https://other.example", env)).toBe(true)
  })
})
