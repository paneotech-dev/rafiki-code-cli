// Subagents (the task tool) of a session on Rafiki AI Max.
//
// A subagent used to run on its parent's tier. On 23 November 2026 one key
// ran 11 Opus sessions on Max, up to 10 in the same quarter hour, at 6 to 14
// USD each, and spent 104 USD in about five hours: most of them were
// subagents of a Max session doing searches and reads. Since 0.1.17-rc.3:
//
// tier      a subagent of a Max session runs on Rafiki AI Pro
//           (Brand.subagents.maxTier), unless its agent names a model of its
//           own. RAFIKICODE_MAX_SUBAGENT_TIER=fast, pro or max chooses
//           another; max keeps the old behaviour.
// at once   at most Brand.subagents.maxParallel (3) subagents of one Max
//           session run at the same time; the others wait for a free place.
//           RAFIKICODE_MAX_PARALLEL_SUBAGENTS sets the number, 0 for no limit.
//
// Sessions on other tiers and other providers are not concerned.
import { Effect, Semaphore } from "effect"
import { Brand } from "@opencode-ai/core/brand/brand"

export const MAX = "rafiki-max"

type Env = Record<string, string | undefined>

// The tier a subagent of a session on `modelID` runs on, when its agent names no model.
export function tier(input: { providerID: string; modelID: string; env?: Env }): string {
  if (input.providerID !== Brand.provider.id || input.modelID !== MAX) return input.modelID
  const raw = (input.env ?? process.env)[Brand.env.maxSubagentTier]?.trim().toLowerCase()
  const named = raw ? (raw.startsWith("rafiki-") ? raw : `rafiki-${raw}`) : undefined
  if (named && (Brand.models as readonly string[]).includes(named)) return named
  return Brand.subagents.maxTier
}

// How many subagents of a Max session may run at once; undefined for no limit.
export function parallel(input: { providerID: string; modelID: string; env?: Env }): number | undefined {
  if (input.providerID !== Brand.provider.id || input.modelID !== MAX) return undefined
  const raw = (input.env ?? process.env)[Brand.env.maxParallelSubagents]?.trim()
  if (raw && /^\d+$/.test(raw)) return Number(raw) === 0 ? undefined : Number(raw)
  return Brand.subagents.maxParallel
}

// One semaphore per parent session, made with the limit of its first subagent.
const slots = new Map<string, Semaphore.Semaphore>()
const KEEP = 256

function slot(sessionID: string, limit: number) {
  const hit = slots.get(sessionID)
  if (hit) return hit
  const next = Semaphore.makeUnsafe(limit)
  slots.set(sessionID, next)
  while (slots.size > KEEP) slots.delete(slots.keys().next().value!)
  return next
}

// Runs a subagent within the limit of its parent session; no limit, as it is.
export function limited<A, E, R>(
  sessionID: string,
  limit: number | undefined,
  run: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  if (!limit) return run
  return slot(sessionID, limit).withPermits(1)(run)
}

// For tests.
export function reset() {
  slots.clear()
}
