// Gateway (LiteLLM) failures mapped to the contract's surface codes, messages
// and exit codes (platform/docs/rafiki-code-contract-v1.md, Gateway usage and
// Error taxonomy). Called from the provider error path for the Rafiki
// provider only; every other provider keeps upstream behaviour.
import { Brand } from "@opencode-ai/core/brand/brand"
import * as Contract from "./contract"
import * as Offline from "./offline"

export interface GatewayFailure {
  code: string
  message: string
  exitCode: number
  isRetryable: boolean
}

export interface GatewayErrorInput {
  message?: string
  // The socket or TLS error code behind the failure, when the caller has one.
  code?: string
  // The error this one wrapped. An APICallError carries the socket failure
  // here, and the code on it is the only thing that tells a name that does not
  // resolve apart from a connection that was refused.
  cause?: unknown
  name?: string
  statusCode?: number
  responseBody?: string
  responseHeaders?: Record<string, string>
}

// The first errno-style code in the error and everything it wrapped. Bun and
// undici put the real cause (ENOTFOUND, ECONNREFUSED, a TLS code) two or three
// links down, and the outermost message never names it.
function codeOf(input: GatewayErrorInput): string | undefined {
  if (input.code) return input.code
  let link: unknown = input.cause
  for (let depth = 0; link && depth < 5; depth++) {
    if (typeof link !== "object") break
    const record = link as { code?: unknown; name?: unknown; cause?: unknown }
    if (typeof record.code === "string") return record.code
    // Our own header timeout is a named error, not a coded one.
    if (typeof record.name === "string" && record.name === "ProviderHeaderTimeoutError") return record.name
    link = record.cause
  }
  if (input.name === "ProviderHeaderTimeoutError") return input.name
  return undefined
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
  return Brand.consoleFor(stored) + Contract.PATH.keysPage
}

function withConsole(message: string) {
  // The contract writes the production host into its messages; on another
  // Console (staging, a local mock) the link must still be the right one.
  return message.replace("console.rafikiai.io/keys", keysPage().replace(/^https?:\/\//, ""))
}

function tierFrom(message?: string) {
  // LiteLLM lists the allowed models first and the refused one last
  // ("... Tried to access rafiki-max"), so the last alias is the one asked for.
  const tried = message?.match(/Tried to access rafiki-(fast|pro|max)/i)
  if (tried) return tried[1]!
  const all = [...(message?.matchAll(/rafiki-(fast|pro|max)/g) ?? [])]
  return all.at(-1)?.[1] ?? "requested"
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

// Why the gateway could not be reached, in the user's terms. The three network
// conditions need three different things done about them, so they are named
// separately rather than collapsed into "check the network" (rafiki/offline.ts).
// The AI SDK's own guess ("Was there a typo in the url or port?") is dropped:
// offline there is no typo, and sending someone to check a URL they never typed
// is the whole of what went wrong with this message before.
export function unreachableMessage(detail?: string, code?: string) {
  const reach = Offline.classify({ code, message: detail }) ?? "unreachable"
  return Offline.short(reach, Brand.gatewayURL())
}

// Undefined means "not a condition the contract names": upstream handling applies.
export function classify(input: GatewayErrorInput): GatewayFailure | undefined {
  const status = input.statusCode
  // Any connection that never produced an HTTP answer, not only the AI SDK's
  // own wording: a DNS failure, a dropped connection and a refused one all
  // arrive here and each gets its own message.
  const reach = status === undefined ? Offline.classify({ code: codeOf(input), message: input.message }) : undefined
  if (reach && reach !== "refused") {
    const report = Offline.describe(reach, Brand.gatewayURL())
    return {
      code: Contract.ERROR.gatewayUnavailable,
      message: Offline.short(reach, Brand.gatewayURL()),
      exitCode: report.exitCode,
      // A wifi portal or a firewall does not clear itself while a turn waits.
      isRetryable: report.isRetryable,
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
  if (status === 401) {
    return {
      code: Contract.ERROR.keyRevoked,
      message: Brand.hasKey()
        ? Contract.MESSAGE[Contract.ERROR.keyRevoked]!
        : `Not signed in. Run ${Brand.name} login, or set ${Brand.env.apiKey} for servers and CI.`,
      exitCode: Contract.EXIT.usage,
      isRetryable: false,
    }
  }
  if (status === 403) {
    const denied = body.type === Contract.GATEWAY_ERROR_TYPE.keyModelAccessDenied || /not allowed to access model/i.test(body.message ?? "")
    if (denied) {
      return {
        code: Contract.ERROR.tierNotAllowed,
        message: withConsole(Contract.MESSAGE[Contract.ERROR.tierNotAllowed]!.replace("<tier>", tierFrom(body.message))),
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
export const isRafikiProvider = Offline.isRafikiProvider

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
    if (code === Contract.ERROR.keyBudgetExhausted) return Contract.EXIT.wallet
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
