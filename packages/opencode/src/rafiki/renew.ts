// Renewal of a browser sign-in on use.
//
// A key from `rafikicode login` lives 30 days at the gateway. Until
// 0.1.17-rc.3 it was renewed only when the person ran `rafikicode login`
// again inside the last week, so a key in daily use simply expired: on 23
// November 2026 the gateway had refused 26 requests with "Expired Key", and
// five keys with real use (up to 362 USD each) expired on 10 November.
//
// Now the terminal interface, `rafikicode run` and `rafikicode acp` rotate the
// stored key before they start whenever it expires within the contract's
// refresh window (7 days) and was not rotated in the last hour
// (DeviceFlow.shouldRefresh). The Console hands out a new key with the same
// tiers, budget and label (POST /api/v1/device/refresh) and retires the old
// one a minute later; this happens before the configuration is read, so the
// process only ever uses the new key. A key from the environment (a server
// key) is never rotated here. A failure is silent and changes nothing: the
// key keeps working until it expires, and then the gateway's refusal names
// the sign-in command (gateway-errors.ts, expiredMessage).
import { Brand } from "@opencode-ai/core/brand/brand"
import * as Credentials from "@opencode-ai/core/brand/credentials"
import * as DeviceFlow from "./device-flow"

// The commands that use the key for model calls right after starting.
const COMMANDS = new Set<string | undefined>([undefined, "run", "acp"])

export type Outcome = "renewed" | "not-due" | "skipped" | "failed"

export async function onUse(
  command: unknown,
  options: {
    env?: Record<string, string | undefined>
    dir?: string
    now?: number
    client?: DeviceFlow.Client
  } = {},
): Promise<Outcome> {
  const env = options.env ?? process.env
  if (!COMMANDS.has(typeof command === "string" ? command : undefined)) return "skipped"
  if (env[Brand.env.apiKey]) return "skipped"
  const dir = options.dir ?? Brand.configDir()
  let stored: Credentials.StoredCredential | undefined
  try {
    stored = Credentials.read(dir)
  } catch {
    return "skipped"
  }
  if (!stored || stored.kind === "server") return "skipped"
  const now = options.now ?? Date.now()
  // An expired key cannot rotate itself: the gateway's refusal says to sign in.
  if (stored.expires_at && Date.parse(stored.expires_at) <= now) return "skipped"
  if (!DeviceFlow.shouldRefresh(stored, now)) return "not-due"
  const c = options.client ?? DeviceFlow.client({ consoleURL: Brand.consoleFor(stored.console_url) })
  // No timeout of our own: a rotation the Console carried out but this side
  // stopped waiting for would leave the stored key retired a minute later.
  try {
    const token = await DeviceFlow.refresh(c, stored.key)
    const credential = DeviceFlow.toCredential(token, now)
    credential.refreshed_at = credential.created_at
    Credentials.write(dir, credential)
    return "renewed"
  } catch {
    return "failed"
  }
}
