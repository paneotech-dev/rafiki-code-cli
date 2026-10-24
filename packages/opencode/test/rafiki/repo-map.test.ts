// The repository map in sessions (src/rafiki/repo-map.ts): it goes in the
// stable system text after the memory, stays the same on every request of a
// turn, is replaced between turns only when the code moved a lot, and is
// taken again after a compaction. End to end with `rafikicode run` against
// the mock gateway: both requests of a task send the same map, even after a
// tool wrote a new file, and RAFIKICODE_REPO_MAP=0 leaves it out.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import { spawnSync } from "child_process"
import { Brand } from "@opencode-ai/core/brand/brand"
import * as CachePrefix from "../../src/rafiki/cache-prefix"
import * as RafikiRepoMap from "../../src/rafiki/repo-map"
import { createMockGateway } from "../brand/mock-gateway.mjs"

const root = path.resolve(import.meta.dir, "../..")
const KEY = "sk-repo-map-stub"

type Body = { raw: Buffer; json: any }

function systemText(body: Body): string {
  return body.json.messages
    .filter((message: any) => message.role === "system")
    .map((message: any) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)))
    .join("\n")
}

function write(dir: string, rel: string, text: string) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
  fs.writeFileSync(path.join(dir, rel), text)
}

describe("unit", () => {
  let dir: string
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rafikicode-repo-map-unit-")))
    RafikiRepoMap.RepoMap.reset()
    write(dir, "package.json", "{}")
    for (let i = 0; i < 10; i++) write(dir, `src/m${i}.ts`, `export function feature${i}() {}`)
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  const at = (sessionID: string, turn: string, extra: Partial<Parameters<typeof RafikiRepoMap.forSession>[0]> = {}) =>
    RafikiRepoMap.forSession({ sessionID, turn, directory: dir, worktree: "/", settings: undefined, env: {}, ...extra })

  test("the map goes after the memory in the stable system text, before the date", () => {
    const parts = CachePrefix.order({ environment: ["env"], instructions: ["agents"], memory: "memory", map: "map" }, new Date(0))
    expect(parts.slice(0, -1)).toEqual(["agents", "env", "memory", "map"])
    expect(CachePrefix.isVolatile(parts.at(-1))).toBe(true)
  })

  test("the same text for every request of a turn, whatever changed during it", () => {
    const first = at("ses_a", "msg_1")
    expect(first).toContain("src/m0.ts: feature0()")
    write(dir, "src/m0.ts", "export function renamed0() {}")
    for (let i = 10; i < 30; i++) write(dir, `src/n${i}.ts`, `export function added${i}() {}`)
    expect(at("ses_a", "msg_1")).toBe(first)
  })

  test("between turns: a small change keeps the old map, a large one or a deleted file replaces it", () => {
    const first = at("ses_b", "msg_1")
    write(dir, "src/m1.ts", "export function feature1() {}\nexport function extra() {}")
    expect(at("ses_b", "msg_2")).toBe(first)
    for (let i = 10; i < 30; i++) write(dir, `src/n${i}.ts`, `export function added${i}() {}`)
    const third = at("ses_b", "msg_3")
    expect(third).not.toBe(first)
    expect(third).toContain("added10()")
    fs.rmSync(path.join(dir, "src/m5.ts"))
    const fourth = at("ses_b", "msg_4")
    expect(fourth).not.toContain("src/m5.ts")
  })

  test("after a compaction the map is taken again; off when the config or the variable says so", () => {
    const first = at("ses_c", "msg_1")
    write(dir, "src/m2.ts", "export function feature2() {}\nexport function later() {}")
    expect(at("ses_c", "msg_1")).toBe(first)
    RafikiRepoMap.refresh("ses_c")
    expect(at("ses_c", "msg_1")).toContain("later()")
    expect(at("ses_d", "msg_1", { settings: { enabled: false } })).toBe("")
    expect(at("ses_e", "msg_1", { env: { [Brand.env.repoMap]: "0" } })).toBe("")
  })
})

describe("a task against the mock gateway", () => {
  let home: string
  let repo: string
  let gateway: ReturnType<typeof createMockGateway> | undefined

  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rafikicode-repo-map-")))
    repo = path.join(home, "repo")
    fs.mkdirSync(repo)
    spawnSync("git", ["init", "-q"], { cwd: repo })
    write(repo, "app/Models/User.php", "<?php\nclass User extends Model\n{\n    public function posts() {}\n}\n")
    write(repo, "routes/web.php", "<?php\nRoute::get('/users', [UserController::class, 'index']);\n")
    write(repo, "src/service.py", "class Billing:\n    def charge(self): pass\n")
  })

  afterEach(async () => {
    await gateway?.close()
    gateway = undefined
    fs.rmSync(home, { recursive: true, force: true })
  })

  async function run(extra: Record<string, string | undefined> = {}) {
    gateway = createMockGateway({
      quiet: true,
      bodies: true,
      toolCall: { name: "write", arguments: { filePath: path.join(repo, "src/added.py"), content: "def brand_new(): pass\n" } },
    })
    await gateway.ready
    const env: Record<string, string | undefined> = {
      ...process.env,
      COLUMNS: "120",
      PWD: repo,
      HOME: home,
      OPENCODE_TEST_HOME: home,
      XDG_DATA_HOME: path.join(home, ".local/share"),
      XDG_STATE_HOME: path.join(home, ".local/state"),
      XDG_CACHE_HOME: path.join(home, ".cache"),
      XDG_CONFIG_HOME: path.join(home, ".config"),
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      RAFIKICODE_GATEWAY_URL: gateway.url + "/v1",
      RAFIKICODE_API_KEY: KEY,
    }
    for (const k of ["CI", "GITHUB_ACTIONS", "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG_CONTENT", "OPENCODE_PERMISSION", Brand.env.headless, Brand.env.trustWorkspace, Brand.env.repoMap]) delete env[k]
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) delete env[k]
      else env[k] = v
    }
    const proc = Bun.spawn(["bun", "run", path.join(root, "src/index.ts"), "run", "--auto", "--model", "rafiki/rafiki-fast", "Add a helper."], {
      cwd: repo,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: env as Record<string, string>,
    })
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
    const exitCode = await proc.exited
    const task = (gateway.bodies as Body[]).filter((body) => Array.isArray(body.json.tools) && body.json.tools.length > 0)
    return { exitCode, all: stdout + stderr, task }
  }

  test("the map is in the stable system message and the same on both requests of the task", async () => {
    const result = await run()
    expect(result.exitCode).toBe(0)
    expect(fs.existsSync(path.join(repo, "src/added.py"))).toBe(true)
    expect(result.task.length).toBe(2)
    const stable = result.task[0].json.messages[0]
    expect(stable.role).toBe("system")
    const text = typeof stable.content === "string" ? stable.content : JSON.stringify(stable.content)
    expect(text).toContain("<repository_map>")
    expect(text).toContain("routes/web.php: GET /users UserController@index")
    expect(text).toContain("app/Models/User.php: class User extends Model[posts]")
    expect(text).toContain("src/service.py: class Billing[charge]")
    expect(systemText(result.task[1])).toBe(systemText(result.task[0]))
    expect(systemText(result.task[1])).not.toContain("brand_new")
    expect(systemText(result.task[0]).indexOf("<repository_map>")).toBeLessThan(systemText(result.task[0]).indexOf("Today's date: "))
  }, 240_000)

  test("RAFIKICODE_REPO_MAP=0: no map", async () => {
    const result = await run({ [Brand.env.repoMap]: "0" })
    expect(result.exitCode).toBe(0)
    expect(systemText(result.task[0])).not.toContain("<repository_map>")
  }, 240_000)
})
