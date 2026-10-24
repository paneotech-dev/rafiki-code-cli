// Repository map: a short outline of the project's source files and the
// names they define (classes, functions, exports, routes), most referenced
// and most recently changed first, so a session knows where code lives
// before it opens a file.
//
//   src/session/prompt.ts: ns SessionPrompt, loop(), type PromptInput
//   routes/web.php: GET /users UserController@index, POST /users UserController@store
//   app/Models/User.php: class User extends Authenticatable[posts, roles]
//
// What is read: the files git lists (tracked and untracked, without what
// .gitignore leaves out), or, outside git, a walk of a project folder that
// applies its .gitignore files. Dependency, build and cache folders are
// always skipped (node_modules, vendor, dist, build, .venv, ...). TypeScript
// and JavaScript, PHP (Laravel routes, controllers and models) and Python
// are parsed line by line with patterns; nothing is executed.
//
// Ranking: a file scores by how many other files mention the names it
// defines (a name defined in many files counts less), by recent commits and
// uncommitted changes, and up for route files, down for tests. The outline
// fits a token budget of 2,000 to 5,000 tokens: a larger repository gets a
// coarser map (fewer names per file, a folder summary first).
//
// The parse of each file is kept with its size and modification time, so a
// rebuild only reads the files that changed.
import fs from "fs"
import os from "os"
import path from "path"
import { spawnSync } from "child_process"
import ignore from "ignore"

export interface Settings {
  enabled?: boolean
  max_tokens?: number
}

export const MIN_TOKENS = 2000
export const MAX_TOKENS = 5000
// Files listed at most, and parsed at most; past these the map only names folders for the rest.
const MAX_LIST = 50_000
const MAX_PARSE = 4000
const MAX_FILE_BYTES = 400 * 1024
// A commit that touched more files than this (an import, a reformat) says nothing about what changed recently.
const MAX_COMMIT_FILES = 150

// The value of RAFIKICODE_REPO_MAP: true, false, or undefined when unset or unreadable.
export function envSetting(raw: string | undefined): boolean | undefined {
  const value = raw?.trim().toLowerCase()
  if (!value) return undefined
  if (["1", "on", "true", "yes"].includes(value)) return true
  if (["0", "off", "false", "no"].includes(value)) return false
  return undefined
}

// On unless the config or the environment turns it off; the environment wins.
export function enabled(settings: Settings | undefined, env: string | undefined): boolean {
  return envSetting(env) ?? settings?.enabled ?? true
}

// The configured ceiling of the map in tokens (default 5,000; from 500 to 20,000).
export function ceiling(settings: Settings | undefined): number {
  const value = settings?.max_tokens
  if (typeof value !== "number" || !Number.isFinite(value)) return MAX_TOKENS
  return Math.min(20_000, Math.max(500, Math.floor(value)))
}

// The budget for a repository of this many source files: 2,000 tokens for a small one, up to the ceiling.
export function budget(files: number, max = MAX_TOKENS): number {
  return Math.min(max, Math.max(Math.min(MIN_TOKENS, max), Math.round(MIN_TOKENS + files * 6)))
}

// About how many tokens a text costs: code and paths split into more tokens than prose.
export function tokens(text: string): number {
  return Math.ceil(text.length / 3.5)
}

export type Lang = "ts" | "php" | "py"

export interface Sym {
  // The name other files would mention (empty for a route).
  name: string
  label: string
  kind: "class" | "function" | "const" | "type" | "route" | "namespace"
  // False for a TypeScript or JavaScript name the file keeps to itself: other files cannot use it.
  local?: boolean
}

interface Entry {
  mtime: number
  size: number
  lang: Lang
  symbols: Sym[]
  idents: string[]
}

const SKIP_DIRS = new Set([
  "node_modules",
  "vendor",
  "bower_components",
  "jspm_packages",
  "dist",
  "build",
  "out",
  "target",
  "coverage",
  ".next",
  ".nuxt",
  ".output",
  ".svelte-kit",
  ".turbo",
  ".cache",
  ".parcel-cache",
  ".vercel",
  ".git",
  ".hg",
  ".svn",
  ".rafiki",
  ".idea",
  ".vscode",
  "__pycache__",
  ".venv",
  "venv",
  ".tox",
  ".nox",
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  "site-packages",
  ".eggs",
  "htmlcov",
  "storage",
  "generated",
])

// Folders skipped only at a given place (Laravel's compiled cache and published assets).
const SKIP_PATHS = ["bootstrap/cache/", "public/build/", "public/vendor/", "public/js/", "public/css/"]

const EXT: Record<string, Lang> = {
  ".ts": "ts",
  ".tsx": "ts",
  ".mts": "ts",
  ".cts": "ts",
  ".js": "ts",
  ".jsx": "ts",
  ".mjs": "ts",
  ".cjs": "ts",
  ".php": "php",
  ".py": "py",
}

const PROJECT_MARKERS = [
  "package.json",
  "composer.json",
  "pyproject.toml",
  "setup.py",
  "setup.cfg",
  "requirements.txt",
  "tsconfig.json",
  "artisan",
  "manage.py",
]

export function language(file: string): Lang | undefined {
  const base = path.posix.basename(file)
  if (/\.(min|bundle|chunk)\.[cm]?js$/.test(base) || /\.d\.[cm]?ts$/.test(base)) return
  if (/[.-](gen|generated|pb)\.[a-z]+$/.test(base) || base.endsWith(".blade.php")) return
  return EXT[path.posix.extname(base)]
}

// True when a path (relative, with forward slashes) is a dependency, build or cache output.
export function skipped(rel: string): boolean {
  const parts = rel.split("/")
  if (parts.slice(0, -1).some((part) => SKIP_DIRS.has(part) || part.endsWith(".egg-info"))) return true
  return SKIP_PATHS.some((prefix) => rel.startsWith(prefix))
}

function isTest(rel: string): boolean {
  return (
    /(^|\/)(tests?|__tests__|spec|specs|testing)\//.test(rel) ||
    /(^|\/)test_[^/]*\.py$/.test(rel) ||
    /_test\.py$/.test(rel) ||
    /\.(test|spec)\.[cm]?[jt]sx?$/.test(rel) ||
    /Test\.php$/.test(rel)
  )
}

function isRouteFile(rel: string): boolean {
  return /(^|\/)routes\/[^/]+\.php$/.test(rel) || /(^|\/)urls\.py$/.test(rel) || /(^|\/)routes?\.[cm]?[jt]sx?$/.test(rel)
}

// ------------------------------------------------------------------ parsing

const IDENT = /[A-Za-z_$][A-Za-z0-9_$]{3,}/g

function short(text: string, max: number) {
  const value = text.replace(/\s+/g, " ").trim()
  return value.length > max ? value.slice(0, max - 1) + "~" : value
}

function parseTs(rel: string, text: string): Sym[] {
  const out: Sym[] = []
  const nextRoute = rel.match(/(^|\/)app\/(.*\/)?(page|route)\.[cm]?[jt]sx?$/)
  if (nextRoute) {
    const segments = (nextRoute[2] ?? "")
      .split("/")
      .filter((segment) => segment !== "" && !/^\(.*\)$/.test(segment) && !segment.startsWith("@"))
    out.push({ name: "", kind: "route", label: `${nextRoute[3]} /${segments.join("/")}` })
  }
  for (const line of text.split("\n")) {
    const ns = line.match(/^export \* as (\w+) from/)
    if (ns) {
      out.push({ name: ns[1], kind: "namespace", label: `ns ${ns[1]}` })
      continue
    }
    const decl = line.match(
      /^(export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function\*?|class|interface|type|enum|namespace|const|let|var)\s+([A-Za-z_$][\w$]*)/,
    )
    if (decl) {
      const exported = Boolean(decl[1])
      const local = !exported || undefined
      const kind = decl[2]
      const name = decl[3]
      if (kind.startsWith("function")) out.push({ name, kind: "function", label: `${name}()`, local })
      else if (kind === "class") {
        const ext = line.match(/\bextends\s+([\w$.]+)/)
        out.push({ name, kind: "class", label: ext ? `class ${name} extends ${ext[1]}` : `class ${name}`, local })
      } else if (kind === "interface" || kind === "type") out.push({ name, kind: "type", label: `type ${name}`, local })
      else if (kind === "enum") out.push({ name, kind: "type", label: `enum ${name}`, local })
      else if (kind === "namespace") out.push({ name, kind: "namespace", label: `ns ${name}`, local })
      else if (exported) {
        const fn = /=\s*(async\s+)?(\([^)]*\)|[\w$]+)\s*=>|=\s*(async\s+)?function\b/.test(line)
        out.push({ name, kind: fn ? "function" : "const", label: fn ? `${name}()` : name })
      }
      continue
    }
    const route = line.match(/\b(?:app|router|server|routes?)\.(get|post|put|patch|delete|all)\(\s*['"`](\/[^'"`]*)['"`]/)
    if (route) out.push({ name: "", kind: "route", label: `${route[1].toUpperCase()} ${route[2]}` })
  }
  return out
}

function phpHandler(raw: string): string {
  const pair = raw.match(/\[\s*\\?([\w\\]+)::class\s*,\s*['"](\w+)['"]/)
  if (pair) return `${pair[1].split("\\").pop()}@${pair[2]}`
  const at = raw.match(/['"]([\w\\]+@\w+)['"]/)
  if (at) return at[1].split("\\").pop()!
  const invokable = raw.match(/\\?([\w\\]+)::class/)
  if (invokable) return invokable[1].split("\\").pop()!
  if (/function\s*\(|fn\s*\(/.test(raw)) return "closure"
  return ""
}

function parsePhp(text: string): Sym[] {
  const out: Sym[] = []
  let current: Sym | undefined
  const methods: string[] = []
  const close = () => {
    const names = [...new Set(methods)]
    if (current && names.length > 0) current.label += `[${names.slice(0, 8).join(", ")}${names.length > 8 ? ", ..." : ""}]`
    methods.length = 0
  }
  for (const line of text.split("\n")) {
    const route = line.match(
      /Route::(get|post|put|patch|delete|any|match|resource|apiResource|view|redirect)\(\s*(?:\[[^\]]*\]\s*,\s*)?['"]([^'"]*)['"]\s*,?\s*(.*)$/,
    )
    if (route) {
      const verb = route[1] === "apiResource" ? "API" : route[1].toUpperCase()
      const uri = route[2].startsWith("/") ? route[2] : `/${route[2]}`
      const handler = phpHandler(route[3])
      out.push({ name: "", kind: "route", label: `${verb} ${uri}${handler ? ` ${handler}` : ""}` })
      continue
    }
    const decl = line.match(/^\s*(?:(?:abstract|final|readonly)\s+)*(class|interface|trait|enum)\s+(\w+)(?:\s+extends\s+([\w\\]+))?/)
    if (decl) {
      close()
      const parent = decl[3]?.split("\\").pop()
      current = { name: decl[2], kind: "class", label: `${decl[1]} ${decl[2]}${parent ? ` extends ${parent}` : ""}` }
      out.push(current)
      continue
    }
    const fn = line.match(/^function\s+(\w+)\s*\(/)
    if (fn) {
      close()
      current = undefined
      out.push({ name: fn[1], kind: "function", label: `${fn[1]}()` })
      continue
    }
    const method = line.match(/^\s+(public\s+)?(?:static\s+)?function\s+(\w+)\s*\(/)
    if (method && current && (method[1] || !/^\s+(private|protected)/.test(line)) && !method[2].startsWith("__")) {
      methods.push(method[2])
    }
  }
  close()
  return out
}

function parsePy(rel: string, text: string): Sym[] {
  const out: Sym[] = []
  let current: Sym | undefined
  const methods: string[] = []
  let route: string | undefined
  const close = () => {
    const names = [...new Set(methods)]
    if (current && names.length > 0) current.label += `[${names.slice(0, 8).join(", ")}${names.length > 8 ? ", ..." : ""}]`
    methods.length = 0
  }
  const urls = /(^|\/)urls\.py$/.test(rel)
  for (const line of text.split("\n")) {
    const decorator = line.match(/^@\w+\.(route|get|post|put|patch|delete|websocket|api_route)\(\s*['"]([^'"]*)['"]/)
    if (decorator) {
      route = `${decorator[1] === "route" || decorator[1] === "api_route" ? "ROUTE" : decorator[1].toUpperCase()} ${decorator[2]}`
      continue
    }
    if (urls) {
      const django = line.match(/^\s*(?:re_)?path\(\s*r?['"]([^'"]*)['"]\s*,\s*([\w.]+)/)
      if (django) {
        out.push({ name: "", kind: "route", label: `/${django[1].replace(/^\^?\/?/, "")} ${django[2].replace(/\.as_view$/, "")}` })
        continue
      }
    }
    const cls = line.match(/^class\s+(\w+)\s*(\(([^)]*)\))?\s*:/)
    if (cls) {
      close()
      const bases = cls[3]?.trim()
      current = { name: cls[1], kind: "class", label: `class ${cls[1]}${bases ? `(${short(bases, 40)})` : ""}` }
      out.push(current)
      route = undefined
      continue
    }
    const def = line.match(/^(?:async\s+)?def\s+(\w+)\s*\(/)
    if (def) {
      close()
      current = undefined
      out.push(
        route
          ? { name: def[1], kind: "route", label: `${route} ${def[1]}()` }
          : { name: def[1], kind: "function", label: `${def[1]}()` },
      )
      route = undefined
      continue
    }
    const method = line.match(/^    (?:async\s+)?def\s+(\w+)\s*\(/)
    if (method && current && !method[1].startsWith("_")) methods.push(method[1])
    if (/^\S/.test(line) && !line.startsWith("@") && !line.startsWith("#")) {
      if (!/^(class|def|async)\b/.test(line)) {
        close()
        current = undefined
      }
    }
  }
  close()
  return out
}

// The names a file defines. Classes carry their public methods in brackets, which a large map leaves out.
export function parse(rel: string, text: string): Sym[] {
  const lang = language(rel)
  if (lang === "ts") return parseTs(rel, text)
  if (lang === "php") return parsePhp(text)
  if (lang === "py") return parsePy(rel, text)
  return []
}

// ------------------------------------------------------------------ listing

function git(root: string, args: string[]): string | undefined {
  const result = spawnSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 15_000,
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  })
  if (result.status !== 0 || typeof result.stdout !== "string") return
  return result.stdout
}

function isGitRepo(root: string): boolean {
  return fs.existsSync(path.join(root, ".git"))
}

// True when a folder that is not a git repository still looks like a project worth mapping.
function isProject(root: string): boolean {
  const home = os.homedir()
  if (path.resolve(root) === path.resolve(home) || path.resolve(root) === path.parse(path.resolve(root)).root) return false
  return PROJECT_MARKERS.some((marker) => fs.existsSync(path.join(root, marker)))
}

function walk(root: string): string[] {
  const out: string[] = []
  const stack: { dir: string; rules: { base: string; ig: ReturnType<typeof ignore> }[] }[] = [{ dir: "", rules: [] }]
  let visited = 0
  while (stack.length > 0 && out.length < MAX_LIST && visited < MAX_LIST * 2) {
    const item = stack.pop()!
    const abs = path.join(root, item.dir)
    const rules = [...item.rules]
    try {
      const gi = fs.readFileSync(path.join(abs, ".gitignore"), "utf8")
      rules.push({ base: item.dir, ig: ignore().add(gi) })
    } catch {}
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      visited++
      const rel = item.dir ? `${item.dir}/${entry.name}` : entry.name
      if (entry.isSymbolicLink()) continue
      const dir = entry.isDirectory()
      if (dir && (SKIP_DIRS.has(entry.name) || entry.name.startsWith("."))) continue
      const hidden = rules.some((rule) => {
        const local = rule.base ? rel.slice(rule.base.length + 1) : rel
        return rule.ig.ignores(dir ? `${local}/` : local)
      })
      if (hidden) continue
      if (dir) {
        if (item.dir.split("/").length < 14) stack.push({ dir: rel, rules })
      } else if (entry.isFile()) out.push(rel)
    }
  }
  return out
}

// Source files of the project, relative with forward slashes, and whether git listed them.
export function list(root: string): { files: string[]; git: boolean; total: number } {
  const listed = isGitRepo(root)
    ? git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])
        ?.split("\0")
        .filter((file) => file !== "")
    : undefined
  const all = listed ?? (isProject(root) ? walk(root) : [])
  const files = [...new Set(all)].filter((file) => !skipped(file) && language(file) !== undefined)
  return { files: files.slice(0, MAX_LIST), git: listed !== undefined, total: files.length }
}

// How recently each file changed, 0 to 1: uncommitted changes first, then the last commits, newest first.
function recency(root: string, useGit: boolean, files: string[], stats: Map<string, fs.Stats>): Map<string, number> {
  const out = new Map<string, number>()
  if (useGit) {
    const log = git(root, ["log", "-n", "300", "--no-merges", "--name-only", "--format=%x01"])
    const commits = (log ?? "")
      .split("\x01")
      .map((block) => block.split("\n").filter((line) => line.trim() !== ""))
      .filter((names) => names.length > 0 && names.length <= MAX_COMMIT_FILES)
    commits.forEach((names, index) => {
      const value = 0.8 * (1 - index / Math.max(1, commits.length))
      for (const name of names) if (!out.has(name)) out.set(name, value)
    })
    const changed = [
      ...(git(root, ["diff", "--name-only", "-z", "HEAD"]) ?? "").split("\0"),
      ...(git(root, ["ls-files", "-z", "--others", "--exclude-standard"]) ?? "").split("\0"),
    ]
    for (const name of changed) if (name !== "") out.set(name, 1)
    return out
  }
  // Outside git: the most recently modified files, by modification time.
  const times = files.map((file) => stats.get(file)?.mtimeMs ?? 0).toSorted((a, b) => b - a)
  const cut = times[Math.min(times.length - 1, 50)] ?? 0
  for (const file of files) {
    const mtime = stats.get(file)?.mtimeMs ?? 0
    if (mtime > cut) out.set(file, 0.6)
  }
  return out
}

// ------------------------------------------------------------------ the map

export interface Result {
  text: string
  // One line per listed file, for comparing two maps, and the paths of those files.
  lines: string[]
  paths: string[]
  files: number
  shown: number
  tokens: number
  level: "full" | "names" | "coarse"
  // Files read and parsed by this build (the others came from the cache).
  parsed: number
}

const caches = new Map<string, Map<string, Entry>>()
// Projects mapped in this process; the least recently used cache goes first past this many.
const KEEP_CACHES = 8

function cacheFor(root: string): Map<string, Entry> {
  const known = caches.get(root)
  if (known) {
    caches.delete(root)
    caches.set(root, known)
    return known
  }
  const fresh = new Map<string, Entry>()
  caches.set(root, fresh)
  while (caches.size > KEEP_CACHES) caches.delete(caches.keys().next().value!)
  return fresh
}

// Forgets what was parsed (tests).
export function reset() {
  caches.clear()
}

function stem(rel: string): string | undefined {
  const base = path.posix.basename(rel).replace(/\.[^.]+$/, "")
  const name = ["index", "__init__", "main", "mod", "app"].includes(base) ? path.posix.basename(path.posix.dirname(rel)) : base
  return name.length >= 4 && name !== "." ? name : undefined
}

function topDirs(files: string[], depth: number): [string, number][] {
  const counts = new Map<string, number>()
  for (const file of files) {
    const parts = file.split("/")
    if (parts.length === 1) continue
    const dir = parts.slice(0, Math.min(depth, parts.length - 1)).join("/")
    counts.set(dir, (counts.get(dir) ?? 0) + 1)
  }
  return [...counts.entries()].toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
}

export function build(root: string, settings?: Settings): Result {
  const listing = list(root)
  const cache = cacheFor(root)
  const stats = new Map<string, fs.Stats>()
  for (const file of listing.files) {
    try {
      const stat = fs.statSync(path.join(root, file))
      if (stat.isFile()) stats.set(file, stat)
    } catch {}
  }
  const present = listing.files.filter((file) => stats.has(file))
  const recent = recency(root, listing.git, present, stats)
  const detail = present.length <= 600
  // What is parsed when there are too many files: the recent ones, then the shallow ones.
  const chosen =
    present.length <= MAX_PARSE
      ? present
      : present
          .toSorted(
            (a, b) =>
              (recent.get(b) ?? 0) - (recent.get(a) ?? 0) ||
              a.split("/").length - b.split("/").length ||
              a.localeCompare(b),
          )
          .slice(0, MAX_PARSE)
  let parsed = 0
  const entries = new Map<string, Entry>()
  for (const file of chosen) {
    const stat = stats.get(file)!
    const known = cache.get(file)
    if (known && known.mtime === stat.mtimeMs && known.size === stat.size) {
      entries.set(file, known)
      continue
    }
    const lang = language(file)!
    let text = ""
    if (stat.size <= MAX_FILE_BYTES) {
      try {
        text = fs.readFileSync(path.join(root, file), "utf8")
      } catch {}
    }
    parsed++
    const entry: Entry = {
      mtime: stat.mtimeMs,
      size: stat.size,
      lang,
      symbols: text.includes("\0") ? [] : parse(file, text),
      idents: [...new Set(text.match(IDENT) ?? [])],
    }
    cache.set(file, entry)
    entries.set(file, entry)
  }
  for (const file of cache.keys()) if (!stats.has(file)) cache.delete(file)

  // How many files mention each name, and how many files define it.
  const mentions = new Map<string, number>()
  for (const entry of entries.values()) for (const ident of entry.idents) mentions.set(ident, (mentions.get(ident) ?? 0) + 1)
  const defines = new Map<string, number>()
  for (const entry of entries.values())
    for (const name of new Set(entry.symbols.map((sym) => sym.name).filter((name) => name !== "")))
      defines.set(name, (defines.get(name) ?? 0) + 1)
  // A name mentioned in most files (list, status, handle) says little about where the code is: it counts less.
  const total = Math.max(2, entries.size)
  const refs = (name: string) => {
    if (name.length < 4) return 0
    const count = mentions.get(name) ?? 0
    const rarity = Math.log(1 + total / Math.max(1, count)) / Math.log(1 + total)
    return (Math.max(0, count - 1) / (defines.get(name) ?? 1)) * rarity
  }

  const ranked = [...entries.entries()]
    .map(([file, entry]) => {
      const symbols = entry.symbols
        .map((sym, index) => ({ sym, score: sym.kind === "route" ? 1000 - index : sym.local ? -1 : refs(sym.name) }))
        .toSorted((a, b) => b.score - a.score)
      const fileStem = stem(file)
      const raw = symbols.reduce((sum, item) => sum + (item.sym.kind === "route" ? 0 : Math.min(Math.max(item.score, 0), 200)), 0) + (fileStem ? refs(fileStem) : 0)
      const score =
        (Math.log2(1 + raw) + 4 * (recent.get(file) ?? 0) + (isRouteFile(file) && symbols.some((item) => item.sym.kind === "route") ? 8 : 0) + (symbols.length > 0 ? 0.5 : 0)) *
        (isTest(file) ? 0.4 : 1)
      return { file, symbols: symbols.map((item) => item.sym), score }
    })
    .toSorted((a, b) => b.score - a.score || a.file.localeCompare(b.file))

  const limit = budget(present.length, ceiling(settings))
  const level: Result["level"] = present.length <= 150 ? "full" : present.length <= 1500 ? "names" : "coarse"
  const perFile = level === "full" ? 14 : level === "names" ? 7 : 4
  const label = (sym: Sym) => (detail ? sym.label : sym.label.replace(/\[[^\]]*\]$/, ""))

  const header = [
    "<repository_map>",
    `An outline of this repository's source files, most referenced and most recently changed first: the names each file defines (classes, functions, exports, routes). Paths are relative to ${root}. Use it to decide which files to open; read a file before you change it.`,
  ]
  const folders =
    present.length > 60
      ? [
          `Folders by source files: ${topDirs(present, present.length > 1500 ? 2 : 1)
            .slice(0, 24)
            .map(([dir, count]) => `${dir}/ ${count}`)
            .join(", ")}`,
        ]
      : []
  const footer = "</repository_map>"
  let used = tokens([...header, ...folders, footer].join("\n")) + 30
  const lines: string[] = []
  const paths: string[] = []
  for (const item of ranked) {
    const names = [...new Set(item.symbols.map(label))].slice(0, isRouteFile(item.file) ? perFile * 3 : perFile)
    const more = new Set(item.symbols.map(label)).size - names.length
    const line = names.length > 0 ? `${item.file}: ${names.join(", ")}${more > 0 ? `, +${more}` : ""}` : item.file
    const cost = tokens(line) + 1
    if (used + cost > limit) {
      if (lines.length > 0 && used + 8 > limit) break
      continue
    }
    lines.push(line)
    paths.push(item.file)
    used += cost
  }
  const rest = present.length - lines.length
  const text = [
    ...header,
    ...folders,
    ...lines,
    ...(rest > 0 ? [`(${rest} more source files not listed; search for names with grep or glob.)`] : []),
    footer,
  ].join("\n")
  return {
    text: lines.length === 0 ? "" : text,
    lines,
    paths,
    files: present.length,
    shown: lines.length,
    tokens: lines.length === 0 ? 0 : tokens(text),
    level,
    parsed,
  }
}

// The share of lines that differ between two maps, 0 to 1.
export function difference(before: readonly string[], after: readonly string[]): number {
  if (before.length === 0 && after.length === 0) return 0
  const a = new Set(before)
  const b = new Set(after)
  const changed = [...a].filter((line) => !b.has(line)).length + [...b].filter((line) => !a.has(line)).length
  return changed / Math.max(a.size + b.size, 1)
}
