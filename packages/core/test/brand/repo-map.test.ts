// The repository map (src/brand/repo-map.ts): what each language yields,
// which files are read, the ranking, the token budget, and the rebuild that
// only reads the files that changed.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { spawnSync } from "child_process"
import fs from "fs"
import os from "os"
import path from "path"
import * as RepoMap from "../../src/brand/repo-map"

let dir: string

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rafikicode-repo-map-")))
  RepoMap.reset()
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

function write(rel: string, text: string) {
  const file = path.join(dir, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

function git(...args: string[]) {
  const result = spawnSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  })
  expect(result.status).toBe(0)
}

const labels = (rel: string, text: string) => RepoMap.parse(rel, text).map((sym) => sym.label)

describe("parsing", () => {
  test("TypeScript and JavaScript: exports, classes, types, namespaces, server and Next.js routes", () => {
    const text = [
      'export * as Session from "./session"',
      "export async function loop(input: Input) {}",
      "export class Store extends Base {",
      "  get() {}",
      "}",
      "export interface Input { id: string }",
      "export type Mode = 'a' | 'b'",
      "export enum Level { Low }",
      "export const handler = async (req) => {}",
      "export const LIMIT = 10",
      "function helper() {}",
      "const local = 1",
      "app.get('/users/:id', show)",
      "router.post(\"/login\", login)",
      "api.get('/not-a-route', {})",
    ].join("\n")
    expect(labels("src/a.ts", text)).toEqual([
      "ns Session",
      "loop()",
      "class Store extends Base",
      "type Input",
      "type Mode",
      "enum Level",
      "handler()",
      "LIMIT",
      "helper()",
      "GET /users/:id",
      "POST /login",
    ])
    expect(RepoMap.parse("src/a.ts", text).find((sym) => sym.name === "helper")?.local).toBe(true)
    expect(labels("app/(shop)/orders/[id]/page.tsx", "export default function Page() {}")).toEqual(["page /orders/[id]", "Page()"])
    expect(labels("src/app/api/users/route.ts", "export async function GET() {}")).toEqual(["route /api/users", "GET()"])
  })

  test("PHP and Laravel: routes with their controllers, models, controllers with their public methods", () => {
    const routes = [
      "<?php",
      "use App\\Http\\Controllers\\UserController;",
      "Route::get('/users', [UserController::class, 'index'])->name('users.index');",
      "Route::post('users', 'UserController@store');",
      "Route::resource('photos', PhotoController::class);",
      "Route::middleware('auth')->group(function () {",
      "    Route::delete('/users/{user}', [UserController::class, 'destroy']);",
      "    Route::get('/ping', fn () => 'pong');",
      "});",
    ].join("\n")
    expect(labels("routes/web.php", routes)).toEqual([
      "GET /users UserController@index",
      "POST /users UserController@store",
      "RESOURCE /photos PhotoController",
      "DELETE /users/{user} UserController@destroy",
      "GET /ping closure",
    ])
    const model = [
      "<?php",
      "namespace App\\Models;",
      "final class User extends \\Illuminate\\Foundation\\Auth\\User",
      "{",
      "    public function posts() { return $this->hasMany(Post::class); }",
      "    protected function casts(): array { return []; }",
      "    private function secret() {}",
      "    public static function booted() {}",
      "    public function __construct() {}",
      "    function roles() {}",
      "}",
      "function helper_fn() {}",
      "trait Searchable {}",
    ].join("\n")
    expect(labels("app/Models/User.php", model)).toEqual([
      "class User extends User[posts, booted, roles]",
      "helper_fn()",
      "trait Searchable",
    ])
    expect(RepoMap.language("resources/views/home.blade.php")).toBeUndefined()
  })

  test("Python: classes with public methods, functions, Flask or FastAPI routes, Django urls", () => {
    const text = [
      "import os",
      "class Basic(Printable, metaclass=Meta):",
      "    def __init__(self): pass",
      "    def subs(self): pass",
      "    @property",
      "    def args(self): pass",
      "    def _private(self): pass",
      "    @overload",
      "    def subs(self, x): pass",
      "",
      "CONSTANT = 1",
      "async def fetch(url):",
      "    def inner(): pass",
      "@app.route('/hello')",
      "def hello():",
      "    return 'hi'",
      "@router.get(\"/items/{id}\")",
      "async def item(id: int): pass",
      "class Plain:",
      "    x = 1",
    ].join("\n")
    expect(labels("pkg/core.py", text)).toEqual([
      "class Basic(Printable, metaclass=Meta)[subs, args]",
      "fetch()",
      "ROUTE /hello hello()",
      "GET /items/{id} item()",
      "class Plain",
    ])
    const urls = ["urlpatterns = [", "    path('articles/<int:year>/', views.year_archive),", "    path('', HomeView.as_view(), name='home'),", "]"].join("\n")
    expect(labels("blog/urls.py", urls)).toEqual(["/articles/<int:year>/ views.year_archive", "/ HomeView"])
  })
})

describe("which files", () => {
  test("in git: tracked and untracked files, without what .gitignore leaves out or dependency and build folders", () => {
    git("init", "-q")
    write(".gitignore", "secret/\n*.local.ts\n")
    write("src/app.ts", "export function start() {}")
    write("src/new.ts", "export function fresh() {}")
    write("secret/keys.ts", "export const KEY = 1")
    write("src/env.local.ts", "export const LOCAL = 1")
    write("node_modules/lib/index.js", "export function dep() {}")
    write("vendor/laravel/framework/src/Model.php", "<?php class Model {}")
    write("dist/app.js", "export function built() {}")
    write("src/types.d.ts", "export type T = 1")
    write("README.md", "# readme")
    git("add", "src/app.ts", ".gitignore")
    git("commit", "-q", "-m", "init")
    const listing = RepoMap.list(dir)
    expect(listing.git).toBe(true)
    expect(listing.files.toSorted()).toEqual(["src/app.ts", "src/new.ts"])
  })

  test("outside git: a project folder is walked with its .gitignore files; skipped folders stay skipped", () => {
    write("package.json", "{}")
    write(".gitignore", "tmp/\n")
    write("lib/a.js", "export function a() {}")
    write("lib/.gitignore", "ignored.js\n")
    write("lib/ignored.js", "export function b() {}")
    write("tmp/c.js", "export function c() {}")
    write("node_modules/x/index.js", "export function x() {}")
    write(".venv/lib/site.py", "def x(): pass")
    write("app/__pycache__/m.py", "def x(): pass")
    expect(RepoMap.list(dir).files).toEqual(["lib/a.js"])
  })

  test("outside git, a folder with no project file is not walked", () => {
    write("notes/a.py", "def a(): pass")
    expect(RepoMap.list(dir).files).toEqual([])
    expect(RepoMap.build(dir).text).toBe("")
  })
})

describe("the map", () => {
  test("ranks the file whose names the others use first, and keeps tests lower", () => {
    write("package.json", "{}")
    write("src/core.ts", "export class Engine {}\nexport function runEngine() {}")
    write("src/leaf.ts", "export function orphanThing() {}")
    for (const name of ["one", "two", "three", "four"]) write(`src/${name}.ts`, `import { Engine, runEngine } from "./core"\nexport function ${name}Feature() { return new Engine() }`)
    write("test/core.test.ts", "import { Engine } from '../src/core'\nexport function testHelperUsedEverywhere() {}")
    const result = RepoMap.build(dir)
    expect(result.lines[0]).toBe("src/core.ts: class Engine, runEngine()")
    expect(result.paths.indexOf("test/core.test.ts")).toBeGreaterThan(result.paths.indexOf("src/one.ts"))
    expect(result.text.startsWith("<repository_map>\n")).toBe(true)
    expect(result.text.endsWith("</repository_map>")).toBe(true)
    expect(result.text).toContain(`Paths are relative to ${dir}.`)
  })

  test("route files come first in a Laravel project", () => {
    write("composer.json", "{}")
    write("routes/web.php", "<?php\nRoute::get('/', [HomeController::class, 'index']);")
    write("app/Http/Controllers/HomeController.php", "<?php\nclass HomeController extends Controller\n{\n    public function index() {}\n}")
    write("app/Models/User.php", "<?php\nclass User extends Model {}")
    const result = RepoMap.build(dir)
    expect(result.lines[0]).toBe("routes/web.php: GET / HomeController@index")
    expect(result.lines).toContain("app/Http/Controllers/HomeController.php: class HomeController extends Controller[index]")
    expect(result.lines).toContain("app/Models/User.php: class User extends Model")
  })

  test("stays inside its budget: a small repository under 2,000 tokens, a large one coarser and under 5,000", () => {
    write("package.json", "{}")
    for (let i = 0; i < 20; i++) write(`src/m${i}.ts`, `export function feature${i}() {}\nexport class Model${i} {}`)
    const small = RepoMap.build(dir)
    expect(small.level).toBe("full")
    expect(small.shown).toBe(20)
    expect(small.tokens).toBeLessThanOrEqual(2000)

    for (let i = 0; i < 2000; i++)
      write(
        `pkg/area${i % 40}/module_${i}.py`,
        `class LongClassNameNumber${i}(Base):\n    def method_one(self): pass\n    def method_two(self): pass\n\ndef function_number_${i}(): pass\n`,
      )
    const large = RepoMap.build(dir)
    expect(large.level).toBe("coarse")
    expect(large.tokens).toBeLessThanOrEqual(5000)
    expect(large.tokens).toBeGreaterThan(3000)
    expect(large.shown).toBeLessThan(large.files)
    expect(large.text).toContain("Folders by source files: pkg/area0/ 50")
    expect(large.text).toContain("more source files not listed")
    // A coarse map leaves the methods out.
    expect(large.text).not.toContain("[method_one")
    expect(RepoMap.build(dir, { max_tokens: 1000 }).tokens).toBeLessThanOrEqual(1000)
  })

  test("a rebuild reads only the files that changed", () => {
    write("pyproject.toml", "")
    write("a.py", "def alpha(): pass")
    write("b.py", "def beta(): pass")
    expect(RepoMap.build(dir).parsed).toBe(2)
    expect(RepoMap.build(dir).parsed).toBe(0)
    write("b.py", "def beta(): pass\ndef gamma(): pass")
    const next = RepoMap.build(dir)
    expect(next.parsed).toBe(1)
    expect(next.text).toContain("gamma()")
    fs.rmSync(path.join(dir, "a.py"))
    expect(RepoMap.build(dir).paths).toEqual(["b.py"])
  })

  test("settings and the difference between two maps", () => {
    expect(RepoMap.enabled(undefined, undefined)).toBe(true)
    expect(RepoMap.enabled({ enabled: false }, undefined)).toBe(false)
    expect(RepoMap.enabled({ enabled: false }, "on")).toBe(true)
    expect(RepoMap.enabled(undefined, "0")).toBe(false)
    expect(RepoMap.ceiling({ max_tokens: 100 })).toBe(500)
    expect(RepoMap.ceiling(undefined)).toBe(5000)
    expect(RepoMap.difference(["a", "b"], ["a", "b"])).toBe(0)
    expect(RepoMap.difference(["a", "b"], ["c", "d"])).toBe(1)
    expect(RepoMap.difference(["a", "b", "c", "d"], ["a", "b", "c", "e"])).toBe(0.25)
  })
})
