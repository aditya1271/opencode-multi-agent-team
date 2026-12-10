import path from "node:path"

/** One unit of parallel work: a worker owns `files` exclusively while it runs. */
export interface GraphTask {
  id: string
  title: string
  goal: string
  /** Files or folders the worker may edit: exact paths, folders (`src/a/`), or globs (`src/a/**`, `*.md`), relative to the project. */
  files: string[]
  deps: string[]
  /** Tasks of a milestone are verified together; later milestones wait for the verification. */
  milestone: string
  acceptance: string
}

export interface GraphMilestone {
  id: string
  title: string
  /** What the Critic checks for this milestone. */
  verify: string
}

export interface Graph {
  summary: string
  tasks: GraphTask[]
  milestones: GraphMilestone[]
}

export type Status = "pending" | "running" | "done" | "failed" | "blocked"

const WILD = /[*?]/

/** Names the board gives to others: a task or milestone can't use them. */
export const RESERVED = ["all", "team", "orchestrator", "critic", "challenger", "auditor", "sentinel", "user"]

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "")

/** Project-relative POSIX path without leading ./ ; undefined when it points outside the project. */
export function normalizePath(p: string, root: string): string | undefined {
  let s = p.trim().replace(/\\/g, "/")
  if (!s) return undefined
  if (path.isAbsolute(s)) {
    const rel = path.relative(root, s).replace(/\\/g, "/")
    if (rel.startsWith("..") || path.isAbsolute(rel)) return undefined
    s = rel
  }
  s = path.posix.normalize(s)
  if (s === ".." || s.startsWith("../")) return undefined
  if (s === ".") return ""
  return s.replace(/^\.\//, "")
}

const escapeRe = (s: string) => s.replace(/[.+^${}()|[\]\\]/g, "\\$&")

function globRegex(pattern: string): RegExp {
  let out = ""
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]
    if (c === "*" && pattern[i + 1] === "*") {
      i++
      if (pattern[i + 1] === "/") {
        i++
        out += "(?:.*/)?"
      } else out += ".*"
    } else if (c === "*") out += "[^/]*"
    else if (c === "?") out += "[^/]"
    else out += escapeRe(c)
  }
  return new RegExp(`^${out}$`)
}

/** Does a file (project-relative) fall under an ownership pattern? A path without wildcards owns itself and everything below it. */
export function ownedBy(pattern: string, file: string): boolean {
  const p = pattern.replace(/\/+$/, "")
  if (p === "") return true
  if (!WILD.test(p)) return file === p || file.startsWith(p + "/")
  if (globRegex(p).test(file)) return true
  // `src/a/**` style folder globs also own the folder's own entries through the regex above; a bare `dir/*` doesn't own deeper levels.
  return false
}

export const ownsFile = (patterns: string[], file: string) => patterns.some((p) => ownedBy(p, file))

const pathPrefix = (a: string, b: string) => a === "" || a === b || b.startsWith(a + "/")

function literalPrefix(p: string): string {
  const s = p.replace(/\/+$/, "")
  if (!WILD.test(s)) return s
  const head = s.slice(0, s.search(WILD))
  const cut = head.lastIndexOf("/")
  return cut < 0 ? "" : head.slice(0, cut)
}

const suffixOf = (p: string) => {
  const i = Math.max(p.lastIndexOf("*"), p.lastIndexOf("?"))
  return i < 0 ? "" : p.slice(i + 1)
}

/** Conservative: true when two patterns can match the same file. */
export function patternsOverlap(a: string, b: string): boolean {
  const pa = a.replace(/\/+$/, "")
  const pb = b.replace(/\/+$/, "")
  const wa = WILD.test(pa)
  const wb = WILD.test(pb)
  if (!wa && !wb) return pathPrefix(pa, pb) || pathPrefix(pb, pa)
  if (!wa) return ownedBy(pb, pa) || pathPrefix(pa, literalPrefix(pb))
  if (!wb) return ownedBy(pa, pb) || pathPrefix(pb, literalPrefix(pa))
  const sa = suffixOf(pa)
  const sb = suffixOf(pb)
  if (sa && sb && !sa.endsWith(sb) && !sb.endsWith(sa) && /\.[A-Za-z0-9]+$/.test(sa) && /\.[A-Za-z0-9]+$/.test(sb)) return false
  const la = literalPrefix(pa)
  const lb = literalPrefix(pb)
  return pathPrefix(la, lb) || pathPrefix(lb, la)
}

export const setsOverlap = (a: string[], b: string[]) => a.some((x) => b.some((y) => patternsOverlap(x, y)))

/** Pulls the JSON object out of a report body (fenced or bare). */
export function extractJson(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/)
  const body = fenced ? fenced[1] : text
  const start = body.indexOf("{")
  const end = body.lastIndexOf("}")
  if (start < 0 || end <= start) throw new Error("no JSON object found")
  return JSON.parse(body.slice(start, end + 1))
}

/** Transitive dependencies of a task. */
function ancestors(graph: Graph, id: string, seen = new Set<string>()): Set<string> {
  const task = graph.tasks.find((t) => t.id === id)
  for (const d of task?.deps ?? []) if (!seen.has(d)) (seen.add(d), ancestors(graph, d, seen))
  return seen
}

export interface Parsed {
  graph?: Graph
  errors: string[]
}

/** Parses and validates the Orchestrator's graph. Every error is a sentence the Orchestrator can act on. */
export function parseGraph(text: string, root: string, limits: { maxTasks: number; known?: Record<string, string> }): Parsed {
  const known = limits.known ?? {}
  let raw: unknown
  try {
    raw = extractJson(text)
  } catch (e) {
    return { errors: [`content must be one JSON object (${(e as Error).message}).`] }
  }
  const o = (raw ?? {}) as Record<string, unknown>
  const errors: string[] = []
  const rawTasks = Array.isArray(o.tasks) ? (o.tasks as Record<string, unknown>[]) : []
  if (!rawTasks.length) return { errors: ['"tasks" must be a non-empty array.'] }
  if (rawTasks.length > limits.maxTasks) errors.push(`${rawTasks.length} tasks; at most ${limits.maxTasks}. Merge small tasks.`)

  const tasks: GraphTask[] = rawTasks.map((t, i) => {
    const id = str(t.id) || `t${i + 1}`
    const files: string[] = []
    for (const f of Array.isArray(t.files) ? t.files : []) {
      const n = typeof f === "string" ? normalizePath(f, root) : undefined
      if (n === undefined) errors.push(`task ${id}: file "${String(f)}" is outside the project; use project-relative paths.`)
      else if (n === "") errors.push(`task ${id}: "." would own the whole project; list the files or folders the task changes.`)
      else files.push(n)
    }
    return {
      id,
      title: str(t.title) || id,
      goal: str(t.goal),
      files,
      deps: (Array.isArray(t.deps) ? t.deps : []).map(str).filter(Boolean),
      milestone: str(t.milestone) || "main",
      acceptance: str(t.acceptance),
    }
  })

  const ids = new Set<string>()
  for (const t of tasks) {
    if (RESERVED.includes(t.id) || t.id in known) errors.push(`task id "${t.id}" is taken (reserved board name or a task that stays); pick another.`)
    if (!/^[A-Za-z0-9_-]+$/.test(t.id)) errors.push(`task id "${t.id}": use letters, digits, - and _ only.`)
    if (ids.has(t.id)) errors.push(`duplicate task id ${t.id}.`)
    ids.add(t.id)
    if (!t.goal) errors.push(`task ${t.id}: goal is empty.`)
    if (!t.acceptance) errors.push(`task ${t.id}: acceptance is empty (how will a reviewer know it is done?).`)
    if (!t.files.length) errors.push(`task ${t.id}: files is empty; a worker needs the files or folders it owns.`)
  }
  for (const t of tasks) for (const d of t.deps) if (!ids.has(d) && !(d in known)) errors.push(`task ${t.id}: dependency ${d} doesn't exist.`)
  if (errors.length) return { errors }

  const graph: Graph = { summary: str(o.summary), tasks, milestones: [] }
  for (const t of tasks) if (ancestors(graph, t.id).has(t.id)) errors.push(`task ${t.id} depends on itself through a cycle.`)
  if (errors.length) return { errors }

  // Tasks that can run at the same time must own different files.
  for (let i = 0; i < tasks.length; i++)
    for (let j = i + 1; j < tasks.length; j++) {
      const a = tasks[i]
      const b = tasks[j]
      if (ancestors(graph, a.id).has(b.id) || ancestors(graph, b.id).has(a.id)) continue
      if (setsOverlap(a.files, b.files))
        errors.push(`tasks ${a.id} and ${b.id} can run at the same time but their files overlap (${a.files.join(", ")} vs ${b.files.join(", ")}). Give them separate files, split by file, or make one depend on the other.`)
    }

  const declared = new Map<string, GraphMilestone>()
  for (const m of Array.isArray(o.milestones) ? (o.milestones as Record<string, unknown>[]) : []) {
    const id = str(m.id)
    if (id) declared.set(id, { id, title: str(m.title) || id, verify: str(m.verify) })
  }
  for (const t of tasks) if (!declared.has(t.milestone)) declared.set(t.milestone, { id: t.milestone, title: t.milestone, verify: "" })
  graph.milestones = [...declared.values()].filter((m) => tasks.some((t) => t.milestone === m.id))
  for (const m of graph.milestones) {
    if (ids.has(m.id) || RESERVED.includes(m.id)) errors.push(`milestone id "${m.id}" is also a task id or a reserved board name; milestones are @mentioned as groups.`)
  }
  if (errors.length) return { errors }

  // A milestone waits for the verification of the milestones it depends on: those links may not form a cycle.
  const edges = new Map<string, Set<string>>()
  const byId = new Map(tasks.map((t) => [t.id, t]))
  for (const t of tasks)
    for (const d of t.deps) {
      const dm = byId.get(d)?.milestone ?? known[d]
      if (dm !== t.milestone) (edges.get(t.milestone) ?? edges.set(t.milestone, new Set()).get(t.milestone)!).add(dm)
    }
  const visiting = new Set<string>()
  const finished = new Set<string>()
  const visit = (m: string): boolean => {
    if (finished.has(m)) return false
    if (visiting.has(m)) return true
    visiting.add(m)
    for (const n of edges.get(m) ?? []) if (visit(n)) return true
    visiting.delete(m)
    finished.add(m)
    return false
  }
  for (const m of graph.milestones) if (visit(m.id)) errors.push(`milestone ${m.id} is part of a cycle: tasks of milestones wait for each other. Reassign the milestones.`)
  return errors.length ? { errors } : { graph, errors: [] }
}

export interface Progress {
  tasks: Record<string, { status: Status }>
  milestones: Record<string, { verified: boolean; failed?: boolean }>
}

/** Tasks that can start now: dependencies done, and the milestones they cross verified. */
export function readyTasks(graph: Graph, progress: Progress): GraphTask[] {
  const byId = new Map(graph.tasks.map((t) => [t.id, t]))
  return graph.tasks.filter((t) => {
    if (progress.tasks[t.id]?.status !== "pending") return false
    return t.deps.every((d) => {
      if (progress.tasks[d]?.status !== "done") return false
      const dm = byId.get(d)!.milestone
      return dm === t.milestone || !!progress.milestones[dm]?.verified
    })
  })
}

/** Pending tasks that can never run because a dependency failed or was blocked. */
export function stuckTasks(graph: Graph, progress: Progress): string[] {
  const byId = new Map(graph.tasks.map((t) => [t.id, t]))
  const dead = new Set(graph.tasks.filter((t) => ["failed", "blocked"].includes(progress.tasks[t.id]?.status)).map((t) => t.id))
  const out: string[] = []
  let changed = true
  while (changed) {
    changed = false
    for (const t of graph.tasks) {
      if (dead.has(t.id) || progress.tasks[t.id]?.status !== "pending") continue
      const down = t.deps.some((d) => dead.has(d) || progress.milestones[byId.get(d)!.milestone]?.failed)
      if (down) {
        dead.add(t.id)
        out.push(t.id)
        changed = true
      }
    }
  }
  return out
}

/** Longest chain of dependent tasks; with unlimited workers the run takes about this many task durations. */
export function criticalPath(graph: Graph): number {
  const depth = new Map<string, number>()
  const byId = new Map(graph.tasks.map((t) => [t.id, t]))
  const d = (id: string): number => {
    const known = depth.get(id)
    if (known) return known
    const v = 1 + Math.max(0, ...byId.get(id)!.deps.map(d))
    depth.set(id, v)
    return v
  }
  return Math.max(0, ...graph.tasks.map((t) => d(t.id)))
}
