// A spend cap per session, in USD, by the gateway's own count.
//
// Every answer of a Rafiki tier carries what the gateway charged for it
// (usage.cost, rafiki/served.ts). The cost of a session is the sum over its
// requests and those of its subagents. With RAFIKICODE_SPEND_CAP set (a
// number of USD, for example 10), a session that has spent that much stops
// before its next request with one clear line, instead of running on until
// the key's budget is gone: on 23 November 2026 one Max key spent 104 USD in
// about five hours. Off by default; it applies to every Rafiki tier, and is
// meant for Rafiki AI Max.
//
// The figure counts the requests answered in this process, plus the cost
// already recorded on the session's messages when the session was resumed.
import { Brand } from "@opencode-ai/core/brand/brand"

type Env = Record<string, string | undefined>

export const CODE = "session_spend_cap"

// The cap in USD, or undefined when there is none.
export function cap(env: Env = process.env): number | undefined {
  const raw = env[Brand.env.spendCap]?.trim().replace(/^\$/, "").replace(/\s*usd$/i, "")
  if (!raw || !/^\d+(\.\d+)?$/.test(raw)) return undefined
  const value = Number(raw)
  return value > 0 ? value : undefined
}

const parents = new Map<string, string>()
const spent = new Map<string, number>()
const KEEP = 1024

function trim(map: Map<string, unknown>) {
  while (map.size > KEEP) map.delete(map.keys().next().value!)
}

// The session whose cap a session counts against: its root.
export function root(sessionID: string) {
  let current = sessionID
  for (let depth = 0; depth < 16; depth++) {
    const parent = parents.get(current)
    if (!parent) return current
    current = parent
  }
  return current
}

// A subagent's session counts against its parent's.
export function link(child: string, parent: string) {
  parents.set(child, parent)
  trim(parents)
}

// The cost of one answer.
export function add(sessionID: string, usd: number) {
  if (!Number.isFinite(usd) || usd <= 0) return
  const key = root(sessionID)
  spent.set(key, (spent.get(key) ?? 0) + usd)
  trim(spent)
}

// The cost recorded on a resumed session's messages, taken once.
export function seed(sessionID: string, usd: number) {
  const key = root(sessionID)
  if (spent.has(key)) return
  spent.set(key, Number.isFinite(usd) && usd > 0 ? usd : 0)
  trim(spent)
}

export function seeded(sessionID: string) {
  return spent.has(root(sessionID))
}

export function total(sessionID: string) {
  return spent.get(root(sessionID)) ?? 0
}

const usd = (value: number) => `${value.toFixed(2)} USD`

// The line that stops a session over its cap, or undefined.
export function refusal(sessionID: string, env: Env = process.env): string | undefined {
  const limit = cap(env)
  if (limit === undefined) return undefined
  const value = total(sessionID)
  if (value < limit) return undefined
  return `This session has spent ${usd(value)}, which reaches the cap of ${usd(limit)} set with ${Brand.env.spendCap}. Start a new session, switch to a cheaper tier, or raise the cap to go on.`
}

// For tests.
export function reset() {
  parents.clear()
  spent.clear()
}
