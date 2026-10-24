// The repository map in a session (core/brand/repo-map.ts builds it). The
// map goes in the stable system prefix, next to the project instructions and
// the memory, and follows the same rule: it is taken at the first request of
// a session and every later request sends the same bytes, so a file the agent
// writes never breaks the prompt cache. After a compaction, which rebuilds
// the prefix anyway, it is taken again; that rebuild reads only the files
// that changed since (the parse of the others is kept in memory).
import { Brand } from "@opencode-ai/core/brand/brand"
import { Flag } from "@opencode-ai/core/flag/flag"
import * as Memory from "@opencode-ai/core/brand/memory"
import * as RepoMap from "@opencode-ai/core/brand/repo-map"

export { RepoMap }

export type Settings = RepoMap.Settings

export function enabled(settings: Settings | undefined, env: Record<string, string | undefined> = process.env) {
  return RepoMap.enabled(settings, env[Brand.env.repoMap])
}

// Sessions alive in this process are few; the oldest snapshots go first past this many.
const KEEP = 200
const snapshots = new Map<string, string>()

// The map text for a session's system prompt, the same on every request of the session. Empty when the map is
// off or the folder has no source files to map.
export function forSession(input: {
  sessionID: string
  directory: string
  worktree: string
  settings: Settings | undefined
  env?: Record<string, string | undefined>
}): string {
  // Nothing is read from the working tree when project files are not trusted.
  if (Flag.OPENCODE_DISABLE_PROJECT_CONFIG || !enabled(input.settings, input.env)) return ""
  const known = snapshots.get(input.sessionID)
  if (known !== undefined) return known
  const text = safeBuild(Memory.root(input.directory, input.worktree), input.settings)
  snapshots.set(input.sessionID, text)
  while (snapshots.size > KEEP) snapshots.delete(snapshots.keys().next().value!)
  return text
}

function safeBuild(root: string, settings: Settings | undefined) {
  try {
    return RepoMap.build(root, settings).text
  } catch {
    return ""
  }
}

// Forgets a session's map, so its next request takes it again (after compaction).
export function refresh(sessionID: string) {
  snapshots.delete(sessionID)
}
