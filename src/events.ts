import { appendFileSync, existsSync, readFileSync } from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"

const last = new Map<string, { n: number; hash: string }>()

const hashOf = (prev: string, n: number, time: number, type: string, data: unknown) =>
  createHash("sha256").update(`${prev}|${n}|${time}|${type}|${JSON.stringify(data)}`).digest("hex")

const fileOf = (dir: string) => path.join(dir, "events.jsonl")

function tail(dir: string): { n: number; hash: string } {
  const cached = last.get(dir)
  if (cached) return cached
  let state = { n: 0, hash: "" }
  const file = fileOf(dir)
  if (existsSync(file)) {
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean)
    const e = lines.length ? (JSON.parse(lines[lines.length - 1]) as { n: number; hash: string }) : undefined
    if (e) state = { n: e.n, hash: e.hash }
  }
  last.set(dir, state)
  return state
}

/** Append-only run history: every line carries the hash of the line before it, so an edit anywhere breaks the chain. */
export function appendEvent(dir: string, type: string, data: unknown = {}): void {
  const prev = tail(dir)
  const n = prev.n + 1
  const time = Date.now()
  const hash = hashOf(prev.hash, n, time, type, data)
  try {
    appendFileSync(fileOf(dir), JSON.stringify({ n, time, type, data, prev: prev.hash, hash }) + "\n")
    last.set(dir, { n, hash })
  } catch {}
}

export function verifyChain(dir: string): { ok: boolean; count: number; badAt?: number } {
  const file = fileOf(dir)
  if (!existsSync(file)) return { ok: true, count: 0 }
  let prev = ""
  let count = 0
  for (const line of readFileSync(file, "utf8").split("\n").filter(Boolean)) {
    count++
    try {
      const e = JSON.parse(line) as { n: number; time: number; type: string; data: unknown; prev: string; hash: string }
      if (e.prev !== prev || e.n !== count || e.hash !== hashOf(prev, e.n, e.time, e.type, e.data)) return { ok: false, count, badAt: count }
      prev = e.hash
    } catch {
      return { ok: false, count, badAt: count }
    }
  }
  return { ok: true, count }
}
