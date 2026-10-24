// /map: shows the repository map a session sends with its system prompt
// (core/brand/repo-map.ts): one entry per listed file with the names it
// defines, most referenced first, searchable by typing. The first entry
// tells how large the map is and how to turn it off.
import * as Memory from "@opencode-ai/core/brand/memory"
import * as RepoMap from "@opencode-ai/core/brand/repo-map"
import type { TuiPlugin, TuiPluginApi } from "@opencode-ai/plugin/tui"
import type { BuiltinTuiPlugin } from "./builtins"

const id = "internal:rafiki-map"
export const COMMAND = "map.show"
const TITLE = "Repository map"
const ENV = "RAFIKICODE_REPO_MAP"

type Choice = { kind: "file"; line: string } | { kind: "about" }

function settings(api: Pick<TuiPluginApi, "state">) {
  return (api.state.config as { repo_map?: RepoMap.Settings } | undefined)?.repo_map
}

export function root(api: Pick<TuiPluginApi, "state">) {
  return Memory.root(api.state.path.directory, api.state.path.worktree)
}

export function isOn(api: Pick<TuiPluginApi, "state">, env: Record<string, string | undefined> = process.env) {
  return RepoMap.enabled(settings(api), env[ENV])
}

// The text of the "About" entry: what the map holds, its size, when it is sent, how to turn it off.
export function about(result: RepoMap.Result, on: boolean, folder: string) {
  return [
    `Folder: ${folder}`,
    result.files === 0
      ? "No TypeScript, JavaScript, PHP or Python files found here (dependency and build folders, and what .gitignore leaves out, are skipped)."
      : `${result.shown} of ${result.files} source files listed, about ${result.tokens.toLocaleString("en-US")} tokens (${result.level === "full" ? "full detail" : result.level === "names" ? "names only" : "coarse: folders first, the most used files"}).`,
    on
      ? "State: on. A session sends it with its first request and keeps it while a turn runs; between turns it is rebuilt from the changed files and replaced only when the code moved a lot, so the prompt cache holds."
      : "State: off.",
    "",
    'Turn it off with "repo_map": { "enabled": false } in rafikicode.json, or RAFIKICODE_REPO_MAP=0. "max_tokens" sets its largest size (default 5000).',
  ].join("\n")
}

export function show(api: TuiPluginApi) {
  const folder = root(api)
  const on = isOn(api)
  const result = RepoMap.build(folder, settings(api))
  const options = [
    {
      title: "About the map",
      value: { kind: "about" } as Choice,
      description: `${result.shown} of ${result.files} files, about ${result.tokens.toLocaleString("en-US")} tokens${on ? "" : ", off"}`,
    },
    ...result.lines.map((line) => {
      const cut = line.indexOf(": ")
      return {
        title: cut === -1 ? line : line.slice(0, cut),
        value: { kind: "file", line } as Choice,
        description: cut === -1 ? "" : line.slice(cut + 2),
      }
    }),
  ]
  api.ui.dialog.replace(() => (
    <api.ui.DialogSelect<Choice>
      title={on ? TITLE : `${TITLE} (off)`}
      options={options}
      onSelect={(option) => {
        const choice = option.value
        api.ui.dialog.replace(() => (
          <api.ui.DialogAlert
            title={TITLE}
            message={choice.kind === "about" ? about(result, on, folder) : choice.line.replace(": ", "\n\n")}
          />
        ))
      }}
    />
  ))
}

const tui: TuiPlugin = async (api) => {
  api.keymap.registerLayer({
    commands: [
      {
        name: COMMAND,
        title: "Map: show the repository map sent to the agent",
        category: "Project",
        namespace: "palette",
        slashName: "map",
        run() {
          show(api)
        },
      },
    ],
    bindings: [],
  })
}

const plugin: BuiltinTuiPlugin = {
  id,
  tui,
}

export default plugin
