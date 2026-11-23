// A request the gateway refuses because of how this client built it is fixed
// here, not answered by another model.
//
// The gateway moves a failed request down its fallback chain (rafiki-fast to
// rafiki-pro, rafiki-pro to GLM and Qwen), whatever the failure. For a
// provider outage that is the point. For an HTTP 400 it is not: the request
// itself is wrong, the next model answers it instead, and the person never
// learns that another model wrote the answer. From 8 to 22 November 2026 the
// gateway logged 328 DeepSeek refusals of a history without reasoning_content
// (problem 1 of the log review of 23 November); every one was answered by
// GLM, and each turn waited for two failures first.
//
// So every chat request to the gateway is first sent with
// `disable_fallbacks: true` (LiteLLM's per request switch, checked on the
// gateway 2026-11-23), after the repairs below:
//   - on a tier served by DeepSeek (Brand.provider.passesReasoning), every
//     assistant message carries reasoning_content, empty when it had none;
//   - with a reasoning effort set (thinking on), a forced tool choice
//     ("required" or a named function) becomes "auto": Claude refuses a
//     forced tool choice while thinking.
// Then:
//   - 2xx: the answer, from the tier asked for.
//   - 400, 413 or 422: returned as it is. The person sees a clear error, and no
//     other model answers in the tier's name.
//   - 429 from the key's own limits (requests or tokens per minute, budget):
//     returned as it is; another model would be refused the same way.
//   - anything else (a provider's 429, 402, 5xx): sent once more without the
//     switch, so the gateway's fallback chain does what it did before. An
//     outage still ends on the next model.
//   - no answer at all (refused, reset, timed out): thrown as it is. The
//     gateway was not reached, so its fallbacks are not the question; the
//     retry policy sends the same bytes again (rafiki/resilience.ts).
//
// RAFIKICODE_FALLBACK_GUARD=0 (off, false) turns the guard off: the request
// goes out once, with the repairs, and the gateway may fall back on a 400.
import { Brand } from "@opencode-ai/core/brand/brand"

type Fetch = (input: any, init?: any) => Promise<Response>

export function enabled(env: Record<string, string | undefined> = process.env) {
  const value = env[Brand.env.fallbackGuard]?.trim().toLowerCase()
  return !(value && ["0", "off", "false", "no"].includes(value))
}

// True for a status that says the request was wrong, not the service.
export function requestError(status: number) {
  return status === 400 || status === 413 || status === 422
}

function chatURL(input: unknown) {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request | undefined)?.url
  return typeof url === "string" && /\/chat\/completions(?:\?|$)/.test(url)
}

type Body = {
  model?: unknown
  messages?: unknown
  tool_choice?: unknown
  reasoning_effort?: unknown
  thinking?: unknown
  disable_fallbacks?: unknown
}

// The repairs, on a parsed request body. Returns the names of what changed.
export function repair(body: Body, env: Record<string, string | undefined> = process.env): string[] {
  const changed: string[] = []
  const model = typeof body.model === "string" ? body.model : ""
  if (Array.isArray(body.messages) && Brand.provider.passesReasoning(model, env)) {
    let added = 0
    for (const message of body.messages as Record<string, unknown>[]) {
      if (!message || typeof message !== "object" || message["role"] !== "assistant") continue
      if (typeof message["reasoning_content"] === "string") continue
      message["reasoning_content"] = ""
      added++
    }
    if (added > 0) changed.push(`reasoning_content on ${added} assistant message${added === 1 ? "" : "s"}`)
  }
  const thinking =
    (typeof body.reasoning_effort === "string" && body.reasoning_effort !== "none") ||
    (body.thinking !== undefined && body.thinking !== null)
  const forced =
    body.tool_choice === "required" ||
    (typeof body.tool_choice === "object" && body.tool_choice !== null && (body.tool_choice as { type?: unknown }).type === "function")
  if (thinking && forced) {
    body.tool_choice = "auto"
    changed.push("tool_choice auto while thinking")
  }
  return changed
}

function withBody(init: RequestInit | undefined, body: string): RequestInit {
  const headers = new Headers(init?.headers)
  headers.delete("content-length")
  return { ...init, headers, body }
}

// A 429 of the key's own limits, as LiteLLM words it ("Limit type: requests",
// tokens per minute, max parallel requests) or as a budget refusal.
const KEY_LIMIT = /limit type|tokens per minute|requests per minute|\btpm\b|\brpm\b|max_parallel|parallel request|budget/i

// The fetch of the gateway provider, wrapped. Requests that are not a chat
// request with a JSON body go through untouched.
export function wrap(inner: Fetch, options: { env?: Record<string, string | undefined>; log?: (line: string) => void } = {}): Fetch {
  return async (input, init) => {
    const env = options.env ?? process.env
    if (!chatURL(input) || typeof init?.body !== "string") return inner(input, init)
    let body: Body
    try {
      body = JSON.parse(init.body)
    } catch {
      return inner(input, init)
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) return inner(input, init)
    const changed = repair(body, env)
    if (changed.length > 0) options.log?.(`request repaired: ${changed.join(", ")}`)
    if (!enabled(env) || body.disable_fallbacks !== undefined) return inner(input, withBody(init, JSON.stringify(body)))

    const plain = JSON.stringify(body)
    const guarded = JSON.stringify({ ...body, disable_fallbacks: true })
    const first = await inner(input, withBody(init, guarded))
    if (first.ok || requestError(first.status)) return first
    if (first.status === 429 && KEY_LIMIT.test(await first.clone().text().catch(() => ""))) return first
    // Let go of the refused answer before asking again.
    await first.body?.cancel().catch(() => {})
    options.log?.(`tier answered ${first.status}; sent again with the gateway's fallbacks`)
    return inner(input, withBody(init, plain))
  }
}
