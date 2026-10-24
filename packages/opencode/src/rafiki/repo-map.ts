// The repository map in a session (core/brand/repo-map.ts builds it). The
// map goes in the stable system prefix, so it must not change while a turn
// runs: it is taken at the first request of a session and kept for every
// request of that turn. At the start of each later turn it is rebuilt (only
// the files that changed are read again), and the new map replaces the old
// one only when the code moved enough for the old one to mislead: a file it
// lists is gone, or more than a fifth of its lines differ. A small edit the
// agent made itself keeps the old map, and the prompt cache with it. After a
// compaction, which rebuilds the prefix anyway, the map is taken again.
import fs from "fs"
import path from "path"
import { Brand } from "@opencode-ai/core/brand/brand"
import { Flag } from "@opencode-ai/core/flag/flag"
import * as Memory from "@opencode-ai/core/brand/memory"
import * as RepoMap from "@opencode-ai/core/brand/repo-map"

export { RepoMap }

export type Settings = RepoMap.Settings

export function enabled(settings: Settings | undefined, env: Record<string, string | undefined> = process.env) {
  return RepoMap.enabled(settings, env[Brand.env.repoMap])
}

interface Snapshot {
  turn: string
  root: string
  text: string
  lines: string[]
  paths: string[]
}

// Sessions alive in this process are few; the oldest snapshots go first past this many.
const KEEP = 200
const snapshots = new Map<string, Snapshot>()

// The share of changed lines past which a new turn gets the new map.
export const REPLACE_AT = 0.2

// True when a file the map lists was deleted or renamed.
function gone(previous: Snapshot) {
  return previous.paths.some((file) => !fs.existsSync(path.join(previous.root, file)))
}

// The map text for a session's system prompt, the same on every request of a turn. Empty when the map is off
// or the folder has no source files to map.
export function forSession(input: {
  sessionID: string
  // The user message the request answers: a new one is a new turn.
  turn: string
  directory: string
  worktree: string
  settings: Settings | undefined
  env?: Record<string, string | undefined>
}): string {
  // Nothing is read from the working tree when project files are not trusted.
  if (Flag.OPENCODE_DISABLE_PROJECT_CONFIG || !enabled(input.settings, input.env)) return ""
  const root = Memory.root(input.directory, input.worktree)
  const known = snapshots.get(input.sessionID)
  if (known && known.root === root && known.turn === input.turn) return known.text
  const next = safeBuild(root, input.settings)
  if (!next) return known?.text ?? ""
  if (known && known.root === root && !gone(known) && RepoMap.difference(known.lines, next.lines) <= REPLACE_AT) {
    known.turn = input.turn
    return known.text
  }
  snapshots.delete(input.sessionID)
  snapshots.set(input.sessionID, { turn: input.turn, root, text: next.text, lines: next.lines, paths: next.paths })
  while (snapshots.size > KEEP) snapshots.delete(snapshots.keys().next().value!)
  return next.text
}

function safeBuild(root: string, settings: Settings | undefined) {
  try {
    return RepoMap.build(root, settings)
  } catch {
    return undefined
  }
}

// Forgets a session's map, so its next request takes it again (after compaction).
export function refresh(sessionID: string) {
  snapshots.delete(sessionID)
}
