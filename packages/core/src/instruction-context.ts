export * as InstructionContext from "./instruction-context"

import { Array, Effect, Layer, Option, Schema } from "effect"
import { isAbsolute, join, relative, sep } from "path"
import { Brand } from "./brand/brand"
import { Config } from "./config"
import { FSUtil } from "./fs-util"
import { Flag } from "./flag/flag"
import { Global } from "./global"
import { Location } from "./location"
import { AbsolutePath } from "./schema"
import { SystemContext } from "./system-context/index"
import { SystemContextRegistry } from "./system-context/registry"
import { makeLocationNode } from "./effect/app-node"

class File extends Schema.Class<File>("InstructionContext.File")({
  path: AbsolutePath,
  content: Schema.String,
}) {}

const Files = Schema.Array(File)
const key = SystemContext.Key.make("core/instructions")

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const location = yield* Location.Service
    const registry = yield* SystemContextRegistry.Service
    // Optional so the aggregate still loads where no config is wired, matching
    // ToolOutputStore; nodeWithoutConfig is the node for those contexts.
    const config = yield* Effect.serviceOption(Config.Service)

    const source = (value: ReadonlyArray<File> | SystemContext.Unavailable) =>
      SystemContext.make({
        key,
        codec: Schema.toCodecJson(Files),
        load: Effect.succeed(value),
        baseline: render,
        update: (_previous, current) =>
          `These instructions replace all previously loaded ambient instructions.\n\n${render(current)}`,
        removed: () => "Previously loaded instructions no longer apply.",
      })

    // Authored config replaces the brand default outright, so naming only our
    // own file is how a user stops the cohabiting ones being read, and a team
    // that keeps guidance somewhere else can name that instead. An authored
    // empty list means no ambient instruction file at all, which is why it is
    // not treated as an absent setting.
    const targets = Effect.fn("InstructionContext.targets")(function* () {
      if (Option.isNone(config)) return Brand.instructions.names()
      const entries = yield* config.value.entries().pipe(Effect.catch(() => Effect.succeed([] as Config.Entry[])))
      const authored = Config.latest(entries, "instruction_files")
      return authored ? authored.filter((name) => name.trim() !== "") : Brand.instructions.names()
    })

    // Every name is looked for in our own config directory. A name whose owner
    // keeps user level guidance elsewhere is looked for there as well, so a
    // global CLAUDE.md is found where Claude Code actually writes it.
    const globalPaths = (names: readonly string[]) =>
      names.flatMap((name) => {
        const elsewhere = Brand.instructions.globalDirs[name]
        return [join(global.config, name), ...(elsewhere ? [join(global.home, elsewhere, name)] : [])]
      })

    const observe = Effect.fn("InstructionContext.observe")(function* () {
      const names = yield* targets()
      const start = yield* fs.resolve(location.directory)
      const stop = yield* fs.resolve(location.project.directory)
      const fromProject = relative(stop, start)
      const insideProject =
        fromProject === "" || (fromProject !== ".." && !fromProject.startsWith(`..${sep}`) && !isAbsolute(fromProject))
      const discovered = new Set(
        yield* Effect.forEach(
          Flag.OPENCODE_DISABLE_PROJECT_CONFIG || !insideProject
            ? []
            : yield* fs.up({
                targets: names,
                start,
                stop,
              }),
          fs.resolve,
        ),
      )
      // fs.up finishes one directory before climbing to its parent and keeps
      // the target order inside each, so a directory's AGENTS.md is listed
      // ahead of its CLAUDE.md and the existing nearest-first order over the
      // walk is untouched. Resolving to real paths before deduping is what
      // keeps a repository where one name is a symlink to the other from
      // loading the same text twice.
      const paths = Array.dedupe([...(yield* Effect.forEach(globalPaths(names), fs.resolve)), ...discovered])
      const files = yield* Effect.forEach(
        paths,
        (path) =>
          fs
            .readFileStringSafe(path)
            .pipe(
              Effect.map((content) =>
                content === undefined ? undefined : new File({ path: AbsolutePath.make(path), content }),
              ),
            ),
        { concurrency: "unbounded" },
      )
      if (files.some((file, index) => file === undefined && discovered.has(paths[index])))
        return SystemContext.unavailable
      return files.filter((file): file is File => file !== undefined)
    })

    yield* registry.register({
      key,
      load: observe().pipe(
        Effect.map((files) =>
          files === SystemContext.unavailable
            ? source(files)
            : files.length === 0
              ? SystemContext.empty
              : source(files),
        ),
        Effect.catch(() => Effect.succeed(source(SystemContext.unavailable))),
        Effect.catchDefect(() => Effect.succeed(source(SystemContext.unavailable))),
      ),
    })
  }),
)

export const node = makeLocationNode({
  name: "instruction-context",
  layer,
  deps: [FSUtil.node, Global.node, Location.node, SystemContextRegistry.node, Config.node],
})

/** For contexts with no authored configuration; the brand default names are used. */
export const nodeWithoutConfig = makeLocationNode({
  name: "instruction-context",
  layer,
  deps: [FSUtil.node, Global.node, Location.node, SystemContextRegistry.node],
})

function render(files: ReadonlyArray<File>) {
  return files.map((file) => `Instructions from: ${file.path}\n${file.content}`).join("\n\n")
}
