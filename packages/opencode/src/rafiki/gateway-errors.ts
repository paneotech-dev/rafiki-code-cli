// Gateway (LiteLLM) failures mapped to the contract's surface codes, messages
// and exit codes (platform/docs/rafiki-code-contract-v1.md, Gateway usage and
// Error taxonomy). Called from the provider error path for the Rafiki
// provider only; every other provider keeps upstream behaviour.
import { Brand } from "@opencode-ai/core/brand/brand"
import * as Contract from "./contract"

// rafiki/spend.ts: a session over its spend cap stops like an empty budget.
const SPEND_CAP = "session_spend_cap"

export interface GatewayFailure {
  code: string
  message: string
  exitCode: number
  isRetryable: boolean
}

export interface GatewayErrorInput {
  message?: string
  statusCode?: number
  responseBody?: string
  responseHeaders?: Record<string, string>
}

function parse(body?: string): { type?: string; message?: string } {
  if (!body) return {}
  try {
    const raw = JSON.parse(body)
    const error = raw && typeof raw === "object" ? (raw.error ?? raw) : undefined
    if (!error || typeof error !== "object") return {}
    return {
      type: typeof error.type === "string" ? error.type : undefined,
      message: typeof error.message === "string" ? error.message : undefined,
    }
  } catch {
    return {}
  }
}

function keysPage() {
  // The key page of the Console that issued the stored login, when this
  // process uses one; a server key from the environment names no Console.
  let stored: string | undefined
  if (!process.env[Brand.env.apiKey]) {
    try {
      stored = Brand.credential()?.console_url
    } catch {
      stored = undefined
    }
  }
  return Brand.keysURL(Brand.consoleFor(stored))
}

function withConsole(message: string) {
  // The contract writes the production host into its messages; on another
  // Console (staging, a local mock) the link must still be the right one.
  const page = keysPage().replace(/^https?:\/\//, "")
  return message.replace("console.rafikiai.io/keys", page).replace("code.rafikiai.io/keys", page)
}

function tierFrom(message?: string) {
  // LiteLLM lists the allowed models first and the refused one last
  // ("... Tried to access rafiki-max"), so the last alias is the one asked for.
  const tried = message?.match(/Tried to access rafiki-(fast|pro|max)/i)
  if (tried) return tried[1]!
  const all = [...(message?.matchAll(/rafiki-(fast|pro|max)/g) ?? [])]
  return all.at(-1)?.[1] ?? "requested"
}

// "max" in the sentence, "Max" where it names the box on the approval page.
function tierMessage(tier: string) {
  const box = tier === "requested" ? "the tier" : tier[0]!.toUpperCase() + tier.slice(1)
  return Contract.MESSAGE[Contract.ERROR.tierNotAllowed]!.replace("<tier>", tier).replace("<Tier>", box)
}

function retryAfter(headers?: Record<string, string>) {
  const raw = headers?.["retry-after"] ?? headers?.["Retry-After"]
  const seconds = Number(raw)
  return Number.isFinite(seconds) && seconds > 0 ? String(Math.ceil(seconds)) : "a few"
}

// The AI SDK reports a refused, reset or unresolvable connection as an API
// call error with no status and this message prefix.
const UNREACHABLE = /^Cannot connect to API\b/i
// Session errors built from socket and stream failures, not HTTP answers.
const NETWORK_CODES = new Set(["ECONNRESET", "ProviderHeaderTimeoutError", "ProviderResponseStreamError"])

export function unreachableMessage(detail?: string) {
  const override = process.env[Brand.env.gatewayURL] ? `, and ${Brand.env.gatewayURL} which is set` : ""
  const cause = detail ? ` (${detail.replace(UNREACHABLE, "").replace(/^[:\s]+/, "")})` : ""
  return `Cannot reach the model gateway at ${Brand.gatewayURL()}${cause}. Check the network${override}.`
}

// What to do about a sign in that is missing or has expired, in one sentence.
// provider/error.ts ends its message for a proxy's 401 page with the same one.
export function signInStep() {
  return `Run ${Brand.name} login, or set ${Brand.env.apiKey} for servers and CI.`
}

// The gateway's answer for a key past its expiry date (LiteLLM: "Authentication
// Error - Expired Key"). Code session keys live 30 days; on 23 November 2026
// one key was still used 13 days after it expired and got 14 refusals in a row
// with no hint of what to do.
const EXPIRED = /expired key|key (?:has )?expired/i

// The sign-in prompt for an expired key: when it expired, and the one command
// that fixes it. A server key from the environment is replaced on the key page.
export function expiredMessage(now: number = Date.now()) {
  if (process.env[Brand.env.apiKey])
    return `The key in ${Brand.env.apiKey} has expired. Create a new key at ${keysPage()} and set ${Brand.env.apiKey} to it.`
  let expires: string | undefined
  try {
    expires = Brand.credential()?.expires_at
  } catch {
    expires = undefined
  }
  const date = expires && !Number.isNaN(Date.parse(expires)) && Date.parse(expires) <= now ? expires.slice(0, 10) : undefined
  return `Your ${Brand.product} sign-in ${date ? `expired on ${date}` : "has expired"}. Run ${Brand.name} login to sign in again in your browser; your sessions and settings stay as they are.`
}

// Undefined means "not a condition the contract names": upstream handling applies.
export function classify(input: GatewayErrorInput): GatewayFailure | undefined {
  const status = input.statusCode
  if (!status && UNREACHABLE.test(input.message ?? "")) {
    return {
      code: Contract.ERROR.gatewayUnavailable,
      message: unreachableMessage(input.message),
      exitCode: Contract.EXIT.network,
      isRetryable: true,
    }
  }
  if (!status) return undefined
  const body = parse(input.responseBody)

  if (status === 429 && body.type === Contract.GATEWAY_ERROR_TYPE.budgetExceeded) {
    return {
      code: Contract.ERROR.keyBudgetExhausted,
      message: withConsole(Contract.MESSAGE[Contract.ERROR.keyBudgetExhausted]!),
      exitCode: Contract.EXIT.wallet,
      isRetryable: false,
    }
  }
  if (status === 401 && EXPIRED.test(`${body.message ?? ""} ${input.message ?? ""} ${input.responseBody ?? ""}`)) {
    return {
      code: Contract.ERROR.keyRevoked,
      message: expiredMessage(),
      exitCode: Contract.EXIT.usage,
      isRetryable: false,
    }
  }
  if (status === 401) {
    return {
      code: Contract.ERROR.keyRevoked,
      message: Brand.hasKey()
        ? Contract.MESSAGE[Contract.ERROR.keyRevoked]!
        : `Not signed in. ${signInStep()}`,
      exitCode: Contract.EXIT.usage,
      isRetryable: false,
    }
  }
  if (status === 403) {
    const denied = body.type === Contract.GATEWAY_ERROR_TYPE.keyModelAccessDenied || /not allowed to access model/i.test(body.message ?? "")
    if (denied) {
      return {
        code: Contract.ERROR.tierNotAllowed,
        message: withConsole(tierMessage(tierFrom(body.message))),
        exitCode: Contract.EXIT.usage,
        isRetryable: false,
      }
    }
  }
  if (status === 429) {
    return {
      code: Contract.ERROR.rateLimited,
      message: Contract.MESSAGE[Contract.ERROR.rateLimited]!.replace("<n>", retryAfter(input.responseHeaders)),
      exitCode: Contract.EXIT.network,
      isRetryable: true,
    }
  }
  if (status === 504 || status === 408) {
    return {
      code: Contract.ERROR.requestTimeout,
      message: Contract.MESSAGE[Contract.ERROR.requestTimeout]!,
      exitCode: Contract.EXIT.network,
      isRetryable: true,
    }
  }
  if (status >= 500) {
    return {
      code: Contract.ERROR.gatewayUnavailable,
      message: Contract.MESSAGE[Contract.ERROR.gatewayUnavailable]!,
      exitCode: Contract.EXIT.network,
      isRetryable: true,
    }
  }
  return undefined
}

// True when the error belongs to the Rafiki gateway provider.
export function isRafikiProvider(providerID: string) {
  return providerID === Brand.provider.id
}

// The exit code for a session error object as the run command sees it
// (`{ name, data: { statusCode, responseBody, metadata } }`), or undefined
// when it is not a gateway condition the contract maps.
export function exitCodeFor(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined
  const data = (error as { data?: Record<string, unknown> }).data
  if (!data || typeof data !== "object") return undefined
  const metadata = data["metadata"] as Record<string, unknown> | undefined
  const code = metadata?.["rafiki_code"]
  if (typeof code === "string") {
    if (code === Contract.ERROR.keyBudgetExhausted || code === SPEND_CAP) return Contract.EXIT.wallet
    if (code === Contract.ERROR.keyRevoked || code === Contract.ERROR.tierNotAllowed) return Contract.EXIT.usage
    return Contract.EXIT.network
  }
  // Connection failures that never produced an HTTP answer are network class too.
  if ((error as { name?: string }).name === "APIError" && data["statusCode"] === undefined) {
    if (typeof metadata?.["code"] === "string" && NETWORK_CODES.has(metadata["code"])) return Contract.EXIT.network
    if (typeof data["message"] === "string" && UNREACHABLE.test(data["message"])) return Contract.EXIT.network
  }
  return undefined
}

// A budget, revocation or tier refusal does not fix itself: the retry policy
// must not wait on it, whatever the body text pattern-matches.
export function neverRetry(error: unknown): boolean {
  const code = exitCodeFor(error)
  return code === Contract.EXIT.wallet || code === Contract.EXIT.usage
}

// Retries after a connection failure to the Rafiki gateway. The upstream
// backoff (5 retries, 2 s doubling to 30 s) made an unreachable gateway take
// about 70 s to report; one retry reports it in a few seconds. Other failures
// and other providers keep the upstream limit.
export const CONNECTION_RETRIES = 1

export function retryLimit(providerID: string, error: unknown, upstream: number) {
  if (!isRafikiProvider(providerID)) return upstream
  return exitCodeFor(error) === Contract.EXIT.network ? CONNECTION_RETRIES : upstream
}

export function annotate(failure: GatewayFailure, metadata?: Record<string, string>): Record<string, string> {
  return { ...(metadata ?? {}), rafiki_code: failure.code }
}
