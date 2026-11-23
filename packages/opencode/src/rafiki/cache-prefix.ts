// A request prefix that stays the same from one request of a task to the
// next, so a provider can reuse its prompt cache instead of reading the same
// text at the full input price every turn.
//
// The stable part, in order: the system prompt, the working practice of the
// verify step (rafiki/verify.ts) when it is on, the project instructions, the
// MCP instructions and the skills list, the repository context (model,
// working directory, platform, project references), then the project memory. The tool definitions
// travel in their own field, sorted by name, and are the same on every
// request of a task. Nothing in the stable part changes by itself: the one
// line that does (today's date) goes into a system message of its own, after
// the stable one. A cache marker on the stable system message tells a
// provider that takes one where the reusable prefix ends.
import type { ModelMessage } from "ai"
import { Brand } from "@opencode-ai/core/brand/brand"

export interface SystemParts {
  // The repository context: the environment block and the project references.
  environment: string[]
  // The project instructions (AGENTS.md and configured files), then the house style.
  instructions: string[]
  mcp?: string
  skills?: string
  // The project memory (rafiki/memory.ts), read once per session. Last of the stable parts: it changes from one
  // session to the next, so what comes before it is still reused across sessions of the same project.
  memory?: string
  // The working practice of the verify step (rafiki/verify.ts): fixed text, so it goes first.
  practice?: string
}

// The system text that follows the system prompt, most stable first. The last entry is the volatile line, which
// the request builder takes out again (split) and sends as a message of its own.
export function order(parts: SystemParts, now: Date = new Date()): string[] {
  return [
    ...(parts.practice ? [parts.practice] : []),
    ...parts.instructions,
    ...(parts.mcp ? [parts.mcp] : []),
    ...(parts.skills ? [parts.skills] : []),
    ...parts.environment,
    ...(parts.memory ? [parts.memory] : []),
    volatile(now),
  ]
}

// The project instructions as the session first read them. AGENTS.md and the
// configured files are read again before every request; an edit during the
// session (the model's own, or the user's) would rewrite the start of the
// prefix and send the whole conversation again at the full input price. The
// first reading is kept until the session is compacted (refresh), when the
// conversation is rewritten anyway, or a new session starts.
const instructionSnapshots = new Map<string, string[]>()
const KEEP = 64

export function instructions(sessionID: string, current: string[]): string[] {
  const known = instructionSnapshots.get(sessionID)
  if (known) return known
  instructionSnapshots.set(sessionID, current)
  while (instructionSnapshots.size > KEEP) instructionSnapshots.delete(instructionSnapshots.keys().next().value!)
  return current
}

// Forgets a session's instructions, so its next request reads them again (after compaction).
export function refresh(sessionID: string) {
  instructionSnapshots.delete(sessionID)
}

// Separates the volatile lines from the stable system text. A request that carries none (a title, a summary) stays as it is.
export function split(system: readonly string[]): { stable: string[]; volatile: string[] } {
  return { stable: system.filter((part) => !isVolatile(part)), volatile: system.filter((part) => isVolatile(part)) }
}

const VOLATILE_PREFIX = "Today's date: "

// What changes by itself between two requests. Sent as its own system message after the stable one.
export function volatile(now: Date = new Date()): string {
  return VOLATILE_PREFIX + now.toDateString()
}

export function isVolatile(content: unknown): boolean {
  return typeof content === "string" && content.startsWith(VOLATILE_PREFIX)
}

// The value of RAFIKICODE_CACHE_MARKERS, or the tiers marked by default.
export function markedModels(raw: string | undefined = process.env[Brand.env.cacheMarkers]): readonly string[] | "all" {
  const value = raw?.trim().toLowerCase()
  if (!value) return Brand.provider.cacheMarkers
  if (value === "all") return "all"
  if (value === "off" || value === "0" || value === "none") return []
  return value
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "")
}

// True when requests for this model carry cache markers: the gateway provider, on a marked tier.
export function marks(model: { providerID: string; api: { id: string } }, raw?: string): boolean {
  if (model.providerID !== Brand.provider.id) return false
  const list = markedModels(raw)
  return list === "all" || list.includes(model.api.id)
}

// The marker. ttl "1h" asks the provider to keep the entry for an hour (Anthropic; written at 2x the input price
// instead of 1.25x); without it the provider's default of five minutes applies.
function marker(ttl?: "5m" | "1h") {
  return { cache_control: ttl === "1h" ? { type: "ephemeral", ttl } : { type: "ephemeral" } }
}

function withMarker(options: Record<string, any> | undefined, ttl?: "5m" | "1h"): Record<string, any> {
  return { ...options, openaiCompatible: { ...options?.openaiCompatible, ...marker(ttl) } }
}

// One message with the marker where the provider package reads it: on the message for a system or assistant
// message and for plain text, on the last part for a user or tool message made of parts.
function markMessage(msg: ModelMessage, ttl?: "5m" | "1h"): ModelMessage {
  if (msg.role !== "system" && msg.role !== "assistant" && Array.isArray(msg.content) && msg.content.length > 0) {
    const last = msg.content[msg.content.length - 1] as { type?: string; providerOptions?: Record<string, any> }
    if (last && typeof last === "object" && last.type !== "tool-approval-request" && last.type !== "tool-approval-response") {
      const content = [...msg.content.slice(0, -1), { ...last, providerOptions: withMarker(last.providerOptions, ttl) }]
      return { ...msg, content } as ModelMessage
    }
  }
  return { ...msg, providerOptions: withMarker(msg.providerOptions, ttl) } as ModelMessage
}

// Sets the cache markers for a marked tier: one at the end of the stable system text, and one on each of the last
// two conversation messages so the conversation so far is reused on the next request. Other models: unchanged.
// The stable marker takes the tier's time to live (Brand.provider.cacheTTL: one hour on rafiki-max), so a pause of
// more than five minutes reads the system text and tools from the cache instead of writing them again. The rolling
// markers keep the default: Anthropic wants entries with a longer life before those with a shorter one, which this
// order keeps.
export function mark<T extends ModelMessage>(msgs: T[], model: { providerID: string; api: { id: string } }, raw?: string): T[] {
  if (!marks(model, raw)) return msgs
  const stable = msgs.findLast((msg) => msg.role === "system" && !isVolatile(msg.content))
  const tail = msgs.filter((msg) => msg.role !== "system").slice(-2)
  const ttl = Brand.provider.cacheTTL(model.api.id)
  return msgs.map((msg) => {
    if (msg === stable) return markMessage(msg, ttl) as T
    if (tail.includes(msg)) return markMessage(msg) as T
    return msg
  })
}
