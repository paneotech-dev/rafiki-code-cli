// Replays a recorded session (the JSON of `rafikicode export`) under two
// context policies and prints the prompt size of every request: what the
// session sent as recorded, then what it would have sent with the policy of
// 0.1.17-rc.2 (compaction at 150000 tokens, old tool output pruned between
// turns only) and with the policy of 0.1.17-rc.3 (compaction at 100000 on
// fast and pro and 80000 on max, pruning inside a turn as well). The
// "compact" row is the new compaction point alone, without in-turn pruning.
//
//   bun run script/prompt-size-replay.ts <export.json>... [--tier rafiki-max] [--summary 4000] [--json]
//
// The model: request i sent P(i) prompt tokens as recorded (input, cache
// reads and cache writes). Pruned tool output saves its estimated tokens less
// the marker's. A compaction before request c replaces everything before it
// with the first request's prefix (system text, tools, first message) plus a
// summary of --summary tokens, so a later request sends
// P(0) + summary + (P(i) - P(c)). Compaction happens before a request when the
// previous request's prompt plus its output reached the point, as the
// session's overflow check does. It is an estimate: a real summary and the
// model's later steps would differ.
import fs from "fs"
import * as Prune from "../src/rafiki/prune"
import { Token } from "../src/util/token"

type Msg = { info: any; parts: any[] }
type Policy = { name: string; point: number; inTurn: boolean }

const args = process.argv.slice(2)
const flag = (name: string) => {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}
const files = args.filter((arg, index) => !arg.startsWith("--") && !args[index - 1]?.startsWith("--"))
const summaryTokens = Number(flag("--summary") ?? 4000)
const json = args.includes("--json")

const promptOf = (info: any) => {
  const t = info.tokens ?? {}
  return (t.input ?? 0) + (t.cache?.read ?? 0) + (t.cache?.write ?? 0)
}
const outputOf = (info: any) => (info.tokens?.output ?? 0) + (info.tokens?.reasoning ?? 0)

function replay(messages: Msg[], policy: Policy) {
  const msgs: Msg[] = structuredClone(messages)
  const requests = msgs.map((msg, index) => ({ msg, index })).filter((item) => item.msg.info.role === "assistant" && promptOf(item.msg.info) > 0)
  const first = requests[0] ? promptOf(requests[0].msg.info) : 0
  const saved = new Map<string, { index: number; tokens: number }>()
  let compactedAt: number | undefined // message index of the request after the compaction
  let compactedPrompt = 0
  let compactions = 0
  let previous: number | undefined
  const sizes: number[] = []
  for (const [n, item] of requests.entries()) {
    const recorded = promptOf(item.msg.info)
    // Compaction before this request when the previous one reached the point.
    if (previous !== undefined && previous >= policy.point) {
      compactedAt = item.index
      compactedPrompt = recorded
      compactions++
    }
    // Pruning: between turns (the request opens a turn) or, in turn mode, before every request.
    const opensTurn = msgs[item.index - 1]?.info.role === "user"
    if (opensTurn || policy.inTurn) {
      const visible = msgs.slice(compactedAt ?? 0, item.index)
      const found = Prune.select(visible as any, {
        from: Math.floor(policy.point * Prune.FROM_SHARE),
        inTurn: policy.inTurn && !opensTurn,
      })
      for (const part of found.parts as any[]) {
        part.state.time.compacted = 1
        const tokens = Token.estimate(part.state.output) - Token.estimate(Prune.marker(part))
        saved.set(part.id, { index: msgs.findIndex((msg) => msg.parts.includes(part)), tokens })
      }
    }
    const savedNow = [...saved.values()]
      .filter((entry) => entry.index < item.index && entry.index >= (compactedAt ?? 0))
      .reduce((sum, entry) => sum + entry.tokens, 0)
    const size = Math.max(0, (compactedAt === undefined ? recorded : first + summaryTokens + (recorded - compactedPrompt)) - savedNow)
    sizes.push(size)
    // What the overflow check sees after this request: its prompt and output, written back for the next prune.
    item.msg.info.tokens = { ...item.msg.info.tokens, input: size, cache: { read: 0, write: 0 }, total: size + outputOf(item.msg.info) }
    previous = size + outputOf(item.msg.info)
    void n
  }
  return { sizes, compactions }
}

function stats(sizes: number[]) {
  const sorted = [...sizes].sort((a, b) => a - b)
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0
  const total = sizes.reduce((sum, value) => sum + value, 0)
  return { requests: sizes.length, mean: Math.round(total / Math.max(1, sizes.length)), p50: at(0.5), p95: at(0.95), max: sorted.at(-1) ?? 0, total }
}

const rows: any[] = []
for (const file of files) {
  const data = JSON.parse(fs.readFileSync(file, "utf8"))
  const messages: Msg[] = data.messages
  const tier = flag("--tier") ?? messages.findLast((msg) => msg.info.role === "assistant")?.info.modelID ?? "rafiki-fast"
  const point = tier === "rafiki-max" ? 80_000 : 100_000
  const recorded = messages.filter((msg) => msg.info.role === "assistant" && promptOf(msg.info) > 0).map((msg) => promptOf(msg.info))
  const before = replay(messages, { name: "rc.2", point: 150_000, inTurn: false })
  const compactOnly = replay(messages, { name: "rc.3 compaction only", point, inTurn: false })
  const after = replay(messages, { name: "rc.3", point, inTurn: true })
  rows.push({
    file,
    tier,
    recorded: stats(recorded),
    before: { ...stats(before.sizes), compactions: before.compactions },
    compact: { ...stats(compactOnly.sizes), compactions: compactOnly.compactions },
    after: { ...stats(after.sizes), compactions: after.compactions },
  })
}

if (json) console.log(JSON.stringify(rows, null, 2))
else
  for (const row of rows) {
    console.log(row.file, `(${row.tier})`)
    for (const key of ["recorded", "before", "compact", "after"]) {
      const s = row[key]
      console.log(
        `  ${key.padEnd(8)} requests ${s.requests}  mean ${s.mean}  p50 ${s.p50}  p95 ${s.p95}  max ${s.max}  total ${s.total}${s.compactions !== undefined ? `  compactions ${s.compactions}` : ""}`,
      )
    }
  }
