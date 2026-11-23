// The changes from the Rafiki AI Code log review of 23 November 2026:
// reasoning passback on the DeepSeek tiers, no fallback model for a request
// the gateway refuses as malformed, earlier compaction and in-turn pruning,
// Max subagents on Pro with a limit, a 1 hour cache on Max, a spend cap per
// session, renewal of a sign-in on use, the expired key prompt and the
// Console's update notice.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import type { ModelMessage } from "ai"
import { Effect } from "effect"
import { Brand } from "@opencode-ai/core/brand/brand"
import * as Credentials from "@opencode-ai/core/brand/credentials"
import * as Tier from "@opencode-ai/core/brand/tier"
import * as Contract from "@opencode-ai/core/brand/contract"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { ProviderTransform } from "../../src/provider/transform"
import * as FallbackGuard from "../../src/rafiki/fallback-guard"
import * as Subagents from "../../src/rafiki/subagents"
import * as Spend from "../../src/rafiki/spend"
import * as Prune from "../../src/rafiki/prune"
import * as CachePrefix from "../../src/rafiki/cache-prefix"
import * as Gateway from "../../src/rafiki/gateway-errors"
import * as Renew from "../../src/rafiki/renew"

const tierModel = (id: string, providerID = "rafiki") =>
  ({
    id,
    providerID,
    api: { id, url: "https://gateway.example/v1", npm: "@ai-sdk/openai-compatible" },
    capabilities: { reasoning: false, interleaved: false, attachment: false, toolcall: true, input: { text: true } },
    limit: { context: 1_000_000, output: 64_000 },
    options: {},
    headers: {},
  }) as any

const history = (): ModelMessage[] => [
  { role: "user", content: "List the files." },
  {
    role: "assistant",
    content: [{ type: "tool-call", toolCallId: "call_1", toolName: "ls", input: {} }],
  },
  { role: "tool", content: [{ type: "tool-result", toolCallId: "call_1", toolName: "ls", output: { type: "text", value: "a.txt" } }] },
  { role: "assistant", content: "Done." },
  { role: "user", content: "Again." },
]

const assistants = (msgs: ModelMessage[]) => msgs.filter((msg) => msg.role === "assistant")
const field = (msg: ModelMessage) => (msg.providerOptions as any)?.openaiCompatible?.reasoning_content

describe("reasoning passback (problem 1)", () => {
  test("the DeepSeek tiers are named by the brand layer, and the env list wins", () => {
    expect(Brand.provider.passesReasoning("rafiki-fast", {})).toBe(true)
    expect(Brand.provider.passesReasoning("rafiki-pro", {})).toBe(true)
    expect(Brand.provider.passesReasoning("rafiki-max", {})).toBe(false)
    expect(Brand.provider.passesReasoning("rafiki-max", { [Brand.env.reasoningPassback]: "all" })).toBe(true)
    expect(Brand.provider.passesReasoning("rafiki-fast", { [Brand.env.reasoningPassback]: "off" })).toBe(false)
    expect(Brand.provider.passesReasoning("rafiki-max", { [Brand.env.reasoningPassback]: "rafiki-max" })).toBe(true)
  })

  test("every assistant message to rafiki-fast and rafiki-pro carries reasoning_content, empty when it had none", () => {
    for (const id of ["rafiki-fast", "rafiki-pro"]) {
      const out = ProviderTransform.message(history(), tierModel(id), {})
      const sent = assistants(out)
      expect(sent.length).toBe(2)
      for (const msg of sent) expect(field(msg)).toBe("")
      for (const msg of sent) expect(Array.isArray(msg.content) && msg.content.some((part: any) => part.type === "reasoning")).toBe(false)
    }
  })

  test("reasoning the model gave is sent back as it was", () => {
    const msgs = history()
    msgs[1] = {
      role: "assistant",
      content: [
        { type: "reasoning", text: "look first" },
        { type: "tool-call", toolCallId: "call_1", toolName: "ls", input: {} },
      ],
    }
    const out = ProviderTransform.message(msgs, tierModel("rafiki-fast"), {})
    expect(field(assistants(out)[0]!)).toBe("look first")
  })

  test("rafiki-max and other providers are left alone", () => {
    expect(assistants(ProviderTransform.message(history(), tierModel("rafiki-max"), {})).map(field)).toEqual([undefined, undefined])
    expect(assistants(ProviderTransform.message(history(), tierModel("some-model", "other"), {})).map(field)).toEqual([undefined, undefined])
    expect(ProviderTransform.passesReasoning(tierModel("deepseek-chat", "deepseek"))).toBe(true)
  })
})

type Call = { url: string; body: any }

function fakeFetch(answers: (number | "throw")[]) {
  const calls: Call[] = []
  const fetch = async (input: any, init?: any) => {
    calls.push({ url: String(input), body: JSON.parse(init.body) })
    const answer = answers[calls.length - 1] ?? 200
    if (answer === "throw") throw new Error("socket hang up")
    return new Response(JSON.stringify({ ok: answer }), { status: answer })
  }
  return { calls, fetch }
}

const chat = "https://gateway.example/v1/chat/completions"
const request = (model = "rafiki-fast", extra: Record<string, unknown> = {}) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    model,
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "ls", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: "a.txt" },
    ],
    ...extra,
  }),
})

describe("no fallback model for a malformed request (problem 1, second half)", () => {
  test("the request goes out repaired and without the gateway's fallbacks; a 200 is the answer", async () => {
    const fake = fakeFetch([200])
    const response = await FallbackGuard.wrap(fake.fetch, { env: {} })(chat, request())
    expect(response.status).toBe(200)
    expect(fake.calls.length).toBe(1)
    expect(fake.calls[0]!.body.disable_fallbacks).toBe(true)
    expect(fake.calls[0]!.body.messages[1].reasoning_content).toBe("")
  })

  test("a 400 is returned as it is: no second call, no other model", async () => {
    for (const status of [400, 413, 422]) {
      const fake = fakeFetch([status])
      const response = await FallbackGuard.wrap(fake.fetch, { env: {} })(chat, request())
      expect(response.status).toBe(status)
      expect(fake.calls.length).toBe(1)
    }
  })

  test("an outage (5xx, a provider's 429, 402) is sent again with the fallbacks", async () => {
    for (const first of [503, 500, 429, 402] as const) {
      const fake = fakeFetch([first, 200])
      const response = await FallbackGuard.wrap(fake.fetch, { env: {} })(chat, request())
      expect(response.status).toBe(200)
      expect(fake.calls.length).toBe(2)
      expect(fake.calls[1]!.body.disable_fallbacks).toBeUndefined()
      expect(fake.calls[1]!.body.messages[1].reasoning_content).toBe("")
    }
  })

  test("the key's own 429 and a dropped connection are not sent again here", async () => {
    const limited = async () =>
      new Response(JSON.stringify({ error: { message: "Rate limit exceeded. Limit type: requests. Current limit: 60" } }), { status: 429 })
    let calls = 0
    const counted = async () => {
      calls++
      return limited()
    }
    expect((await FallbackGuard.wrap(counted, { env: {} })(chat, request())).status).toBe(429)
    expect(calls).toBe(1)
    const dropped = fakeFetch(["throw", 200])
    await expect(FallbackGuard.wrap(dropped.fetch, { env: {} })(chat, request())).rejects.toThrow("socket hang up")
    expect(dropped.calls.length).toBe(1)
  })

  test("switched off, or a request that is not a chat request, goes out once", async () => {
    const off = fakeFetch([400])
    await FallbackGuard.wrap(off.fetch, { env: { [Brand.env.fallbackGuard]: "0" } })(chat, request())
    expect(off.calls.length).toBe(1)
    expect(off.calls[0]!.body.disable_fallbacks).toBeUndefined()
    expect(off.calls[0]!.body.messages[1].reasoning_content).toBe("")
    const other = fakeFetch([503])
    const response = await FallbackGuard.wrap(other.fetch, { env: {} })("https://gateway.example/v1/models", request())
    expect(response.status).toBe(503)
    expect(other.calls.length).toBe(1)
  })

  test("a forced tool choice while thinking becomes auto; Max gets no reasoning_content", () => {
    const body = JSON.parse(request("rafiki-max", { reasoning_effort: "high", tool_choice: "required" }).body)
    expect(FallbackGuard.repair(body, {})).toEqual(["tool_choice auto while thinking"])
    expect(body.tool_choice).toBe("auto")
    expect(body.messages[1].reasoning_content).toBeUndefined()
    const plain = JSON.parse(request("rafiki-max", { tool_choice: "required" }).body)
    expect(FallbackGuard.repair(plain, {})).toEqual([])
  })
})

describe("compaction point per tier (problem 3)", () => {
  test("100,000 on fast and pro, 80,000 on max", () => {
    expect(Brand.context.compactAtFor("rafiki-fast")).toBe(100_000)
    expect(Brand.context.compactAtFor("rafiki-pro")).toBe(100_000)
    expect(Brand.context.compactAtFor("rafiki-max")).toBe(80_000)
    expect(Brand.context.compactAtFor(undefined)).toBe(100_000)
  })
})

function user(id: string): SessionV1.WithParts {
  return {
    info: { id, role: "user", sessionID: "s", agent: "build", model: { providerID: "rafiki", modelID: "rafiki-fast" }, time: { created: 0 } },
    parts: [],
  } as unknown as SessionV1.WithParts
}

function step(id: string, size: number, context = 0) {
  return {
    info: { id, role: "assistant", sessionID: "s", tokens: { input: context, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } },
    parts: [
      {
        id: `${id}-0`,
        type: "tool",
        tool: "bash",
        callID: `${id}-0`,
        state: { status: "completed", input: { command: `cmd ${id}` }, output: "x".repeat(size), title: "", metadata: {}, time: { start: 0, end: 1 } },
      },
    ],
  } as unknown as SessionV1.WithParts
}

describe("pruning inside a long turn (problem 3)", () => {
  // One turn of eight steps, each with 11,000 tokens of output.
  const turn = () => [user("u1"), ...Array.from({ length: 8 }, (_, index) => step(`a${index + 1}`, 11_000 * 4))]

  test("between turns the latest turn is never touched", () => {
    expect(Prune.select(turn()).parts).toEqual([])
  })

  test("inside the turn the last two answers stay whole and older output beyond 20,000 tokens goes", () => {
    const found = Prune.select(turn(), { inTurn: true })
    const ids = found.parts.map((part) => String(part.id))
    expect(ids).not.toContain("a8-0")
    expect(ids).not.toContain("a7-0")
    // a8 and a7 are kept whole; a6 and a5 fill the 20,000 token window only partly, a6 stays.
    expect(ids).toEqual(["a5-0", "a4-0", "a3-0", "a2-0", "a1-0"])
  })

  test("nothing below two thirds of the compaction point", () => {
    const msgs = turn()
    ;(msgs.at(-1)!.info as any).tokens.input = 60_000
    expect(Prune.select(msgs, { inTurn: true, from: Math.floor(100_000 * Prune.FROM_SHARE) }).parts).toEqual([])
    ;(msgs.at(-1)!.info as any).tokens.input = 70_000
    expect(Prune.select(msgs, { inTurn: true, from: Math.floor(100_000 * Prune.FROM_SHARE) }).parts.length).toBe(5)
  })
})

describe("Max subagents (problem 2)", () => {
  afterEach(() => Subagents.reset())

  test("a subagent of a Max session runs on Pro, other tiers keep theirs, the env chooses", () => {
    expect(Subagents.tier({ providerID: "rafiki", modelID: "rafiki-max", env: {} })).toBe("rafiki-pro")
    expect(Subagents.tier({ providerID: "rafiki", modelID: "rafiki-fast", env: {} })).toBe("rafiki-fast")
    expect(Subagents.tier({ providerID: "other", modelID: "rafiki-max", env: {} })).toBe("rafiki-max")
    expect(Subagents.tier({ providerID: "rafiki", modelID: "rafiki-max", env: { [Brand.env.maxSubagentTier]: "fast" } })).toBe("rafiki-fast")
    expect(Subagents.tier({ providerID: "rafiki", modelID: "rafiki-max", env: { [Brand.env.maxSubagentTier]: "max" } })).toBe("rafiki-max")
    expect(Subagents.tier({ providerID: "rafiki", modelID: "rafiki-max", env: { [Brand.env.maxSubagentTier]: "nonsense" } })).toBe("rafiki-pro")
  })

  test("at most three at once on Max; 0 lifts the limit; other tiers have none", () => {
    expect(Subagents.parallel({ providerID: "rafiki", modelID: "rafiki-max", env: {} })).toBe(3)
    expect(Subagents.parallel({ providerID: "rafiki", modelID: "rafiki-max", env: { [Brand.env.maxParallelSubagents]: "5" } })).toBe(5)
    expect(Subagents.parallel({ providerID: "rafiki", modelID: "rafiki-max", env: { [Brand.env.maxParallelSubagents]: "0" } })).toBeUndefined()
    expect(Subagents.parallel({ providerID: "rafiki", modelID: "rafiki-pro", env: {} })).toBeUndefined()
  })

  test("ten subagents started together never run more than three at a time", async () => {
    let running = 0
    let peak = 0
    const one = Effect.gen(function* () {
      running++
      peak = Math.max(peak, running)
      yield* Effect.sleep("5 millis")
      running--
    })
    await Effect.runPromise(
      Effect.all(
        Array.from({ length: 10 }, () => Subagents.limited("ses_parent", 3, one)),
        { concurrency: "unbounded" },
      ),
    )
    expect(peak).toBe(3)
  })
})

describe("1 hour cache on Max (problem 2)", () => {
  const msgs = (): ModelMessage[] => [
    { role: "system", content: "stable" },
    { role: "system", content: CachePrefix.volatile(new Date(0)) },
    { role: "user", content: "a" },
    { role: "assistant", content: "b" },
    { role: "user", content: "c" },
  ]
  const ttl = (msg: ModelMessage) => (msg.providerOptions as any)?.openaiCompatible?.cache_control

  test("the stable system marker lives an hour; the rolling ones keep the default", () => {
    const out = CachePrefix.mark(msgs(), { providerID: "rafiki", api: { id: "rafiki-max" } }, "")
    expect(ttl(out[0]!)).toEqual({ type: "ephemeral", ttl: "1h" })
    expect(ttl(out[3]!)).toEqual({ type: "ephemeral" })
    expect(ttl(out[4]!)).toEqual({ type: "ephemeral" })
    expect(Brand.provider.cacheTTL("rafiki-max", { [Brand.env.maxCacheTTL]: "5m" })).toBe("5m")
    expect(Brand.provider.cacheTTL("rafiki-fast", {})).toBeUndefined()
  })
})

describe("spend cap per session (problem 2)", () => {
  afterEach(() => Spend.reset())

  test("off by default; a number of USD sets it", () => {
    expect(Spend.cap({})).toBeUndefined()
    expect(Spend.cap({ [Brand.env.spendCap]: "10" })).toBe(10)
    expect(Spend.cap({ [Brand.env.spendCap]: "$7.5" })).toBe(7.5)
    expect(Spend.cap({ [Brand.env.spendCap]: "0" })).toBeUndefined()
    expect(Spend.cap({ [Brand.env.spendCap]: "lots" })).toBeUndefined()
  })

  test("subagents count against their parent; the session stops at the cap", () => {
    const env = { [Brand.env.spendCap]: "10" }
    Spend.seed("ses_root", 4)
    Spend.link("ses_child", "ses_root")
    Spend.link("ses_grandchild", "ses_child")
    Spend.add("ses_child", 3)
    expect(Spend.refusal("ses_root", env)).toBeUndefined()
    Spend.add("ses_grandchild", 3.5)
    expect(Spend.total("ses_root")).toBeCloseTo(10.5)
    const line = Spend.refusal("ses_child", env)!
    expect(line).toContain("10.50 USD")
    expect(line).toContain("10.00 USD")
    expect(line).toContain(Brand.env.spendCap)
    expect(Spend.refusal("ses_root", {})).toBeUndefined()
  })

  test("a resumed session is seeded once", () => {
    Spend.seed("ses_a", 2)
    Spend.seed("ses_a", 9)
    expect(Spend.total("ses_a")).toBe(2)
  })
})

describe("Max confirmation names the real cost", () => {
  test("USD per request and per hour, the subagent tier and the cap", () => {
    const text = Tier.confirmMessage("rafiki-max")
    expect(text).toContain("15x credits")
    expect(text).toContain("0.08 USD per request")
    expect(text).toContain("6 to 14 USD")
    expect(text).toContain(Brand.env.spendCap)
    expect(text).not.toContain(String.fromCharCode(0x2014))
    expect(Tier.confirmMessage("rafiki-pro")).not.toContain("USD")
  })
})

describe("expired key and renewal on use (problem 4)", () => {
  const vars = ["XDG_CONFIG_HOME", "OPENCODE_TEST_HOME", Brand.env.apiKey]
  const saved: Record<string, string | undefined> = {}
  let home: string

  beforeEach(() => {
    for (const name of vars) saved[name] = process.env[name]
    home = fs.mkdtempSync(path.join(os.tmpdir(), "rafikicode-renew-"))
    delete process.env["XDG_CONFIG_HOME"]
    delete process.env[Brand.env.apiKey]
    process.env["OPENCODE_TEST_HOME"] = home
  })
  afterEach(() => {
    for (const name of vars) {
      if (saved[name] === undefined) delete process.env[name]
      else process.env[name] = saved[name]
    }
    fs.rmSync(home, { recursive: true, force: true })
  })

  const credential = (expiresInDays: number, extra: Partial<Credentials.StoredCredential> = {}): Credentials.StoredCredential => ({
    version: 1,
    key: "sk-old-not-a-real-key",
    key_id: "k-old",
    key_alias: "rafikicode-old",
    gateway_url: "http://127.0.0.1:4180/v1",
    console_url: "http://127.0.0.1:4181",
    owner: { id: "usr_1", email: "jane@example.com", name: "Jane" },
    kind: "session",
    expires_at: new Date(Date.now() + expiresInDays * 86_400_000).toISOString(),
    created_at: new Date().toISOString(),
    ...extra,
  })

  test("a 401 Expired Key becomes a sign-in prompt with the date", () => {
    const dir = Brand.configDir()
    Credentials.write(dir, credential(-3))
    const failure = Gateway.classify({
      statusCode: 401,
      responseBody: JSON.stringify({ error: { message: "Authentication Error - Expired Key. Key Expiry time 2026-11-10", type: "auth_error" } }),
    })!
    expect(failure.code).toBe(Contract.ERROR.keyRevoked)
    expect(failure.isRetryable).toBe(false)
    expect(failure.message).toMatch(/sign-in expired on \d{4}-\d{2}-\d{2}\. Run rafikicode login/)
    process.env[Brand.env.apiKey] = "sk-env-not-a-real-key"
    expect(Gateway.expiredMessage()).toContain(`The key in ${Brand.env.apiKey} has expired`)
  })

  test("a key that expires within a week is rotated before the session starts", async () => {
    const dir = Brand.configDir()
    Credentials.write(dir, credential(3))
    const posted: string[] = []
    const client = {
      consoleURL: "http://127.0.0.1:4181",
      fetch: async (input: any) => {
        posted.push(String(input))
        return new Response(
          JSON.stringify({
            access_token: "sk-new-not-a-real-key",
            key_id: "k-new",
            key_alias: "rafikicode-new",
            gateway_url: "http://127.0.0.1:4180/v1",
            console_url: "http://127.0.0.1:4181",
            expires_in: 30 * 86_400,
            owner: { id: "usr_1", email: "jane@example.com" },
            kind: "session",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      },
      sleep: async () => {},
      now: () => Date.now(),
    }
    expect(await Renew.onUse(undefined, { env: {}, dir, client })).toBe("renewed")
    expect(posted).toEqual(["http://127.0.0.1:4181/api/v1/device/refresh"])
    const stored = Credentials.read(dir)!
    expect(stored.key).toBe("sk-new-not-a-real-key")
    expect(stored.refreshed_at).toBeDefined()
    // Rotated a moment ago: not again within the hour.
    expect(await Renew.onUse("run", { env: {}, dir, client })).toBe("not-due")
  })

  test("not due, expired, a server key, the env key or another command: nothing is sent", async () => {
    const dir = Brand.configDir()
    const client = { consoleURL: "x", fetch: async () => { throw new Error("must not be called") }, sleep: async () => {}, now: () => Date.now() } as any
    Credentials.write(dir, credential(20))
    expect(await Renew.onUse(undefined, { env: {}, dir, client })).toBe("not-due")
    Credentials.write(dir, credential(-1))
    expect(await Renew.onUse(undefined, { env: {}, dir, client })).toBe("skipped")
    Credentials.write(dir, credential(3, { kind: "server" }))
    expect(await Renew.onUse(undefined, { env: {}, dir, client })).toBe("skipped")
    Credentials.write(dir, credential(3))
    expect(await Renew.onUse(undefined, { env: { [Brand.env.apiKey]: "sk-x" }, dir, client })).toBe("skipped")
    expect(await Renew.onUse("login", { env: {}, dir, client })).toBe("skipped")
  })

  test("a failed rotation changes nothing", async () => {
    const dir = Brand.configDir()
    Credentials.write(dir, credential(3))
    const client = {
      consoleURL: "http://127.0.0.1:4181",
      fetch: async () => new Response(JSON.stringify({ error: { code: "rate_limited" } }), { status: 429 }),
      sleep: async () => {},
      now: () => Date.now(),
    } as any
    expect(await Renew.onUse(undefined, { env: {}, dir, client })).toBe("failed")
    expect(Credentials.read(dir)!.key).toBe("sk-old-not-a-real-key")
  })
})

describe("the Console's update notice (problem 8)", () => {
  test("a well formed notice is shown, anything else is not", () => {
    expect(Contract.updateNotice({ message: " Rafiki AI Code 0.1.7 is out of date. " })).toBe("Rafiki AI Code 0.1.7 is out of date.")
    expect(Contract.updateNotice(undefined)).toBeUndefined()
    expect(Contract.updateNotice({ message: 3 })).toBeUndefined()
    expect(Contract.updateNotice("text")).toBeUndefined()
  })
})
