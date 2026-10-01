// Why a gateway call did not reach the gateway, and what to tell the user.
//
// Why this file exists: offline, every connection failure arrived as the same
// sentence. On a plane, a user saw
//
//   Cannot reach the model gateway at https://gateway.rafikiai.io/v1 (Was
//   there a typo in the url or port?). Check the network.
//
// There was no typo. The parenthetical is the AI SDK's guess, printed verbatim,
// and it sends the one user who cannot look anything up to check a URL they
// never typed. Worse, a network that drops packets instead of refusing them -
// a captive portal, a corporate firewall - produced that same line after four
// and a half minutes, which is a hang as far as anyone waiting is concerned.
//
// So: four conditions, because they need four different things from the user.
//
//   offline      this machine has no network at all. Reconnect.
//   blocked      something answers for the network but not for us: a wifi
//                portal to sign in to, a proxy, a firewall. Nothing to retry.
//   unreachable  the network is fine and the gateway is not answering. Not the
//                user's doing; wait, or check an override they set.
//   refused      the gateway answered, and refused the key. Sign in again.
//
// Classification reads the error's code and text only, so a condition nobody
// anticipated stays undefined and keeps the caller's existing handling.
//
// The companion to this is FIRST_CONTACT_MS: the three network classes are
// only worth distinguishing if the user is told within seconds, so the first
// gateway call of a process gets a short time-to-first-byte budget instead of
// the five minute default (provider/provider.ts).
import { Brand } from "@opencode-ai/core/brand/brand"
import * as Contract from "./contract"

export type Reach = "offline" | "blocked" | "unreachable" | "refused"

// True when a provider id is the Rafiki gateway provider. Lives here rather
// than in gateway-errors.ts so that this module depends on nothing of ours.
export function isRafikiProvider(providerID: string) {
  return providerID === Brand.provider.id
}

// The shape rafiki/startup.ts (wp/2.15-startup-diagnostics) uses for every
// failure it explains, so these four can be adopted there as further kinds
// without rewording them. `kind` there is a wider union than Reach.
export interface Report {
  kind: Reach
  // First line, after the red "Error: " prefix.
  headline: string
  // Why this most likely happened.
  cause: string
  // One thing the user can do. May be multi-line.
  step: string
  exitCode: number
  // False when retrying cannot help, so a retry policy does not wait on it.
  isRetryable: boolean
}

// How long the first gateway call of a process may go unanswered at the TCP
// level before it is reported as unreachable, in ms.
//
// This is a budget on *opening a connection*, not on the answer. It was a
// time-to-first-byte budget first, and that was wrong: a live gateway that
// takes twenty seconds to send its headers was reported as a blocked network
// (measured). Opening a socket is the part that cannot legitimately take
// twenty seconds, so that is the part that is timed, by probe() below, and the
// model's own answer keeps the full upstream budget however long it takes.
//
// 12 seconds is long enough for a far away gateway over a bad link and short
// enough that nobody thinks it has hung.
export const DEFAULT_FIRST_CONTACT_MS = 12_000

export function firstContactMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env[Brand.env.connectTimeout]
  if (raw === undefined) return DEFAULT_FIRST_CONTACT_MS
  // 0 or "off" restores the upstream behaviour for anyone whose link needs it.
  if (raw === "off" || raw === "0") return 0
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_FIRST_CONTACT_MS
}

// Has this process ever had an answer from the gateway? Until it has, a
// connection failure is reported fast; afterwards the link is known to work
// and a long wait is the model thinking, not a dead network.
let contacted = false
export function reached() {
  return contacted
}
export function markReached() {
  contacted = true
}
// Tests only: forget that the gateway was ever reached.
export function resetReached() {
  contacted = false
}

// No name resolution, no route, no interface: nothing of this machine's is
// working, so no URL is at fault.
const OFFLINE = new Set(["ENOTFOUND", "EAI_AGAIN", "EAI_NONAME", "EAI_FAIL", "ENETDOWN", "ENETUNREACH", "EHOSTDOWN"])
// A connection that went out and was never answered, or was answered by
// something that is not the gateway.
const BLOCKED = new Set([
  "ETIMEDOUT",
  "ETIMEOUT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "ERR_TLS_HANDSHAKE_TIMEOUT",
  "ProviderHeaderTimeoutError",
])
// Something at that address said no, which means the address is reachable.
const UNREACHABLE = new Set(["ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "EPIPE", "EPROTO", "ERR_SOCKET_CLOSED"])

// EHOSTUNREACH is deliberately offline rather than unreachable: "no route to
// host" is this machine's routing table having nothing to say, which is what
// being off a network looks like, not the gateway being down.
const OFFLINE_EXTRA = new Set(["EHOSTUNREACH"])

function words(input: string) {
  return input.toLowerCase()
}

// Reach for an error code, a syscall code, or free text. Undefined when the
// text names no condition here, so the caller keeps its own handling.
export function classify(input: { code?: string; message?: string; statusCode?: number }): Reach | undefined {
  if (input.statusCode === 401) return "refused"
  // A status at all means the gateway answered, so no network class applies.
  if (input.statusCode !== undefined) return undefined

  const text = words(input.message ?? "")
  // Name resolution is tested before the code, because a DNS failure's errno
  // is misleading: a resolver that never answers reports ETIMEDOUT, which on a
  // socket means a blocked connection but here means no working DNS at all,
  // and no DNS is what being off a network looks like. The failing call is
  // named in the text ("getaddrinfo ETIMEOUT gateway.rafikiai.io") when nothing
  // else distinguishes the two.
  if (text.includes("getaddrinfo") || text.includes("could not resolve") || text.includes("dns lookup"))
    return "offline"

  const code = input.code
  if (code) {
    if (OFFLINE.has(code) || OFFLINE_EXTRA.has(code)) return "offline"
    if (BLOCKED.has(code)) return "blocked"
    if (UNREACHABLE.has(code)) return "unreachable"
  }

  if (!text) return undefined
  for (const name of OFFLINE) if (text.includes(name.toLowerCase())) return "offline"
  for (const name of OFFLINE_EXTRA) if (text.includes(name.toLowerCase())) return "offline"
  for (const name of BLOCKED) if (text.includes(name.toLowerCase())) return "blocked"
  if (text.includes("timed out") || text.includes("timeout") || text.includes("certificate")) return "blocked"
  for (const name of UNREACHABLE) if (text.includes(name.toLowerCase())) return "unreachable"
  if (text.includes("connection refused") || text.includes("connection reset") || text.includes("socket connection was closed"))
    return "unreachable"
  // The AI SDK's own wording for a connection that never opened, with no code
  // of any kind behind it. It cannot tell the three apart, so neither can we:
  // "unreachable" is the honest answer and its step covers the other two.
  if (text.includes("cannot connect to api") || text.includes("unable to connect")) return "unreachable"
  return undefined
}

// The override clause, when the user pointed this process somewhere themselves:
// their own setting is the first thing worth checking.
function override() {
  return process.env[Brand.env.gatewayURL] ? ` ${Brand.env.gatewayURL} is set, so check its value first.` : ""
}

export function describe(reach: Reach, url: string = Brand.gatewayURL()): Report {
  if (reach === "offline") {
    return {
      kind: "offline",
      headline: `${Brand.product} is offline: this machine has no network connection.`,
      cause: `Probable cause: ${url} could not be looked up at all, which is what no network looks like from here. Nothing is wrong with the address or with your key.`,
      step: `Reconnect, then ask again. Everything that does not need a model keeps working offline: ${Brand.name} doctor, your session history, and reading and editing files.`,
      exitCode: Contract.EXIT.network,
      // Retrying is what made this take minutes: every attempt waits out the
      // resolver again, and a machine with no network does not acquire one
      // between two attempts seconds apart. The user reconnects and asks again.
      isRetryable: false,
    }
  }
  if (reach === "blocked") {
    return {
      kind: "blocked",
      headline: `${Brand.product} cannot get out to the network: something is holding the connection open without answering.`,
      cause: `Probable cause: a wifi sign-in page, a proxy, or a firewall between this machine and ${url}. The connection was made and then nothing came back, which a missing network does not do.`,
      step: `Open any page in a browser to see whether a wifi or guest network wants you to sign in. Behind a proxy, set HTTPS_PROXY.${override()} Then ask again, or check what is reachable:${"\n"}  ${Brand.name} doctor`,
      exitCode: Contract.EXIT.network,
      isRetryable: false,
    }
  }
  if (reach === "unreachable") {
    return {
      kind: "unreachable",
      headline: `${Brand.product} reached the network, but the model gateway at ${url} is not answering.`,
      cause: `Probable cause: the gateway is down or restarting. This machine's network is working, so this is not something you have done.`,
      step: `Try again shortly.${override()} To see what is reachable from here:${"\n"}  ${Brand.name} doctor`,
      exitCode: Contract.EXIT.network,
      isRetryable: true,
    }
  }
  return {
    kind: "refused",
    headline: `${Brand.product} reached the model gateway, and it refused your key.`,
    cause: `Probable cause: the key stored for this machine was revoked, or it has expired. The network and ${url} are both fine.`,
    step: `Sign in again:${"\n"}  ${Brand.name} login`,
    exitCode: Contract.EXIT.usage,
    isRetryable: false,
  }
}

// One line, for a caller that prints a single message rather than a report.
export function line(reach: Reach, url?: string) {
  const report = describe(reach, url)
  return `${report.headline} ${report.cause} ${report.step.replace(/\n\s*/g, " ")}`
}

// The short form the gateway error path prints: headline and the one step,
// without the cause paragraph, because it is printed under a running turn.
export function short(reach: Reach, url?: string) {
  const report = describe(reach, url)
  return `${report.headline} ${report.step.replace(/\n\s*/g, " ")}`
}

// The errno-style code in a thrown error and everything it wrapped. Bun and
// undici bury the code that matters two or three links down, and the outermost
// message rarely names it.
// The Reach an UnreachableError carries, when this error is one (or wrapped
// one). Structural rather than instanceof, so an error that crossed a worker
// or was re-wrapped by the AI SDK is still recognised.
function reachOf(error: unknown, depth = 0): Reach | undefined {
  if (!error || typeof error !== "object" || depth > 5) return undefined
  const record = error as { name?: unknown; reach?: unknown; cause?: unknown }
  if (record.name === "RafikiGatewayUnreachableError" && typeof record.reach === "string") {
    return record.reach as Reach
  }
  return reachOf(record.cause, depth + 1)
}

function thrownCode(error: unknown, depth = 0): string | undefined {
  if (!error || typeof error !== "object" || depth > 5) return undefined
  const record = error as { code?: unknown; name?: unknown; cause?: unknown }
  if (typeof record.code === "string" && record.code) return record.code
  // Our own time-to-first-byte abort is a named error, not a coded one.
  if (record.name === "ProviderHeaderTimeoutError") return "ProviderHeaderTimeoutError"
  return thrownCode(record.cause, depth + 1)
}

function thrownText(error: unknown, depth = 0): string {
  if (!error || typeof error !== "object" || depth > 5) return ""
  const record = error as { message?: unknown; cause?: unknown }
  const own = typeof record.message === "string" ? record.message : ""
  return [own, thrownText(record.cause, depth + 1)].filter(Boolean).join(" ")
}

// A thrown gateway failure as a message, a retry decision and the contract
// metadata, or undefined when it is not this provider's network failure and the
// caller's own handling should stand.
export function fromThrown(
  error: unknown,
  providerID: string,
): { message: string; isRetryable: boolean; metadata: Record<string, string> } | undefined {
  if (!isRafikiProvider(providerID)) return undefined
  // The probe already decided, and says so in the error it aborted with; its
  // own message would not classify, because it is the explanation rather than
  // the failure.
  const probed = reachOf(error)
  const code = probed ? "RafikiGatewayUnreachable" : thrownCode(error)
  const reach = probed ?? classify({ code, message: thrownText(error) })
  // "refused" needs the HTTP status, which a thrown socket error does not have.
  if (!reach || reach === "refused") return undefined
  const report = describe(reach)
  return {
    message: short(reach),
    isRetryable: report.isRetryable,
    metadata: {
      rafiki_code: Contract.ERROR.gatewayUnavailable,
      rafiki_reach: reach,
      ...(code ? { code } : {}),
    },
  }
}

// The error a probe failure aborts the real request with, so the usual
// classification applies to it and nothing has to special-case a probe.
export class UnreachableError extends Error {
  override readonly name = "RafikiGatewayUnreachableError"
  constructor(
    readonly reach: Reach,
    readonly code: string,
  ) {
    super(short(reach))
  }
}

// True when this machine is configured to send this URL through a proxy.
// NO_PROXY exempts hosts from it, so a proxy set for everything else does not
// disable the probe for a gateway that is dialled directly.
export function proxied(target: string, env: Record<string, string | undefined> = process.env) {
  const where = hostPort(target)
  if (!where) return false
  const pick = (...names: string[]) => names.map((name) => env[name]).find((value) => value && value.trim())
  const proxy =
    pick("ALL_PROXY", "all_proxy") ??
    (target.startsWith("https:") ? pick("HTTPS_PROXY", "https_proxy") : pick("HTTP_PROXY", "http_proxy"))
  if (!proxy) return false
  const no = pick("NO_PROXY", "no_proxy") ?? ""
  if (no.trim() === "*") return false
  for (const raw of no.split(",")) {
    const entry = raw.trim().toLowerCase().replace(/^\./, "")
    if (!entry) continue
    const host = where.host.toLowerCase()
    if (host === entry || host.endsWith("." + entry)) return false
  }
  return true
}

function hostPort(target: string) {
  try {
    const url = new URL(target)
    const port = url.port ? Number(url.port) : url.protocol === "http:" ? 80 : 443
    return { host: url.hostname, port }
  } catch {
    return undefined
  }
}

// Open a bare TCP connection to the gateway and close it, to find out whether
// this machine can reach it at all. Resolves to the Reach when it cannot, and
// to undefined when it can.
//
// Used alongside the first real request rather than before it, so it costs no
// latency when the network is fine: whichever finishes first decides. It runs
// once per process (reached()).
export async function probe(
  target: string,
  budgetMs = firstContactMs(),
  env: Record<string, string | undefined> = process.env,
): Promise<Reach | undefined> {
  const where = hostPort(target)
  if (!where || budgetMs <= 0) return undefined
  // Behind a proxy the request never dials the gateway, it dials the proxy, so
  // a direct probe would report a gateway that is working fine as unreachable
  // and abort a call that would have succeeded. The proxy's own failure still
  // gets classified when the real request fails, just not as quickly.
  if (proxied(target, env)) return undefined
  const net = await import("node:net")
  return await new Promise<Reach | undefined>((resolve) => {
    let settled = false
    const finish = (reach: Reach | undefined) => {
      if (settled) return
      settled = true
      socket.removeAllListeners()
      socket.destroy()
      resolve(reach)
    }
    const socket = net.connect({ host: where.host, port: where.port })
    socket.setTimeout(budgetMs)
    socket.once("connect", () => {
      markReached()
      finish(undefined)
    })
    // No answer at all within the budget: a portal, a proxy or a firewall that
    // drops rather than refuses.
    socket.once("timeout", () => finish("blocked"))
    socket.once("error", (error: NodeJS.ErrnoException) => finish(classify({ code: error.code, message: error.message }) ?? "unreachable"))
  })
}

// Probe the gateway for the first call of a process and abort that call when
// the gateway cannot be reached. Returns at once; the abort, if it comes,
// carries an UnreachableError that classifies itself.
export function guardFirstContact(target: string, ctl: AbortController) {
  probe(target)
    .then((reach) => {
      if (reach) ctl.abort(new UnreachableError(reach, "RafikiGatewayUnreachable"))
    })
    .catch(() => {})
}
