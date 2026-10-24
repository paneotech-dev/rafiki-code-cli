// /map: the plugin registers the slash command, and its text says how large
// the map is, when a session sends it, and how to turn it off.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import * as RepoMap from "@opencode-ai/core/brand/repo-map"
import type { TuiPluginApi } from "@opencode-ai/plugin/tui"
import { createBuiltinPlugins } from "../../src/feature-plugins/builtins"
import plugin, { COMMAND, about, isOn, root } from "../../src/feature-plugins/rafiki-map"

let dir: string

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rafikicode-tui-map-")))
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

function api(config: unknown = {}, worktree = "/") {
  return { state: { path: { directory: dir, worktree, state: "", config: "" }, config } } as unknown as Pick<TuiPluginApi, "state">
}

describe("the map plugin", () => {
  test("is one of the built in plugins, and /map is its command", async () => {
    expect(createBuiltinPlugins({ experimentalEventSystem: false }).map((item) => item.id)).toContain("internal:rafiki-map")
    const layers: any[] = []
    await plugin.tui({ keymap: { registerLayer: (layer: unknown) => layers.push(layer) } } as unknown as TuiPluginApi, undefined, {} as never)
    expect(layers[0].commands[0].name).toBe(COMMAND)
    expect(layers[0].commands[0].slashName).toBe("map")
  })

  test("the folder is the repository root, or the folder outside git", () => {
    expect(root(api({}, "/"))).toBe(dir)
    expect(root(api({}, "/work/repo"))).toBe("/work/repo")
  })

  test("on by default; the config and RAFIKICODE_REPO_MAP turn it off, the variable wins", () => {
    expect(isOn(api(), {})).toBe(true)
    expect(isOn(api({ repo_map: { enabled: false } }), {})).toBe(false)
    expect(isOn(api({ repo_map: { enabled: false } }), { RAFIKICODE_REPO_MAP: "1" })).toBe(true)
    expect(isOn(api(), { RAFIKICODE_REPO_MAP: "0" })).toBe(false)
  })

  test("the about text gives the size and how to turn it off", () => {
    fs.writeFileSync(path.join(dir, "package.json"), "{}")
    fs.writeFileSync(path.join(dir, "a.ts"), "export function start() {}")
    const text = about(RepoMap.build(dir), true, dir)
    expect(text).toContain(`Folder: ${dir}`)
    expect(text).toContain("1 of 1 source files listed")
    expect(text).toContain('"repo_map": { "enabled": false }')
    expect(about(RepoMap.build(path.join(dir, "missing")), false, dir)).toContain("State: off.")
  })
})
