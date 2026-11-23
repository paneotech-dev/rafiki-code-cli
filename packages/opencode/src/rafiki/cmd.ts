// rafikicode login, logout, whoami and doctor: the Rafiki Console device flow from
// the terminal. Registered in src/index.ts; everything else lives here.
import type { Argv } from "yargs"
import { Effect } from "effect"
import { Brand } from "@opencode-ai/core/brand/brand"
import * as Credentials from "@opencode-ai/core/brand/credentials"
import * as Trust from "@opencode-ai/core/brand/trust"
import * as Account from "@opencode-ai/core/brand/account"
import * as Meter from "@opencode-ai/core/brand/meter"
import * as Tier from "@opencode-ai/core/brand/tier"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { effectCmd, fail } from "@/cli/effect-cmd"
import { cmd } from "@/cli/cmd/cmd"
import { ProvidersCommand as UpstreamProvidersCommand } from "@/cli/cmd/providers"
import { UI } from "@/cli/ui"
import * as Contract from "./contract"
import * as DeviceFlow from "./device-flow"
import * as Doctor from "./doctor"
import * as MissingKey from "./missing-key"

// rafikicode usage lives in its own file; registered with the others in src/index.ts.
export { UsageCommand } from "./usage"

function tryFlow<A>(what: Promise<A>) {
  return Effect.tryPromise({
    try: () => what,
    catch: (cause) => cause,
  }).pipe(
    Effect.catch((cause) => {
      if (cause instanceof DeviceFlow.DeviceFlowError) {
        const message = cause.ref ? `${cause.message}\n(ref ${cause.ref})` : cause.message
        return fail(message, cause.exitCode)
      }
      return fail(cause instanceof Error ? cause.message : String(cause), Contract.EXIT.internal)
    }),
  )
}

// Commands that still run with an unsafe credential file: they report it,
// replace it, or remove it.
const unsafeAllowed = new Set(["login", "logout", "doctor"])

// Runs before every command (src/index.ts). A credential file that is a link,
// belongs to someone else, or is readable by others is refused: print the fix
// and exit, unless RAFIKICODE_API_KEY is set.
export function refuseUnsafeCredential(command: unknown) {
  if (typeof command === "string" && unsafeAllowed.has(command)) return
  const problem = Brand.unsafeCredential()
  if (!problem) return
  UI.error(`${problem.message}\nOr set ${Brand.env.apiKey} to use a server key instead.`)
  process.exit(problem.exitCode)
}

// Runs before every command (src/index.ts), after the credential check: the
// terminal interface and a local run need a Rafiki key and a Rafiki model, so
// without a key, or with --model naming another provider, they stop here with
// one message instead of opening a session that cannot answer. At a terminal,
// a missing key starts the browser sign-in instead (autoSignIn), and the
// command carries on once it is approved.
export async function refuseMissingKey(
  opts: { _: (string | number)[]; attach?: unknown; model?: unknown; help?: unknown; version?: unknown; format?: unknown },
  env: DeviceFlow.Env = process.env,
  tty: Terminal = terminal(),
) {
  if (opts.help || opts.version) return
  if (!MissingKey.needed(opts._[0], opts.attach)) return
  const message = MissingKey.message(typeof opts.model === "string" ? opts.model : undefined)
  if (!message) return
  if (MissingKey.missing() && autoSignIn(opts, env, tty)) {
    const result = await signInHere()
    if (result.ok) return
    UI.error(`${result.message}\n${message}`)
    process.exit(result.exitCode)
  }
  UI.error(message)
  process.exit(MissingKey.exitCode)
}

export interface Terminal {
  stdin: boolean
  stdout: boolean
}

function terminal(): Terminal {
  return { stdin: Boolean(process.stdin.isTTY), stdout: Boolean(process.stdout.isTTY) }
}

// Turns off the sign-in that starts on its own; the command then stops with
// the message, as it does without a terminal.
export const NO_AUTO_LOGIN = "RAFIKICODE_NO_AUTO_LOGIN"
// Test hook: subprocess tests have no terminal, so this stands in for one
// here only (RAFIKICODE_TEST_TTY is set by most CLI tests and must not start
// a sign-in).
const TEST_AUTO_LOGIN = "RAFIKICODE_TEST_AUTO_LOGIN"

// True when a command that needs a key may start the browser sign-in itself:
// a person at a terminal (stdin and stdout), not CI, not --format json, and
// not turned off with RAFIKICODE_NO_AUTO_LOGIN.
export function autoSignIn(opts: { format?: unknown }, env: DeviceFlow.Env = process.env, tty: Terminal = terminal()) {
  const off = env[NO_AUTO_LOGIN]
  if (off && off !== "0" && off.toLowerCase() !== "false") return false
  if (opts.format === "json") return false
  if (env[Brand.env.apiKey] || env["CI"]) return false
  return (tty.stdin && tty.stdout) || env[TEST_AUTO_LOGIN] === "1"
}

// The browser sign-in of rafikicode login, run in place for a command that
// found no key. Ctrl+C stops it like any other command.
export async function signInHere(client?: DeviceFlow.Client): Promise<{ ok: true } | { ok: false; message: string; exitCode: number }> {
  UI.println("Not signed in. Starting sign-in.")
  const label = DeviceFlow.deviceLabel(InstallationVersion)
  try {
    const { credential } = await DeviceFlow.signIn({
      client,
      label,
      surface: Contract.SURFACE,
      events: { onCode: (code) => showCode(code, label), ...pollEvents },
    })
    signedIn(credential)
    UI.empty()
    return { ok: true }
  } catch (cause) {
    if (cause instanceof DeviceFlow.DeviceFlowError) {
      return { ok: false, message: cause.ref ? `${cause.message}\n(ref ${cause.ref})` : cause.message, exitCode: cause.exitCode }
    }
    return { ok: false, message: cause instanceof Error ? cause.message : String(cause), exitCode: Contract.EXIT.internal }
  }
}

// What rafikicode login and the sign-in in place show while waiting.
// The Console's notice that this release is older than the platform's minimum (Contract.ClientUpdate).
function updateLine(value: unknown) {
  const notice = Contract.updateNotice(value)
  if (notice) UI.println(`${UI.Style.TEXT_WARNING}${notice}${UI.Style.TEXT_NORMAL}`)
}

function showCode(
  code: {
    user_code: string
    verification_uri: string
    verification_uri_complete?: string
    expires_in: number
    client_update?: unknown
  },
  label: string,
) {
  updateLine(code.client_update)
  UI.empty()
  UI.println(`Open ${UI.Style.TEXT_HIGHLIGHT_BOLD}${code.verification_uri}${UI.Style.TEXT_NORMAL} in a browser and enter this code:`)
  UI.empty()
  UI.println(`    ${UI.Style.TEXT_NORMAL_BOLD}${code.user_code}${UI.Style.TEXT_NORMAL}`)
  UI.empty()
  if (code.verification_uri_complete) {
    UI.println(`${UI.Style.TEXT_DIM}Or open ${code.verification_uri_complete}${UI.Style.TEXT_NORMAL}`)
  }
  UI.println(
    `${UI.Style.TEXT_DIM}Approving as: ${label}. The code expires in ${Math.round(code.expires_in / 60)} minutes.${UI.Style.TEXT_NORMAL}`,
  )
  UI.println(`${UI.Style.TEXT_DIM}Waiting for approval...${UI.Style.TEXT_NORMAL}`)
}

const pollEvents: DeviceFlow.PollEvents = {
  onSlowDown: ({ interval }) => UI.println(`${UI.Style.TEXT_DIM}The Rafiki AI Console asked to slow down; polling every ${interval} s.${UI.Style.TEXT_NORMAL}`),
  onRateLimited: ({ retryAfter }) => UI.println(`${UI.Style.TEXT_DIM}Rate limited; retrying in ${retryAfter} s.${UI.Style.TEXT_NORMAL}`),
  onLongWait: () =>
    UI.println(
      `${UI.Style.TEXT_WARNING}Still waiting. If your Rafiki AI account is new and the browser shows a page about approval, your account is still waiting for email verification or approval, and this sign-in cannot finish until it is. Press Ctrl+C, check your email, and run ${Brand.name} login again once it is approved.${UI.Style.TEXT_NORMAL}`,
    ),
}

function signedIn(credential: Credentials.StoredCredential) {
  UI.empty()
  UI.println(`${UI.Style.TEXT_SUCCESS_BOLD}Signed in${UI.Style.TEXT_NORMAL} as ${describeOwner(credential.owner)}.`)
}

// The stored credential, or undefined when the file is unsafe and the
// caller is about to replace or remove it anyway.
function storedOrUnsafe(): { stored?: Credentials.StoredCredential; unsafe?: Credentials.UnsafeCredentialError } {
  try {
    return { stored: Brand.credential() }
  } catch (cause) {
    if (cause instanceof Credentials.UnsafeCredentialError) return { unsafe: cause }
    throw cause
  }
}

function describeOwner(owner?: Contract.Owner) {
  if (!owner) return "unknown account"
  return [owner.name, owner.email].filter(Boolean).join(" ") || owner.id
}

function expiry(credential: Credentials.StoredCredential) {
  if (!credential.expires_at) return "no expiry recorded"
  const ms = Date.parse(credential.expires_at) - Date.now()
  if (Number.isNaN(ms)) return credential.expires_at
  if (ms <= 0) return `expired ${credential.expires_at}`
  const days = Math.floor(ms / 86_400_000)
  return days >= 1 ? `expires in ${days} day${days === 1 ? "" : "s"}` : "expires today"
}

function store(token: Contract.TokenResponse, previous?: Credentials.StoredCredential) {
  const credential = DeviceFlow.toCredential(token)
  if (previous) credential.refreshed_at = credential.created_at
  Credentials.write(Brand.configDir(), credential)
  return credential
}

export const LoginCommand = effectCmd({
  command: "login",
  describe: `sign in to ${Brand.product} from this terminal`,
  instance: false,
  builder: (yargs: Argv) =>
    yargs
      .option("label", {
        type: "string",
        describe: "name shown on the approval page and in your list of signed-in computers",
      })
      .option("refresh", {
        type: "boolean",
        default: false,
        describe: "rotate the stored key instead of starting a new sign-in",
      })
      .option("surface", {
        type: "string",
        default: Contract.SURFACE,
        describe: "where the key is used: cli for a terminal, ide for an editor",
      }),
  handler: Effect.fn("Cli.rafiki.login")(function* (args) {
    // Checked here rather than with yargs choices, so the person sees which
    // value was wrong (exit 2, the contract's usage code).
    const surface = args.surface
    if (!Contract.isSurface(surface)) return yield* fail(DeviceFlow.surfaceMessage(surface), Contract.EXIT.usage)
    const dir = Brand.configDir()
    const { stored: existing, unsafe } = storedOrUnsafe()

    if (args.refresh) {
      if (unsafe) return yield* fail(unsafe.message, unsafe.exitCode)
      if (!existing) return yield* fail(Contract.MESSAGE[Contract.ERROR.unauthenticated], Contract.EXIT.usage)
      if (!DeviceFlow.shouldRefresh(existing, Date.now(), true)) {
        UI.println("The key was rotated less than an hour ago. Nothing to do.")
        return
      }
      const c = DeviceFlow.client({ consoleURL: Brand.consoleFor(existing.console_url) })
      const token = yield* tryFlow(DeviceFlow.refresh(c, existing.key))
      const credential = store(token, existing)
      UI.println(`Rotated the key for ${describeOwner(credential.owner)} (${expiry(credential)}).`)
      return
    }

    const reason = DeviceFlow.headless()
    if (reason) return yield* fail(DeviceFlow.headlessMessage(reason), Contract.EXIT.usage)

    // Rotating keeps the key's tiers, so a key approved without Max is not
    // rotated but replaced by a new sign-in: `login` is the one command the
    // messages about a missing tier name (core/brand/tier.ts).
    const lacksTier =
      existing && DeviceFlow.shouldRefresh(existing)
        ? yield* Effect.promise(() => Account.keyInfo({ timeoutMs: 4_000 })).pipe(
            Effect.map((result) => result.ok && Tier.allows(result.info.models, Tier.CONFIRM) === false),
          )
        : false
    if (existing && !lacksTier && DeviceFlow.shouldRefresh(existing)) {
      const c = DeviceFlow.client({ consoleURL: Brand.consoleFor(existing.console_url) })
      const rotated = yield* Effect.tryPromise(() => DeviceFlow.refresh(c, existing.key)).pipe(
        Effect.map((token) => store(token, existing)),
        Effect.catch(() => Effect.succeed(undefined)),
      )
      if (rotated) {
        UI.println(`Already signed in as ${describeOwner(rotated.owner)}; rotated the key (${expiry(rotated)}).`)
        return
      }
    }

    const c = DeviceFlow.client()
    const label = DeviceFlow.deviceLabel(InstallationVersion, args.label, surface)
    const code = yield* tryFlow(DeviceFlow.requestCode(c, { label, surface }))

    showCode(code, label)
    const token = yield* tryFlow(DeviceFlow.pollToken(c, code, pollEvents))
    const credential = store(token)
    signedIn(credential)
    // The previous sign-in's key would otherwise stay live at the gateway
    // until it expires. Best effort: a failure here never undoes the login.
    if (existing?.key_id && existing.key !== token.access_token) {
      const previous = DeviceFlow.client({ consoleURL: Brand.consoleFor(existing.console_url) })
      const revoked = yield* Effect.tryPromise(() => DeviceFlow.revoke(previous, existing.key, existing.key_id!)).pipe(
        Effect.map(() => true),
        Effect.catch(() => Effect.succeed(false)),
      )
      if (revoked) UI.println(`${UI.Style.TEXT_DIM}Revoked the previous key ${existing.key_alias ?? existing.key_id}.${UI.Style.TEXT_NORMAL}`)
      else
        UI.println(
          `${UI.Style.TEXT_WARNING}Could not revoke the previous key ${existing.key_alias ?? existing.key_id}. Revoke it at ${Brand.sessionsURL(Brand.consoleFor(existing.console_url))}.${UI.Style.TEXT_NORMAL}`,
        )
    }
    UI.println(`Key ${credential.key_alias ?? "(no alias)"} stored at ${Credentials.file(dir)} (${expiry(credential)}).`)
    if (token.limits?.max_budget_usd != null) {
      UI.println(`${UI.Style.TEXT_DIM}Budget reserved for this key: ${token.limits.max_budget_usd} USD.${UI.Style.TEXT_NORMAL}`)
    }
  }),
})

// The last line of rafikicode logout.
export function signInAgain() {
  return `To sign in again, run ${Brand.name} login, or start ${Brand.name} in a terminal.`
}

export const LogoutCommand = effectCmd({
  command: "logout",
  describe: `sign out of ${Brand.product} and revoke this terminal's key`,
  instance: false,
  handler: Effect.fn("Cli.rafiki.logout")(function* () {
    const dir = Brand.configDir()
    const { stored: existing, unsafe } = storedOrUnsafe()
    if (unsafe) {
      // Its key is not trusted enough to send anywhere, so it is not revoked.
      Credentials.remove(dir)
      UI.println(`Removed ${Credentials.file(dir)} without revoking its key, because the file ${unsafe.reason}.`)
      UI.println(`If that key was yours, sign it out at ${Brand.sessionsURL()}.`)
      UI.println(signInAgain())
      return
    }
    if (!existing) {
      if (process.env[Brand.env.apiKey]) {
        UI.println(`No stored login. ${Brand.env.apiKey} is set in the environment; unset it to stop using that key.`)
        return
      }
      UI.println("Not signed in.")
      UI.println(signInAgain())
      return
    }
    if (existing.key_id) {
      const c = DeviceFlow.client({ consoleURL: Brand.consoleFor(existing.console_url) })
      const revoked = yield* Effect.tryPromise(() => DeviceFlow.revoke(c, existing.key, existing.key_id!)).pipe(
        Effect.map(() => true),
        Effect.catch((cause) => {
          const message = cause instanceof Error ? cause.message : String(cause)
          UI.println(
            `${UI.Style.TEXT_WARNING}Could not revoke the key (${message}). Sign it out at ${Brand.sessionsURL(Brand.consoleFor(existing.console_url))}.${UI.Style.TEXT_NORMAL}`,
          )
          return Effect.succeed(false)
        }),
      )
      if (revoked) UI.println(`Revoked key ${existing.key_alias ?? existing.key_id}.`)
    }
    Credentials.remove(dir)
    UI.println(`Removed ${Credentials.file(dir)}. Signed out.`)
    UI.println(signInAgain())
  }),
})

export const WhoamiCommand = effectCmd({
  command: "whoami",
  describe: `show the ${Brand.product} account this terminal uses`,
  instance: false,
  builder: (yargs: Argv) =>
    yargs.option("offline", {
      type: "boolean",
      default: false,
      describe: "print the stored credential without asking the Rafiki AI Console",
    }),
  handler: Effect.fn("Cli.rafiki.whoami")(function* (args) {
    const envKey = process.env[Brand.env.apiKey]
    const stored = Brand.credential()
    if (envKey && stored) {
      UI.println(`${UI.Style.TEXT_DIM}${Brand.env.apiKey} is set and takes precedence over the stored login.${UI.Style.TEXT_NORMAL}`)
    }
    const key = envKey || stored?.key
    if (!key) return yield* fail(Contract.MESSAGE[Contract.ERROR.unauthenticated], Contract.EXIT.usage)

    const consoleURL = Brand.consoleFor(envKey ? undefined : stored?.console_url)
    UI.println(`Console: ${consoleURL}`)
    UI.println(`Gateway: ${Brand.gatewayURL()}`)
    UI.println(`Credential: ${envKey ? `${Brand.env.apiKey} (environment)` : Credentials.file(Brand.configDir())}`)

    if (!args.offline) {
      const remote = yield* Effect.tryPromise({
        try: () => DeviceFlow.me(DeviceFlow.client({ consoleURL }), key),
        catch: (cause) => cause,
      }).pipe(
        Effect.catch((cause) => {
          // A revoked or unknown key is an answer, not an outage: say so and
          // exit 2, the way every other command does once the key is dead.
          if (cause instanceof DeviceFlow.DeviceFlowError && cause.exitCode === Contract.EXIT.usage) {
            if (cause.code !== Contract.ERROR.keyRevoked) return fail(cause.message, cause.exitCode)
            // A key the gateway still accepts was minted outside the Console, not revoked.
            const root = Doctor.gatewayRoot(Brand.gatewayURL())
            return Effect.promise(() =>
              Doctor.checkKey(root, key, consoleURL, fetch, 10_000, Date.now())
                .then((result) => Doctor.gatewayAccepts(result, Date.now()))
                .catch(() => false),
            ).pipe(
              Effect.flatMap((accepted) =>
                fail(
                  accepted ? `${Doctor.notRegistered(consoleURL)}\n${Doctor.notRegisteredMeaning(consoleURL)}` : cause.message,
                  cause.exitCode,
                ),
              ),
            )
          }
          const message = cause instanceof Error ? cause.message : String(cause)
          UI.println(`${UI.Style.TEXT_DIM}Could not load the account from the Rafiki AI Console (${message}).${UI.Style.TEXT_NORMAL}`)
          return Effect.succeed(undefined)
        }),
      )
      if (remote) {
        updateLine(remote.client_update)
        UI.println(`Account: ${describeOwner(remote.owner)}`)
        if (remote.key) {
          UI.println(
            `Key: ${remote.key.alias ?? "(no alias)"}${remote.key.name ? ` "${remote.key.name}"` : ""}${remote.key.kind ? ` (${remote.key.kind})` : ""}${remote.key.expires_at ? `, expires ${remote.key.expires_at}` : ""}`,
          )
        }
        if (remote.wallet?.billing_enforced === false) UI.println(`Credits: ${Meter.NOT_ENFORCED}`)
        else if (remote.wallet?.balance_usd != null) UI.println(`Credits: ${remote.wallet.balance_usd} USD available`)
        if (remote.limits?.max_budget_usd != null) {
          UI.println(`Key budget: ${remote.limits.spend_usd ?? 0} of ${remote.limits.max_budget_usd} USD used`)
        }
        if (remote.tiers?.length) UI.println(`Tiers: ${remote.tiers.join(", ")}`)
        return
      }
    }
    if (envKey) {
      UI.println(`Account: a server key from the environment (see ${Brand.keysURL()}).`)
      return
    }
    UI.println(`Account: ${describeOwner(stored!.owner)}`)
    UI.println(`Key: ${stored!.key_alias ?? "(no alias)"} (${expiry(stored!)})`)
  }),
})

// Runs before every command (src/index.ts): marks a headless run and records
// the command, so rafikicode acp labels its model calls with surface ide.
export function markHeadless(command: unknown) {
  Trust.markHeadless(command)
  Brand.markCommand(command)
}

// rafikicode trust: the workspace trust store (docs/security/workspace-trust.md).
export const TrustCommand = effectCmd({
  command: "trust [dir]",
  describe: "trust a workspace so its project plugins, tools and settings load",
  instance: false,
  builder: (yargs: Argv) =>
    yargs
      .positional("dir", {
        type: "string",
        describe: "workspace directory (default: the git root of the current directory, else the current directory)",
      })
      .option("list", { type: "boolean", default: false, describe: "list the trusted workspaces" })
      .option("remove", { type: "boolean", default: false, describe: "stop trusting the workspace" }),
  handler: Effect.fn("Cli.rafiki.trust")(function* (args) {
    if (args.list) {
      const list = Trust.stored()
      if (!list.length) UI.println(`No trusted workspaces in ${Trust.storeFile()}.`)
      for (const dir of list) UI.println(dir)
      if (process.env[Brand.env.trustWorkspace]) UI.println(`${Brand.env.trustWorkspace} is set: ${process.env[Brand.env.trustWorkspace]}`)
      return
    }
    const cwd = process.cwd()
    const dir = args.dir ? String(args.dir) : (Trust.gitRoot(cwd) ?? cwd)
    try {
      if (args.remove) {
        const removed = Trust.remove(dir)
        UI.println(removed ? `No longer trusted: ${Trust.real(dir)}` : `${Trust.real(dir)} was not trusted.`)
        return
      }
      const stored = Trust.add(dir)
      UI.println(`Trusted: ${stored}`)
      UI.println(`Project plugins, custom tools, provider packages and settings from this directory and below now load. Stored in ${Trust.storeFile()}.`)
    } catch (cause) {
      if (cause instanceof Trust.TrustError) return yield* fail(cause.message, Contract.EXIT.usage)
      throw cause
    }
  }),
})

// rafikicode providers (alias auth) stores keys for other providers, which the
// provider scope does not offer (Brand.providers). The command stays out of
// help and answers every form with where the Rafiki key comes from; the
// upstream command comes back only with the escape hatch.
export function providersMessage() {
  return [
    `${Brand.name} providers is not available: ${Brand.name} runs on ${Brand.provider.name} models only.`,
    `Sign in with ${Brand.name} login, or on a server or in CI set ${Brand.env.apiKey} (create a key at ${Brand.keysURL()}).`,
  ].join("\n")
}

const ProvidersNotice = cmd({
  command: "providers [args..]",
  aliases: ["auth"],
  describe: false,
  builder: (yargs: Argv) => yargs.strict(false).help(false),
  handler() {
    UI.error(providersMessage())
    process.exitCode = Contract.EXIT.usage
  },
})

export const ProvidersCommand = Brand.providers.open() ? UpstreamProvidersCommand : ProvidersNotice

// One line per check, ok, a warning, or a plain fix hint; exit 0 unless a line failed.
export const DoctorCommand = effectCmd({
  command: "doctor",
  describe: `check this terminal's ${Brand.product} setup: config, project config, workspace trust, key, gateway, tiers, Rafiki AI Console, PATH, version`,
  instance: false,
  builder: (yargs: Argv) =>
    yargs
      .option("timeout", {
        type: "number",
        default: Doctor.DEFAULT_TIMEOUT_MS / 1000,
        describe: "seconds to wait for each network check",
      })
      .option("folders", {
        type: "boolean",
        describe: "check only the folders (home, temporary, config, data, start folder, disk), with no network",
      }),
  handler: Effect.fn("Cli.rafiki.doctor")(function* (args) {
    const report = yield* Effect.promise(() => Doctor.run({ timeoutMs: Math.max(1, Number(args.timeout) || 1) * 1000, foldersOnly: Boolean(args.folders) }))
    for (const line of report.lines) {
      const color =
        line.status === "ok"
          ? UI.Style.TEXT_SUCCESS_BOLD
          : line.status === "fail"
            ? UI.Style.TEXT_DANGER_BOLD
            : line.status === "warn"
              ? UI.Style.TEXT_WARNING_BOLD
              : UI.Style.TEXT_DIM_BOLD
      const text = Doctor.format(line)
      const status = text.slice(0, 4)
      UI.println(`${color}${status}${UI.Style.TEXT_NORMAL}${text.slice(4)}`)
    }
    UI.empty()
    if (report.ok) {
      const warnings = report.warned === 1 ? ", 1 warning, see the line marked WARN" : report.warned > 1 ? `, ${report.warned} warnings, see the lines marked WARN` : ""
      UI.println(`${UI.Style.TEXT_SUCCESS_BOLD}All checks passed${warnings}.${UI.Style.TEXT_NORMAL}`)
      return
    }
    const noun = report.failed === 1 ? "1 check needs" : `${report.failed} checks need`
    return yield* fail(`${noun} attention, see the lines marked FAIL.`, report.exitCode)
  }),
})

// Prints the notice and the licence compiled into this binary (rafiki/licence.ts).
export const LicensesCommand = {
  command: "licenses",
  describe: `show the licence and notices ${Brand.product} is distributed under`,
  handler: async () => {
    const { Licence } = await import("./licence")
    process.stdout.write(Licence.text())
  },
}
