// Rafiki Code brand layer. Every value that distinguishes rafikicode from the
// upstream project lives in this directory. Core files import from here through
// single line touchpoints and never hard code product names, paths, or
// gateway details, so upstream merges stay cheap.
import os from "os"
import path from "path"
import { existsSync } from "fs"
import { logo, plain } from "./wordmark"
import { houseStyle } from "./house-style"
import * as Credentials from "./credentials"
import { InstallationChannel, InstallationLocal, InstallationVersion } from "../installation/version"

const gatewayDefault = "https://gateway.rafikiai.io/v1"
const consoleDefault = "https://console.rafikiai.io"
const codeAppDefault = "https://code.rafikiai.io"
const providerID = "rafiki"
const models = ["rafiki-fast", "rafiki-pro", "rafiki-max"] as const
const labels: Record<(typeof models)[number], string> = {
  "rafiki-fast": "Rafiki AI Fast",
  "rafiki-pro": "Rafiki AI Pro",
  "rafiki-max": "Rafiki AI Max",
}

// Request defaults for the gateway tiers. rafiki-fast is a reasoning model
// (its completion tokens include reasoning), so a small output cap can end a
// turn with no answer at all. Measured on the gateway 2026-09-13: a streamed
// rafiki-fast call with reasoning_effort "low" reasons exactly as much as one
// with no effort parameter, while "none" reasons not at all, and a scaffold
// sized answer needs about 64000 output tokens with default reasoning. So fast
// gets a 64000 token output limit and sends no effort by default.
//
// rafiki-pro also gets 64000 since 10 October 2026. With 32000, a single pro
// request on a short task (the regex-log task of the rc.5 evaluation run)
// spent 31996 tokens reasoning, still checking its answer, and wrote nothing.
// rafiki-max keeps 32000: it takes effort variants, and nothing
// has shown it running out. A turn that still runs out on any tier is tried
// again once with a larger budget (packages/opencode/src/rafiki/reasoning.ts).
//
// Turning reasoning off: every tier with variants offers none, low, medium and
// high. The none variant sends reasoning_effort "none" (rafikicode run
// --variant none, or ctrl+t to cycle variants in the terminal interface), and
// RAFIKICODE_REASONING_EFFORT=none sends it on every tier. Until 2026-10-24
// rafiki-pro (then GLM) sent no effort and offered no variants: a call
// carrying one was answered by the max fallback instead of pro. Since then pro
// is served by DeepSeek V4 Pro, from the same provider as fast, and takes the
// same variants. The two env names let the orchestrator set
// a per turn budget for the engine in a sandbox.
const reasoningEfforts = ["none", "low", "medium", "high"] as const
type ReasoningEffort = (typeof reasoningEfforts)[number]
const requestDefaults: Record<(typeof models)[number], { output: number; effort?: ReasoningEffort; variants: boolean }> = {
  "rafiki-fast": { output: 64_000, variants: true },
  "rafiki-pro": { output: 64_000, variants: true },
  "rafiki-max": { output: 32_000, variants: true },
}
// Tiers kept out of the model lists people choose from: the terminal
// interface picker (/models), rafikicode models, and the model option an
// editor gets over ACP. Empty since 10 October 2026 (owner's decision): every
// tier, Rafiki Max included, is offered to every user, with its price in
// credits, and the interface confirms once before a session moves to Rafiki
// Max (tier.ts). This is the one switch: list a tier here to hide it again. A
// tier listed here stays registered with the gateway provider, so a model set
// explicitly (config "model", --model, a session already on it) keeps working
// and stays visible as the current choice.
const unlistedModels: readonly string[] = []
// Tiers whose requests carry a prompt cache marker at the end of the stable
// system text (packages/opencode/src/rafiki/cache-prefix.ts). A tier belongs
// here when the provider behind it caches only what a request marks. The
// other tiers cache a repeated prefix by themselves; the gateway hands an
// unknown message field through to some of them, so they get no marker.
// RAFIKICODE_CACHE_MARKERS overrides the list for one run.
const cacheMarkerModels: readonly string[] = ["rafiki-max"]
// Tiers that take images (screenshots, attached pictures). The models behind
// rafiki-fast (deepseek-flash) and rafiki-max read images. Measured on the
// gateway 2026-10-24 with a plain colour PNG: rafiki-fast sees it on the chat
// route, in a user message and in a tool result, since the gateway change of
// that evening (live-changes-2026-10-24/flash-images; before it the gateway
// sent only the text, about 50 prompt tokens). rafiki-pro (deepseek-v4-pro)
// reads no images: DeepSeek ignores them, so its screenshots are looked at by
// rafiki-fast (rafiki/routing.ts, purpose "look"). A tier without images and
// with no tier here to look for it gets the page described in numbers.
const imageModels: readonly string[] = ["rafiki-fast", "rafiki-max"]
// Tiers served by DeepSeek (deepseek-flash behind rafiki-fast, DeepSeek V4 Pro
// behind rafiki-pro). In thinking mode DeepSeek refuses a request with HTTP
// 400 ("The reasoning_content in the thinking mode must be passed back to the
// API") when an assistant message of the open tool call chain carries no
// reasoning_content. The upstream padding keyed on a model id containing
// "deepseek", which the gateway aliases never match: from 8 to 22 November
// 2026 the gateway logged 328 such refusals, each answered by its fallback
// (GLM) instead, and the session stayed on GLM. Every assistant message sent
// to these tiers now carries reasoning_content, empty when there was none
// (an empty string is accepted, measured on the gateway 2026-11-23).
// RAFIKICODE_REASONING_PASSBACK (all, off, or tier names) overrides the list.
const reasoningPassbackModels: readonly string[] = ["rafiki-fast", "rafiki-pro"]

// What each tier can take, from the documentation of the model behind it on
// the gateway (/opt/rafiki/litellm-config.yaml on staging, read 2026-10-04).
// The gateway publishes no window for these deployments, so the figures are
// kept here; when the gateway moves a tier to another model, this table moves
// with it.
//   rafiki-fast  deepseek/deepseek-flash    DeepSeek API docs, Models and
//                Pricing, read 2026-10-04: 1M context, 384K maximum output.
//   rafiki-pro   openai/glm-5.3 (Z.ai)      Z.ai docs, GLM-5.3 guide, read
//                2026-10-04: 1M context, 128K maximum output. Served by
//                deepseek-v4-pro since 2026-10-24; the limits are kept.
//   rafiki-max   anthropic/claude-sonnet-5  Anthropic docs, Claude Sonnet 5
//                model page, read 2026-10-04: 1M context, 128K max output.
// context is the window the interface measures "% used" against. output is
// the upstream maximum, which caps RAFIKICODE_MAX_OUTPUT_TOKENS; what a
// request asks for is requestDefaults above. input is what the gateway takes
// in one request: since 2026-10-24 it refuses a request over 200000 input
// tokens on every tier with HTTP 413 (invalid_request_error,
// context_length_exceeded). It is registered as the input limit, so the
// compaction check (packages/opencode/src/session/overflow.ts) never lets a
// session reach it: the lower of compactAt below and the input limit less the
// output reserve.
const gatewayInputCap = 200_000
const tierLimits: Record<(typeof models)[number], { context: number; output: number; input: number }> = {
  "rafiki-fast": { context: 1_000_000, output: 384_000, input: gatewayInputCap },
  "rafiki-pro": { context: 1_000_000, output: 128_000, input: gatewayInputCap },
  "rafiki-max": { context: 1_000_000, output: 128_000, input: gatewayInputCap },
}
// When a session is compacted. Until 2026-10-04 every tier was registered with
// a 128000 token window, so a session was compacted at about 64000 tokens on
// fast and 96000 on pro and max. From 2026-10-05 a session used the whole
// window of its tier (about 936000 tokens on fast, 968000 on pro and max), and
// every turn of a long session resent that history: a 237 request hour on pro
// averaged 277000 input tokens per request. Since 2026-10-13 (owner's
// decision) a session on any tier is compacted once its context reaches
// compactAt tokens. The point is not registered as an input limit: the window
// stays the real 1M, which the interface measures "% used" against, and the
// compaction check (packages/opencode/src/session/overflow.ts) takes the lower
// of this point and the window less the output a request may ask for.
// compaction.threshold in the config and RAFIKICODE_COMPACT_AT move it.
//
// Since 2026-11-23 the point is per tier: 100000 on fast and pro, 80000 on
// max (was 150000 everywhere). The log review of 23 November found 65 % of
// requests above 60000 tokens and a mean of 79700, most of a session spent
// between 60000 and 150000; on max every token resent costs a cache read or
// write at Claude prices. compactAt is the point of a Rafiki model that is not
// in the table.
const compactAt = 100_000
const compactAtByTier: Record<(typeof models)[number], number> = {
  "rafiki-fast": 100_000,
  "rafiki-pro": 100_000,
  "rafiki-max": 80_000,
}
// Subagents of a session on rafiki-max (the task tool). On the 23 November
// Max day, 10 Opus sessions ran in the same quarter hour at 6 to 14 USD each,
// most of them subagents that inherited the parent's tier. A subagent of a
// Max session runs on maxSubagentTier unless its agent names a model of its
// own, and at most maxParallelSubagents of them run at once.
// RAFIKICODE_MAX_SUBAGENT_TIER (fast, pro or max) and
// RAFIKICODE_MAX_PARALLEL_SUBAGENTS (a number, 0 for no limit) override them.
const maxSubagentTier = "rafiki-pro"
const maxParallelSubagents = 3
// The time to live of the cache marker at the end of the stable system text on
// rafiki-max (Anthropic: "5m" or "1h"). A 1 hour entry costs 2x input to write
// instead of 1.25x, and is read at 0.1x for an hour instead of five minutes,
// so a pause of more than five minutes no longer writes the whole prefix
// again. Cache writes were 40 % of the Opus spend on 23 November. The rolling
// markers on the last messages keep 5 minutes. RAFIKICODE_MAX_CACHE_TTL (5m,
// 1h) overrides it.
const maxCacheTTL = "1h"
// A single request above this many tokens shows one line suggesting /compact
// or a new session (compaction.warn_at, RAFIKICODE_WARN_AT).
const warnAt = 200_000

const outputFloor = 1_024

// The command this process runs, set by Brand.markCommand before the handler.
let surfaceCommand: string | undefined

const warned = new Set<string>()
function warnOnce(message: string) {
  if (warned.has(message)) return
  warned.add(message)
  process.stderr.write(message + "\n")
}

function parseURL(value: string) {
  try {
    return new URL(value)
  } catch {
    return undefined
  }
}

// Hosts that name this machine. URL parsing gives [::1] with brackets.
const loopbackNames = new Set(["127.0.0.1", "[::1]", "::1", "localhost"])
function isLoopback(hostname: string) {
  return loopbackNames.has(hostname.toLowerCase())
}

// A URL the key or a download may use: https with a plain host (no user
// info), or plain http when allowHttp says the host qualifies.
function safeURL(value: string | undefined, allowHttp: (url: URL) => boolean) {
  if (!value) return false
  const url = parseURL(value)
  if (!url || url.username || url.password) return false
  if (url.protocol === "https:") return true
  return url.protocol === "http:" && allowHttp(url)
}

// Release override from the environment, when it is safe to download from:
// https, or plain http to a literal loopback address (127.0.0.1 or [::1])
// with the installer test switch set, the same rule as install/install.sh.
function releaseOverride(name: string) {
  const value = process.env[name]
  const loopbackAllowed = process.env[Brand.env.allowHttpLoopback] === "1"
  return safeURL(value, (url) => loopbackAllowed && ["127.0.0.1", "[::1]"].includes(url.hostname)) ? value : undefined
}

// The gateway receives the key, so it is https only; plain http is accepted
// for this machine (local mocks and tunnels).
function gatewayAllowed(value: string | undefined) {
  return safeURL(value, (url) => isLoopback(url.hostname))
}

// The Console receives the key as well (whoami, refresh, logout, doctor), so
// the same rule applies: https, or plain http on this machine.
function consoleAllowed(value: string | undefined) {
  return safeURL(value, (url) => isLoopback(url.hostname))
}

// Schema files are served from the release tag of the running binary. A tag
// never moves and carries the schema generated for that version, so the URL
// written into a config file keeps resolving after later releases. Builds that
// are not a release (local runs, 0.0.0 snapshots, other channels) point at
// schemaFallbackTag, a published tag, so their URL resolves as well.
const schemaBase = "https://raw.githubusercontent.com/paneotech-dev/rafiki-code-cli"
const schemaFallbackTag = "v0.1.4"
const releaseVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/
type SchemaKind = "config" | "tui"

function schemaURL(kind: SchemaKind, version: string = InstallationVersion, channel: string = InstallationChannel) {
  const release = channel === "latest" && releaseVersion.test(version) && !version.startsWith("0.0.0-")
  return `${schemaBase}/${release ? `v${version}` : schemaFallbackTag}/schema/${kind}.json`
}

// Written by v0.1.0 and v0.1.1. The main branch carries no schema directory,
// so these return 404 and editors warn about the file.
const brokenSchemaURLs: Record<SchemaKind, string> = {
  config: `${schemaBase}/main/schema/config.json`,
  tui: `${schemaBase}/main/schema/tui.json`,
}

// Config text with a broken $schema value replaced by url, or undefined when
// there is nothing to replace. Acts only when the parsed $schema value is the
// exact broken URL and the text holds that key and value exactly once; every
// other byte of the file stays as it was.
function schemaRepair(text: string, value: unknown, kind: SchemaKind = "config", url: string = schemaURL(kind)) {
  const broken = brokenSchemaURLs[kind]
  if (value !== broken) return undefined
  const pattern = new RegExp(`("\\$schema"\\s*:\\s*)"${broken.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}"`, "g")
  if (text.match(pattern)?.length !== 1) return undefined
  return text.replace(pattern, (_, key: string) => `${key}"${url}"`)
}

// A page of the Rafiki AI Code app when base is the production Console. Any
// other Console (staging, a local mock) keeps every key on its own /keys.
function pageFor(base: string, page: "/keys" | "/sessions") {
  const clean = base.replace(/\/+$/, "")
  return clean === consoleDefault ? `${codeAppDefault}${page}` : `${clean}/keys`
}

export const Brand = {
  // Binary and script name, also the npm package name.
  name: "rafikicode",
  // Human readable product name.
  product: "Rafiki AI Code",
  // The console that holds the account and its credit, as people see it named.
  consoleName: "Rafiki AI Console",
  // Where a new person creates a Rafiki AI account for Rafiki AI Code.
  signup: "https://accounts.rafikiai.io/signup?product=code",
  // The company that makes the product, as the product names itself.
  vendor: "PANEOTECH",
  // Short prefix for terminal window titles.
  short: "RC",
  // Subdirectory name under the XDG data, cache, state, and temp roots.
  dir: "rafikicode",
  // Directory under the user's home holding config.json and AGENTS.md.
  configDirName: ".rafikicode",
  // File seeded and read first inside the config directory.
  configFile: "config.json",
  // Every file read from the global config directory, preferred first; the
  // upstream names are read silently for compatibility.
  globalFiles: ["config.json", "opencode.json", "opencode.jsonc"],
  homepage: "https://code.rafikiai.io",
  // Public README and issue tracker, opened from the TUI ("Open docs", crash screen).
  docs: "https://github.com/paneotech-dev/rafiki-code-cli",
  issues: "https://github.com/paneotech-dev/rafiki-code-cli/issues/new",
  // Short form of the global config path, used in hints and error messages.
  configHint: "~/.rafikicode/config.json",
  // Name of the built in default TUI theme (theme/assets/opencode.json upstream).
  theme: "rafikicode",
  // Project level configuration: the directory and file base name the fork
  // prefers and documents, plus the upstream names it keeps reading silently.
  project: {
    dir: ".rafikicode",
    file: "rafikicode",
    // Preferred first, so a search finds ours before an upstream leftover.
    dirs: [".rafikicode", ".opencode"],
    fileNames: ["rafikicode", "opencode"],
    files: ["rafikicode.json", "rafikicode.jsonc", "opencode.json", "opencode.jsonc"],
    isDir(dir: string) {
      return Brand.project.dirs.includes(path.basename(dir))
    },
    // True when project configuration must not load from the working tree:
    // OPENCODE_DISABLE_PROJECT_CONFIG or RAFIKICODE_DISABLE_PROJECT_CONFIG set
    // to 1 or true. Read on every call, like the upstream flag.
    configDisabled() {
      return [Brand.env.disableProjectConfig, "OPENCODE_DISABLE_PROJECT_CONFIG"].some((name) =>
        ["1", "true"].includes(process.env[name]?.toLowerCase() ?? ""),
      )
    },
    // Directory to write project files into: an existing one under root,
    // ours first, else ours.
    dirIn(root: string) {
      for (const name of Brand.project.dirs) {
        const dir = path.join(root, name)
        if (existsSync(dir)) return dir
      }
      return path.join(root, Brand.project.dir)
    },
  },
  // JSON schemas written as $schema into generated config files, pinned to the
  // release tag of the running binary (see schemaURL). Regenerate before tagging
  // with: bun run packages/opencode/script/schema.ts schema/config.json schema/tui.json
  schema: {
    config: schemaURL("config"),
    tui: schemaURL("tui"),
    fallbackTag: schemaFallbackTag,
    broken: brokenSchemaURLs,
    url: schemaURL,
    repair: schemaRepair,
  },
  // Upstream hosted providers are never offered: without them an install
  // without a key shows no upstream model names, and every model goes
  // through the gateway.
  disabledProviders: ["opencode", "opencode-go"],
  // Provider scope (docs/security/provider-scope.md). The official binary
  // offers only the rafiki provider: enabled_providers is set to this list
  // after every config source is merged (guard.ts providerScope), so a user,
  // project, managed or env config cannot widen it. This is product scope,
  // not a security control: a rebuilt binary can drop it, and the gateway is
  // what refuses keys the Console did not mint.
  providers: {
    enabled: [providerID] as readonly string[],
    // The one escape hatch. When true, enabled_providers and
    // disabled_providers from user level config (~/.rafikicode/config.json,
    // OPENCODE_CONFIG, OPENCODE_CONFIG_CONTENT, managed config) are honoured,
    // the upstream providers command is registered again, and a run or the
    // terminal interface may start without a Rafiki key. Project config never
    // widens the scope. Off in the official build; a build time choice, open
    // for Julien (memo D5).
    userOverride: false,
    // Test affordance, not a user setting: the upstream test suites configure
    // their own providers, so a source run (no release channel compiled in)
    // with RAFIKICODE_TEST_PROVIDER_SCOPE=off behaves as if userOverride were
    // on. Every built binary has a channel and ignores the variable.
    testEnv: "RAFIKICODE_TEST_PROVIDER_SCOPE",
    testing() {
      return InstallationLocal && process.env[Brand.providers.testEnv] === "off"
    },
    // True when the scope is open: the escape hatch, or the test affordance.
    open() {
      return Brand.providers.userOverride || Brand.providers.testing()
    },
  },
  // Agent Client Protocol (rafikicode acp). The auth method id is an opaque
  // string to clients, which echo it back in authenticate; the upstream id is
  // still accepted there for clients that remembered it.
  acp: {
    authMethod: "rafikicode-login",
    legacyAuthMethods: ["opencode-login"] as readonly string[],
  },
  // The local HTTP server (serve, web, acp, attach): basic auth password and
  // user name. The RAFIKICODE_ names are the documented ones; the upstream
  // names still work when the RAFIKICODE_ one is not set.
  server: {
    env: { password: "RAFIKICODE_SERVER_PASSWORD", username: "RAFIKICODE_SERVER_USERNAME" },
    legacyEnv: { password: "OPENCODE_SERVER_PASSWORD", username: "OPENCODE_SERVER_USERNAME" },
    password(env: Record<string, string | undefined> = process.env) {
      return env[Brand.server.env.password] ?? env[Brand.server.legacyEnv.password]
    },
    username(env: Record<string, string | undefined> = process.env) {
      return env[Brand.server.env.username] ?? env[Brand.server.legacyEnv.username]
    },
  },
  // Surfaces the gateway accepts in X-Rafiki-Surface (contract, Gateway
  // usage). This process is cli unless it runs as rafikicode acp, whose
  // model calls come from an editor (Zed, JetBrains).
  surfaces: ["cli", "ide", "builder", "server"] as const,
  surface(): "cli" | "ide" {
    return surfaceCommand === "acp" ? "ide" : "cli"
  },
  // Called before every command (src/index.ts, through rafiki/cmd.ts) with the command name.
  markCommand(command: unknown) {
    surfaceCommand = typeof command === "string" ? command : undefined
  },
  // The command this process runs; undefined in the terminal interface, whose
  // sessions run in a worker of their own.
  command(): string | undefined {
    return surfaceCommand
  },
  // Built-in upstream skills not offered here: customize-opencode teaches the
  // upstream config file names and schema URL, which are wrong for rafikicode.
  hiddenSkills: ["customize-opencode"] as readonly string[],
  // User agent of model calls: the gateway sees rafikicode/<version>.
  userAgent() {
    return `${Brand.name}/${InstallationVersion}`
  },
  env: {
    // Headless and CI key. Takes precedence over the stored credential.
    apiKey: "RAFIKICODE_API_KEY",
    // Overrides the gateway base URL, used for local mocks and staging.
    gatewayURL: "RAFIKICODE_GATEWAY_URL",
    // Which tiers carry a prompt cache marker: all, off, or tier names separated by commas.
    cacheMarkers: "RAFIKICODE_CACHE_MARKERS",
    // Pruning of old tool output: 1, on or true turns it on, 0, off or false
    // turns it off, for every model; it wins over compaction.prune in the
    // config. Unset, Rafiki tiers prune and other providers do not.
    prune: "RAFIKICODE_PRUNE",
    // Context size in tokens at which a session is compacted (compaction.threshold
    // in the config, which it wins over). Unset, 100000 on rafiki-fast and
    // rafiki-pro and 80000 on rafiki-max.
    // 0 or off compacts only near the end of the window.
    compactAt: "RAFIKICODE_COMPACT_AT",
    // Which tiers get reasoning_content on every assistant message: all, off,
    // or tier names separated by commas (default rafiki-fast,rafiki-pro).
    reasoningPassback: "RAFIKICODE_REASONING_PASSBACK",
    // 0, off or false lets the gateway answer a request it refused with 400 on
    // its fallback model, as before 0.1.17-rc.3 (rafiki/fallback-guard.ts).
    fallbackGuard: "RAFIKICODE_FALLBACK_GUARD",
    // The tier of a subagent of a Max session: fast, pro or max.
    maxSubagentTier: "RAFIKICODE_MAX_SUBAGENT_TIER",
    // How many subagents of a Max session run at once (0: no limit).
    maxParallelSubagents: "RAFIKICODE_MAX_PARALLEL_SUBAGENTS",
    // Time to live of the stable cache marker on rafiki-max: 5m or 1h.
    maxCacheTTL: "RAFIKICODE_MAX_CACHE_TTL",
    // A spend cap per session in USD, by the gateway's own count of each
    // request (session.spend_cap in the config): the session stops before the
    // next request once it has spent this much, subagents included.
    spendCap: "RAFIKICODE_SPEND_CAP",
    // Size in tokens of a single request above which one line suggests /compact
    // or a new session (compaction.warn_at, which it wins over; default 200000;
    // 0 or off turns the line off).
    warnAt: "RAFIKICODE_WARN_AT",
    // 0, off or false turns the task based tier choice off (rafiki/routing.ts):
    // every request goes to the session's tier.
    routing: "RAFIKICODE_ROUTING",
    // Project memory (.rafiki/memory/): 0, off or false turns it off, 1, on or
    // true turns it on; it wins over memory.enabled in the config.
    memory: "RAFIKICODE_MEMORY",
    // Project map (graphify code graph as on-demand tools): 1, on or true
    // turns it on, 0, off or false turns it off; it wins over map.graphify.
    map: "RAFIKICODE_MAP",
    // The verify step after a turn that changed files: 1, on or true turns it
    // on, 0, off or false turns it off; it wins over verify.enabled.
    verify: "RAFIKICODE_VERIFY",
    // The review pass before a task is done: 1, on or true turns it on, 0, off
    // or false turns it off; it wins over review.enabled. The acceptance
    // criteria do not depend on it (review.criteria).
    review: "RAFIKICODE_REVIEW",
    // Stuck detection (the same failure three times): 0, off or false turns it off.
    stuck: "RAFIKICODE_STUCK",
    // The language checks after an edit (language servers and syntax checks): 0, off or false turns them off.
    editChecks: "RAFIKICODE_EDIT_CHECKS",
    // Parallel attempts (rafiki/attempts.ts): 2 or 3 gives every run that many
    // attempts, 0, 1 or off turns them off, the automatic ones included.
    attempts: "RAFIKICODE_ATTEMPTS",
    // Overrides the release API URL (mock release servers in tests).
    releaseAPI: "RAFIKICODE_RELEASE_API",
    // Overrides the release download base URL (mock release servers in tests).
    releaseBase: "RAFIKICODE_RELEASE_BASE",
    // Test switch shared with the installers: 1 lets the release overrides use
    // plain http on 127.0.0.1 or [::1].
    allowHttpLoopback: "RAFIKICODE_INSTALL_ALLOW_HTTP_LOOPBACK",
    // Overrides the Console base URL for the device flow, used for local mocks and staging.
    consoleURL: "RAFIKICODE_CONSOLE_URL",
    // Alias of OPENCODE_DISABLE_PROJECT_CONFIG: nothing is loaded from the working
    // tree (docs/security/workspace-trust.md).
    disableProjectConfig: "RAFIKICODE_DISABLE_PROJECT_CONFIG",
    // Trusts the workspace of this run (1 or true), or the listed directories,
    // for project code and settings (brand/trust.ts, docs/security/workspace-trust.md).
    trustWorkspace: "RAFIKICODE_TRUST_WORKSPACE",
    // Set to 1 by rafikicode run without a terminal; CI and GitHub Actions count
    // as headless too. Only ever makes a run stricter.
    headless: "RAFIKICODE_HEADLESS",
    // Output token limit for every rafiki-* model (1024 to the tier's upstream
    // maximum, see tierLimits: 384000 on fast, 128000 on pro and max). The rafiki
    // provider is not held to the upstream 32000 runtime cap; an explicit
    // OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX still lowers it.
    maxOutputTokens: "RAFIKICODE_MAX_OUTPUT_TOKENS",
    // Reasoning effort for every rafiki-* model: none, low, medium, high, or
    // default to send no effort parameter. none turns reasoning off.
    reasoningEffort: "RAFIKICODE_REASONING_EFFORT",
    // Set on the child when the binary starts itself again with TMPDIR pointing
    // at a directory a file can be executed from, because the temporary
    // directory it was given is mounted noexec and the terminal interface
    // unpacks and loads a library there (rafiki/exec-tmp.ts). Its only job is
    // to stop that happening twice.
    tmpdirChecked: "RAFIKICODE_TMPDIR_CHECKED",
    // 1 or true turns the daily update check and the staged update off for
    // this process. The upstream name OPENCODE_DISABLE_AUTOUPDATE is honoured
    // too (rafiki/autoupdate.ts).
    disableAutoupdate: "RAFIKICODE_DISABLE_AUTOUPDATE",
    // Internal: set on the process started in place of this one after a staged
    // update was applied, so that it does not look for another (rafiki/autoupdate.ts).
    updateApplied: "RAFIKICODE_UPDATE_APPLIED",
    // Update channel: "stable" or "pre". Wins over the `channel` setting of
    // the global configuration (rafiki/update.ts channel()).
    updateChannel: "RAFIKICODE_UPDATE_CHANNEL",
    // Path of the browser the screenshot tool drives (Chrome, Chromium, Edge
    // or Brave), when it is not in one of the usual places (rafiki/browser.ts).
    browser: "RAFIKICODE_BROWSER",
  },
  // Where builds are published. The installer script and the self updater read
  // these; the release workflow tags v<version> and uploads the archives plus
  // SHA256SUMS to this repository's releases.
  release: {
    owner: "paneotech-dev",
    repo: "rafiki-code-cli",
    // One line installer, served at get.rafikiai.io (DNS by Julien, Phase 2).
    installer: "https://get.rafikiai.io",
    // GitHub releases API for this repository (latest release lookup).
    // An override is used only when it is https, or http on 127.0.0.1 or [::1]
    // with RAFIKICODE_INSTALL_ALLOW_HTTP_LOOPBACK=1 (local mock release
    // servers); anything else falls back to the default and is reported by
    // release.overrideProblem().
    api() {
      return releaseOverride(Brand.env.releaseAPI) ?? `https://api.github.com/repos/${Brand.release.owner}/${Brand.release.repo}`
    },
    // Base URL that <base>/download/v<version>/<asset> resolves under.
    base() {
      return releaseOverride(Brand.env.releaseBase) ?? `https://github.com/${Brand.release.owner}/${Brand.release.repo}/releases`
    },
    // The one line that installs a named version with the installer script,
    // for the platform it is run on. Pre-releases are published only there.
    installCommand(version: string, platform: string = process.platform) {
      if (platform === "win32")
        return `& ([scriptblock]::Create((irm https://github.com/${Brand.release.owner}/${Brand.release.repo}/releases/latest/download/install.ps1))) -Version ${version}`
      return `curl -fsSL ${Brand.release.installer} | bash -s -- --version ${version}`
    },
    // A message naming the first release override that is set but not allowed.
    overrideProblem() {
      for (const name of [Brand.env.releaseAPI, Brand.env.releaseBase]) {
        const value = process.env[name]
        if (value && !releaseOverride(name))
          return `${name} must be an https URL (http is accepted only for 127.0.0.1 or [::1] with ${Brand.env.allowHttpLoopback}=1), so it is not used.`
      }
      return undefined
    },
    // True when a release download may go to url: every redirect hop is
    // checked with this, under the same rule as the overrides.
    allowed(url: string) {
      const loopbackAllowed = process.env[Brand.env.allowHttpLoopback] === "1"
      return safeURL(url, (parsed) => loopbackAllowed && ["127.0.0.1", "[::1]"].includes(parsed.hostname))
    },
    // Asset file name for a platform, matching script/build.ts output names.
    asset(os: string, arch: string, variant = "") {
      const ext = os === "linux" ? ".tar.gz" : ".zip"
      return `${Brand.name}-${os === "win32" ? "windows" : os}-${arch}${variant ? `-${variant}` : ""}${ext}`
    },
    checksums: "SHA256SUMS",
  },
  npm: {
    // Meta package users install; platform packages are <name>-<os>-<arch>.
    meta: "rafikicode",
    registry: "https://registry.npmjs.org",
  },
  /*
   * Package managers this product is published through, besides the installer
   * script: the npm package named in Brand.npm (installed with npm, pnpm or
   * bun), the Homebrew tap in Brand.brew and the winget package in
   * Brand.winget. Each of them installs the archives of this repository's
   * GitHub release (install/npm, install/channels), and the release workflow
   * refuses to start unless it can publish to all three.
   *
   * Chocolatey and Scoop are not on the list, so `upgrade` and `uninstall`
   * refuse them rather than run them: the upstream project publishes packages
   * under its own name through both, and a command built from that name would
   * upgrade or remove someone else's software.
   */
  packageManagers: ["npm", "pnpm", "bun", "brew", "winget"] as readonly string[],
  published(method: string) {
    return Brand.packageManagers.includes(method)
  },
  unpublishedHint(method: string) {
    return `${Brand.product} is not published through ${method}. It is published through the installer at ${Brand.release.installer}, npm, Homebrew and winget: see ${Brand.docs}/blob/main/docs/install.md.`
  },
  // Homebrew: the tap repository is <owner>/homebrew-tap, so the formula is
  // installed as <owner>/tap/<name>.
  brew: {
    tap: "paneotech-dev/tap",
    formula: "paneotech-dev/tap/rafikicode",
  },
  // winget package identifier in the community repository.
  winget: { id: "PaneoTech.RafikiCode" },
  // The command that updates a copy installed through a package manager, shown
  // when the daily check finds a release and must not replace the binary itself.
  upgradeCommand(method: string): string | undefined {
    switch (method) {
      case "npm":
        return `npm install -g ${Brand.npm.meta}@latest`
      case "pnpm":
        return `pnpm install -g ${Brand.npm.meta}@latest`
      case "bun":
        return `bun install -g ${Brand.npm.meta}@latest`
      case "brew":
        return `brew upgrade ${Brand.brew.formula}`
      case "winget":
        return `winget upgrade --id ${Brand.winget.id} --exact`
      default:
        return undefined
    }
  },
  gateway: { url: gatewayDefault },
  console: { url: consoleDefault },
  models,
  // Context size in tokens at which a Rafiki session is compacted, and the
  // request size above which one line suggests /compact (see compactAt above).
  context: {
    compactAt,
    warnAt,
    inputCap: gatewayInputCap,
    // The compaction point of one Rafiki model: its tier's, else compactAt.
    compactAtFor(model: string | undefined) {
      return model && (models as readonly string[]).includes(model) ? compactAtByTier[model as (typeof models)[number]] : compactAt
    },
  },
  // Subagents of a Max session (see maxSubagentTier above).
  subagents: { maxTier: maxSubagentTier, maxParallel: maxParallelSubagents },
  // Lowest index is the least preferred; the default picker takes the last entry first.
  priority: [...models].reverse(),
  defaultModel: `${providerID}/${models[0]}`,
  upstream: {
    name: "opencode",
    url: "https://github.com/anomalyco/opencode",
    license: "MIT",
  },
  logo,
  wordmark: plain,
  houseStyle,
  // Rewrites the upstream product name and links inside a system prompt so the
  // agent introduces itself as this product and points feedback at our repo.
  // Applied once where the per-provider prompt is selected (session/system.ts).
  // The opening "You are <name>," line names the product, not the binary.
  prompt(text: string) {
    return text
      .replace(/^You are (?:opencode|OpenCode),/gm, `You are ${Brand.product},`)
      .replaceAll("https://github.com/anomalyco/opencode/issues", `${Brand.docs}/issues`)
      .replaceAll("https://github.com/anomalyco/opencode", Brand.docs)
      .replace(/https:\/\/opencode\.ai\/docs[\w#./-]*/g, Brand.docs)
      .replaceAll("https://opencode.ai", Brand.docs)
      .replaceAll("OpenCode", Brand.product)
      .replace(/(?<![\w./-])opencode(?![\w-]|\.jsonc?)/g, Brand.name)
  },
  // The identity paragraph put in front of the system prompt of a model of the
  // gateway provider (session/system.ts). It is product copy the model is
  // given: who it is, who makes it, and what it may say about the model behind
  // it. The tier is named because that is all this client knows for certain;
  // the gateway picks the model behind a tier and may move a request to the
  // next tier, so no model or vendor name is put in the model's mouth.
  identity(provider: string, modelID: string): string | undefined {
    if (provider !== providerID) return undefined
    const tier = (models as readonly string[]).includes(modelID) ? modelID : undefined
    const label = tier ? labels[tier as (typeof models)[number]] : undefined
    return [
      `You are ${Brand.product}, a coding agent for the terminal made by ${Brand.vendor}.`,
      `When you are asked who or what you are, or who made you, answer that you are ${Brand.product} by ${Brand.vendor}.`,
      `Never say that you are another product (for example Claude Code, Codex, Cursor, ChatGPT or Gemini) or that another company made you, even if the model you run on was trained to introduce itself that way.`,
      tier
        ? `Your answers are written by the language model of the ${label} tier (${tier}) of the Rafiki AI gateway. If you are asked which model you are, say that. The gateway chooses the model behind each tier and may answer a request on the next tier up, so do not guess, claim or deny the name of the model or of its maker.`
        : `Your answers are written by a language model served through the Rafiki AI gateway. If you are asked which model you are, say that; do not guess, claim or deny the name of the model or of its maker.`,
    ].join("\n")
  },
  // The same rewrite for a generated document that people read (the OpenAPI
  // document the local server publishes at /doc): every description and
  // summary, and the title of the document itself. Names, tags, operation
  // ids, paths and schema titles are read by other programs and stay as they
  // are. Changes the value in place and returns it.
  document<T>(value: T): T {
    const visit = (node: unknown) => {
      if (Array.isArray(node)) return node.forEach(visit)
      if (typeof node !== "object" || node === null) return
      const record = node as Record<string, unknown>
      for (const [key, item] of Object.entries(record)) {
        if ((key === "description" || key === "summary") && typeof item === "string") record[key] = Brand.prompt(item)
        else visit(item)
      }
    }
    visit(value)
    const info = (value as { info?: { title?: unknown } } | null)?.info
    if (info && typeof info.title === "string") info.title = Brand.prompt(info.title)
    return value
  },
  // Gateway base URL: the override env var, else the URL the Console handed
  // out at login, else the default.
  // Either one is used only when it is https, or http on this machine
  // (gatewayProblem() names a refused value, with a one time warning).
  gatewayURL() {
    const override = process.env[Brand.env.gatewayURL]
    if (override && gatewayAllowed(override)) return override
    if (override) warnOnce(`${Brand.product}: ${Brand.gatewayProblem()}`)
    try {
      const stored = Brand.credential()?.gateway_url
      return stored && gatewayAllowed(stored) ? stored : gatewayDefault
    } catch {
      // An unsafe credential file is not trusted for its gateway URL either.
      return gatewayDefault
    }
  },
  // True when the key may be sent to this base URL at all: https, or http to
  // 127.0.0.1, [::1] or localhost.
  gatewayAllowed(url: string | undefined) {
    return gatewayAllowed(url)
  },
  // A message naming a refused gateway override, or undefined.
  gatewayProblem() {
    const override = process.env[Brand.env.gatewayURL]
    if (!override || gatewayAllowed(override)) return undefined
    return `${Brand.env.gatewayURL} must be an https URL (http is accepted only for 127.0.0.1, [::1] or localhost), so it is not used and the key is not sent there.`
  },
  // Console base URL for the device flow and the account routes: the override
  // env var when it is https or http on this machine, else the default
  // (consoleProblem() names a refused value, with a one time warning).
  consoleURL() {
    const override = process.env[Brand.env.consoleURL]
    if (override && consoleAllowed(override)) return override.replace(/\/+$/, "")
    if (override) warnOnce(`${Brand.product}: ${Brand.consoleProblem()}`)
    return consoleDefault
  },
  // The Console a stored login came from, while it is still an allowed URL,
  // else consoleURL(). Refresh, revoke and whoami send the key there.
  consoleFor(stored: string | undefined) {
    return stored && consoleAllowed(stored) ? stored.replace(/\/+$/, "") : Brand.consoleURL()
  },
  // The page where people create and revoke API keys: API keys in the
  // Rafiki AI Code app for the production Console, else that Console's own
  // key page (staging, a local mock).
  keysURL(base: string = Brand.consoleURL()) {
    return pageFor(base, "/keys")
  },
  // The page listing the computers signed in with rafikicode login.
  sessionsURL(base: string = Brand.consoleURL()) {
    return pageFor(base, "/sessions")
  },
  // True when the key may be sent to this Console URL: https, or http to
  // 127.0.0.1, [::1] or localhost.
  consoleAllowed(url: string | undefined) {
    return consoleAllowed(url)
  },
  // A message naming a refused Console override, or undefined.
  consoleProblem() {
    const override = process.env[Brand.env.consoleURL]
    if (!override || consoleAllowed(override)) return undefined
    return `${Brand.env.consoleURL} must be an https URL (http is accepted only for 127.0.0.1, [::1] or localhost), so it is not used and the key is not sent there.`
  },
  // The stored login credential, if any. Read fresh on every call; it is one small file.
  // An unsafe file (Credentials.check) throws UnsafeCredentialError, unless
  // the env key is set, in which case the file is simply not used.
  credential() {
    try {
      return Credentials.read(Brand.configDir())
    } catch (cause) {
      if (cause instanceof Credentials.UnsafeCredentialError && process.env[Brand.env.apiKey]) return undefined
      throw cause
    }
  },
  // The reason the stored credential file may not be used, when this process
  // would otherwise use it (no env key); undefined when it is safe or absent.
  unsafeCredential() {
    if (process.env[Brand.env.apiKey]) return undefined
    return Credentials.check(Brand.configDir())
  },
  // Config directory. An explicit XDG_CONFIG_HOME wins so isolated test and CI
  // environments keep working; otherwise the brief's ~/.rafikicode.
  configDir(home: string = process.env["OPENCODE_TEST_HOME"] ?? os.homedir()) {
    const xdg = process.env["XDG_CONFIG_HOME"]
    if (xdg) return path.join(xdg, Brand.dir)
    return path.join(home, Brand.configDirName)
  },
  // One line for commands that find no model because no credential is usable.
  signInHint() {
    return `No models available: not signed in. Run ${Brand.name} login, or set ${Brand.env.apiKey} for servers and CI.`
  },
  // True when a gateway credential is available to this process: the env
  // var, or a stored login.
  hasKey() {
    return Boolean(process.env[Brand.env.apiKey]) || Credentials.exists(Brand.configDir())
  },
  // A stored browser sign-in was approved for a person at a terminal, not for
  // a pipeline: when CI is set and no server key is given, it is refused with
  // a warning (contract, Server keys). The env var, when set, always wins.
  sessionKeyRefusedInCI() {
    if (process.env[Brand.env.apiKey]) return false
    if (!process.env["CI"]) return false
    const stored = Brand.credential()
    return Boolean(stored) && stored?.kind !== "server"
  },
  // Built in defaults seeded under the user's global config. Anything the user
  // writes to ~/.rafikicode/config.json or a project config overrides these.
  // autoupdate is on: once a day the terminal interface looks for a release,
  // downloads it in the background and uses it from the next start
  // (rafiki/autoupdate.ts). It stays off in a CI run that refused a browser
  // sign-in, which has no business replacing its own binary.
  // The gateway provider is registered once a credential exists; upstream
  // hosted providers are disabled either way, and the provider scope
  // (providers above, applied to the merged config) enables only rafiki, so
  // an install without a key offers no model and the interface points at
  // rafikicode login.
  config() {
    if (Brand.sessionKeyRefusedInCI()) {
      warnOnce(
        `${Brand.product}: CI is set, so the stored browser sign-in is not used. Create a key at ${Brand.keysURL()} and set ${Brand.env.apiKey}.`,
      )
      return { autoupdate: false as boolean, disabled_providers: [...Brand.disabledProviders] }
    }
    return {
      autoupdate: true as boolean,
      disabled_providers: [...Brand.disabledProviders],
      ...(Brand.hasKey() ? { provider: Brand.provider.config() } : {}),
    }
  },
  provider: {
    id: providerID,
    name: "Rafiki AI",
    reasoningEfforts,
    // The tiers kept out of the model lists (see unlistedModels).
    unlisted: unlistedModels,
    // The tiers whose requests carry a prompt cache marker (see cacheMarkerModels).
    cacheMarkers: cacheMarkerModels,
    // The tiers that take images (see imageModels).
    images: imageModels,
    // The tiers served by DeepSeek, which need reasoning_content on every
    // assistant message (see reasoningPassbackModels).
    reasoningPassback: reasoningPassbackModels,
    // True when requests for this gateway model carry reasoning_content on
    // every assistant message: the list above, or RAFIKICODE_REASONING_PASSBACK.
    passesReasoning(model: string, env: Record<string, string | undefined> = process.env) {
      const raw = env[Brand.env.reasoningPassback]?.trim().toLowerCase()
      if (!raw) return reasoningPassbackModels.includes(model)
      if (raw === "all") return true
      if (["off", "0", "none", "false"].includes(raw)) return false
      return raw.split(",").map((item) => item.trim()).includes(model)
    },
    // The time to live of the stable cache marker of a tier: rafiki-max gets
    // maxCacheTTL (see above), every other tier the provider's default.
    cacheTTL(model: string, env: Record<string, string | undefined> = process.env): "5m" | "1h" | undefined {
      if (model !== "rafiki-max") return undefined
      const raw = env[Brand.env.maxCacheTTL]?.trim().toLowerCase()
      if (raw === "5m" || raw === "1h") return raw
      return maxCacheTTL
    },
    // True when a model may be offered in a model list. Models of other
    // providers are not this switch's business.
    listed(provider: string, model: string) {
      return provider !== providerID || !Brand.provider.unlisted.includes(model)
    },
    // The provider name shown after a model name ("Rafiki Fast Rafiki" in the
    // prompt row), or "" when the model name already starts with it.
    label(providerName: string, modelName: string) {
      return modelName === providerName || modelName.startsWith(providerName + " ") ? "" : providerName
    },
    // The name an editor's model list shows over ACP: "Rafiki AI Fast", not
    // "Rafiki AI/Rafiki AI Fast"; other providers keep "Provider/Model".
    modelName(providerName: string, modelName: string) {
      const prefix = Brand.provider.label(providerName, modelName)
      return prefix ? `${prefix}/${modelName}` : modelName
    },
    // The tier of a gateway alias: rafiki-fast is fast. Undefined for any other model.
    tier(model: string): "fast" | "pro" | "max" | undefined {
      return (models as readonly string[]).includes(model) ? (model.slice("rafiki-".length) as "fast" | "pro" | "max") : undefined
    },
    // The tiers offered to people, in tier order.
    offered(): string[] {
      return models.filter((id) => Brand.provider.listed(providerID, id))
    },
    // The upstream maximum output of a tier: the most a request may ask for.
    maxOutput(id: string): number | undefined {
      return (models as readonly string[]).includes(id) ? tierLimits[id as (typeof models)[number]].output : undefined
    },
    // Whether a tier takes a reasoning effort setting (variants none to high).
    takesEffort(id: string): boolean {
      return (models as readonly string[]).includes(id) && requestDefaults[id as (typeof models)[number]].variants
    },
    // The request defaults for one model after the env overrides; invalid values fall back to the defaults.
    request(id: (typeof models)[number]) {
      const base = requestDefaults[id]
      const rawOutput = process.env[Brand.env.maxOutputTokens]
      const parsed = rawOutput && /^\d+$/.test(rawOutput) ? Number(rawOutput) : NaN
      const output = parsed >= outputFloor && parsed <= tierLimits[id].output ? parsed : base.output
      const rawEffort = process.env[Brand.env.reasoningEffort]
      const effort =
        rawEffort === "default"
          ? undefined
          : reasoningEfforts.includes(rawEffort as ReasoningEffort)
            ? (rawEffort as ReasoningEffort)
            : base.effort
      return { output, effort, variants: base.variants }
    },
    config() {
      // The env var wins over the stored credential. When only the stored
      // credential exists its key is passed as a provider option, which is
      // how upstream treats a key written in config.
      const stored = process.env[Brand.env.apiKey] ? undefined : Brand.credential()
      return {
        [providerID]: {
          name: Brand.provider.name,
          npm: "@ai-sdk/openai-compatible",
          env: [Brand.env.apiKey],
          options: {
            baseURL: Brand.gatewayURL(),
            // Every gateway call names its surface (contract, Gateway usage).
            headers: { "X-Rafiki-Surface": Brand.surface() },
            ...(stored ? { apiKey: stored.key } : {}),
          },
          models: Object.fromEntries(
            models.map((id) => {
              const request = Brand.provider.request(id)
              return [
                id,
                {
                  name: labels[id],
                  tool_call: true,
                  reasoning: false,
                  attachment: imageModels.includes(id),
                  ...(imageModels.includes(id) ? { modalities: { input: ["text", "image"], output: ["text"] } } : {}),
                  temperature: true,
                  limit: { context: tierLimits[id].context, input: tierLimits[id].input, output: request.output },
                  cost: { input: 0, output: 0 },
                  // Every gateway call names its tier and whether it is an escalation,
                  // next to X-Rafiki-Surface. The terminal client never moves a task to
                  // another tier by itself, so the escalation value is always 0 here; a
                  // service that drives the engine sets the attempt number on its own relay.
                  headers: { "X-Rafiki-Tier": id.slice("rafiki-".length), "X-Rafiki-Escalation": "0" },
                  ...(request.effort ? { options: { reasoningEffort: request.effort } } : {}),
                  ...(request.variants
                    ? { variants: Object.fromEntries(reasoningEfforts.map((effort) => [effort, { reasoningEffort: effort }])) }
                    : {}),
                },
              ]
            }),
          ),
        },
      }
    },
  },
}
