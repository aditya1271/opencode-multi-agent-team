import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { Plugin } from "@opencode/plugin"
type Context = Plugin.Context
import { Board, formatPosts, mentionsIn } from "./board.ts"
import { expandHome, type Config, type Role } from "./config.ts"
import { appendEvent, verifyChain } from "./events.ts"
import { criticalPath, ownsFile, readyTasks, setsOverlap, stuckTasks, type Graph, type GraphMilestone, type GraphTask, type Progress, type Status } from "./graph.ts"
import type { TeamworkView } from "./rpc.ts"
import { runAgent, type RunResult } from "./run.ts"
import { taskId } from "./state.ts"
import { add, appendUsage, table, type AgentUsage } from "./usage.ts"

export type Integrity = "development" | "demo" | "benchmark"
const INTEGRITY: Integrity[] = ["development", "demo", "benchmark"]

type Phase = "planning" | "running" | "auditing" | "done" | "stuck" | "budget" | "stopped" | "failed"
const BUSY: Phase[] = ["planning", "running", "auditing"]
const BOARD_WAITS = 3

interface TaskRun {
  status: Status
  attempts: number
  /** Fix rounds sent back from a gate or the audit. */
  fixes: number
  session?: string
  summary?: string
  note?: string
  issues?: string[]
  files?: string[]
}

interface MilestoneRun {
  verified: boolean
  failed?: boolean
  rounds: number
  verdict?: string
}

export interface RunState {
  id: string
  title: string
  workspace: string
  managerSession: string
  brief: string
  integrity: Integrity
  phase: Phase
  note?: string
  graph?: Graph
  tasks: Record<string, TaskRun>
  milestones: Record<string, MilestoneRun>
  replans: number
  auditRounds: number
  audit?: string
  tokens: number
  usage: Partial<Record<Role, AgentUsage>>
  sessions: { orchestrator?: string }
  started: number
  ended?: number
}

interface News {
  text: string
  /** Wakes a waiting `status` call. */
  wake: boolean
}

interface Live {
  st: RunState
  dir: string
  board: Board
  abort: AbortController
  running: Map<string, Promise<void>>
  news: News[]
  watchers: Set<() => void>
  /** The last board post the Sentinel has seen. */
  seen: number
  active: boolean
  driver?: Promise<void>
  /** Set when every candidate model of a role's tier is down (the message names the tier and each failure): the run stops as stuck. */
  outage?: string
}

export interface TeamworkInput {
  action: string
  title?: string
  brief?: string
  integrity?: string
  text?: string
}

export const TEAMWORK_SCHEMA = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["start", "status", "say", "board", "resume", "stop"] },
    title: { type: "string", description: "start: a short title for the run." },
    brief: { type: "string", description: "start: the approved prompt artifact (objective, requirements with verification, acceptance criteria, constraints, verification commands)." },
    integrity: { type: "string", enum: INTEGRITY, description: "start: the integrity mode agreed with the user (default development)." },
    text: { type: "string", description: "say: the message for the team. @task or @milestone addresses one; no mention goes to everyone." },
  },
  required: ["action"],
}

export const TEAMWORK_DESCRIPTION = [
  "Runs a parallel team of workers on a big goal and reports back. Actions:",
  "- start: begin a run from the approved brief (title, brief, integrity). The team plans and works in the background.",
  "- status: wait for news (a task or milestone finished, a problem) and return a digest. Call it again after every digest until the run ends.",
  "- say: post a message to the team's board for the user (text, with @mentions).",
  "- board: show the latest board posts.",
  "- resume: continue a stuck, stopped or out-of-budget run (failed tasks are tried again).",
  "- stop: stop the run.",
].join("\n")

const cap = (text: string, n: number) => (text.length > n ? text.slice(0, n) + "…" : text)
const oneLine = (text: string) => cap(text.split("\n").find((l) => l.trim())?.trim() ?? "", 160)
const join = (...parts: string[]) => parts.filter(Boolean).join("\n")

/** Splits ISSUES items ("task: problem") by the task that owns them. */
export function issuesByTask(items: string[], ids: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>()
  for (const item of items) {
    const text = item.trim()
    const id = ids.find((i) => text.startsWith(i + ":"))
    if (!id) continue
    out.set(id, [...(out.get(id) ?? []), text.slice(id.length + 1).trim()])
  }
  return out
}

/** A re-plan keeps the finished tasks and takes the Orchestrator's new tasks for everything else. */
export function mergeGraph(old: Graph | undefined, progress: Progress, fresh: Graph): Graph {
  const keep = (old?.tasks ?? []).filter((t) => progress.tasks[t.id]?.status === "done")
  const tasks = [...keep, ...fresh.tasks]
  const milestones = new Map<string, GraphMilestone>()
  for (const m of old?.milestones ?? []) if (tasks.some((t) => t.milestone === m.id)) milestones.set(m.id, m)
  for (const m of fresh.milestones) milestones.set(m.id, m)
  return { summary: fresh.summary || old?.summary || "", tasks, milestones: [...milestones.values()] }
}

const progressOf = (st: RunState): Progress => ({ tasks: st.tasks, milestones: st.milestones })

const isOver = (phase: Phase) => !BUSY.includes(phase)

export class Teamwork {
  readonly dir: string
  private lives = new Map<string, Live>()
  /** Sessions with no stored run, and when that was found out. */
  private missed = new Map<string, number>()
  /** Called when a session's run changes (the sidebar refreshes). */
  onChange: (managerSession: string) => void = () => {}

  constructor(
    private ctx: Context,
    private config: Config,
    private log: (msg: string) => void,
  ) {
    this.dir = config.teamwork.dir ? expandHome(config.teamwork.dir) : path.join(expandHome(config.taskDir), "teamwork")
  }

  async handle(input: TeamworkInput, sessionID: string, signal: AbortSignal): Promise<string> {
    switch (input.action) {
      case "start":
        return this.start(sessionID, input)
      case "status":
        return this.status(sessionID, signal)
      case "say":
        return this.say(sessionID, input.text ?? "")
      case "board":
        return this.showBoard(sessionID)
      case "resume":
        return this.resume(sessionID)
      case "stop":
        return this.stop(sessionID)
      default:
        return 'action is "start", "status", "say", "board", "resume" or "stop".'
    }
  }

  // ---- storage ----

  private save(live: Live) {
    try {
      writeFileSync(path.join(live.dir, "run.json"), JSON.stringify(live.st, null, 2))
    } catch (e) {
      this.log(`teamwork ${live.st.id}: save failed: ${(e as Error).message}`)
    }
    this.onChange(live.st.managerSession)
  }

  private open(st: RunState, dir: string): Live {
    mkdirSync(path.join(dir, "scratch"), { recursive: true })
    const live: Live = {
      st,
      dir,
      board: new Board(path.join(dir, "board.jsonl")),
      abort: new AbortController(),
      running: new Map(),
      news: [],
      watchers: new Set(),
      seen: 0,
      active: false,
    }
    live.board.onPost = () => this.onChange(st.managerSession)
    this.lives.set(st.managerSession, live)
    return live
  }

  /** The run of this session: the live one, else the latest stored one (after a restart), not driven until `resume`. */
  private find(sessionID: string): Live | undefined {
    const live = this.lives.get(sessionID)
    if (live) return live
    if (!existsSync(this.dir)) return undefined
    const names = readdirSync(this.dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()
      .reverse()
    for (const name of names) {
      try {
        const st = JSON.parse(readFileSync(path.join(this.dir, name, "run.json"), "utf8")) as RunState
        if (st.managerSession === sessionID) return this.open(st, path.join(this.dir, name))
      } catch {}
    }
    return undefined
  }

  // ---- the actions of the Sentinel ----

  private start(sessionID: string, input: TeamworkInput): string {
    const current = this.find(sessionID)
    if (current && !isOver(current.st.phase) && current.active)
      return `A teamwork run is already active in this session: ${current.st.id} (${current.st.phase}). NEXT ACTION: call teamwork with action "status", or "stop" first.`
    const brief = input.brief?.trim()
    if (!brief) return 'start needs brief: the approved prompt artifact. NEXT ACTION: call teamwork with action "start", a title, the brief and the integrity mode.'
    const integrity = INTEGRITY.includes(input.integrity as Integrity) ? (input.integrity as Integrity) : "development"
    const id = taskId(input.title?.trim() || brief)
    const dir = path.join(this.dir, id)
    const st: RunState = {
      id,
      title: input.title?.trim() || oneLine(brief),
      workspace: this.ctx.location.directory,
      managerSession: sessionID,
      brief,
      integrity,
      phase: "planning",
      tasks: {},
      milestones: {},
      replans: 0,
      auditRounds: 0,
      tokens: 0,
      usage: {},
      sessions: {},
      started: Date.now(),
    }
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, "brief.md"), brief + "\n")
    const live = this.open(st, dir)
    appendEvent(dir, "start", { id, title: st.title, integrity, workspace: st.workspace })
    this.log(`teamwork ${id}: start (${integrity})`)
    this.save(live)
    this.launch(live)
    return join(
      `Teamwork run ${id} started (${integrity} integrity). The Orchestrator is planning; workers start when the plan is accepted. Files: ${dir}`,
      'NEXT ACTION: tell the user the run started, then call teamwork with action "status".',
    )
  }

  private launch(live: Live) {
    live.active = true
    live.driver = this.drive(live).finally(() => {
      live.active = false
      this.wake(live)
    })
  }

  private async status(sessionID: string, signal: AbortSignal): Promise<string> {
    const live = this.find(sessionID)
    if (!live) return 'No teamwork run in this session. NEXT ACTION: scope the goal with the user, then call teamwork with action "start".'
    if (live.active && !live.news.some((n) => n.wake)) {
      await this.waitNews(live, this.config.teamwork.waitMinutes * 60_000, signal)
      // Tasks that finish together are reported together.
      if (live.active && !signal.aborted) await new Promise((r) => setTimeout(r, 1500))
    }
    return this.digest(live)
  }

  private waitNews(live: Live, ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        live.watchers.delete(check)
        signal.removeEventListener("abort", done)
        resolve()
      }
      const check = () => {
        if (!live.active || live.news.some((n) => n.wake)) done()
      }
      const timer = setTimeout(done, ms)
      live.watchers.add(check)
      signal.addEventListener("abort", done)
      if (signal.aborted) done()
    })
  }

  private say(sessionID: string, text: string): string {
    const live = this.find(sessionID)
    if (!live) return "No teamwork run in this session."
    if (!text.trim()) return "say needs text: the message for the team, with @mentions of who must see it."
    const post = live.board.post("user", text, mentionsIn(text).length ? [] : ["all"])
    appendEvent(live.dir, "user_post", { n: post.n, to: post.to })
    const stalled = !live.active && !isOver(live.st.phase) ? " The run isn't active (plugin restarted): the hint is kept for resume." : ""
    return `Posted #${post.n}: ${post.to.map((r) => "@" + r).join(" ")} will see it. ${live.active ? "Workers read it at their next step." : "Nobody is running now; it is read when work starts."}${stalled}\nNEXT ACTION: continue with ${live.active ? '"status"' : 'the user, or "resume" if they want the team to go on'}.`
  }

  private showBoard(sessionID: string): string {
    const live = this.find(sessionID)
    if (!live) return "No teamwork run in this session."
    const posts = live.board.recent(25)
    return posts.length ? formatPosts(posts) : "The board is empty."
  }

  private async resume(sessionID: string): Promise<string> {
    const live = this.find(sessionID)
    if (!live) return "No teamwork run in this session."
    const st = live.st
    if (live.active) return `The run is already working (${st.phase}). NEXT ACTION: call teamwork with action "status".`
    if (st.phase === "done") return "The run is finished. NEXT ACTION: report the result to the user."
    for (const rec of Object.values(st.tasks)) {
      if (rec.status === "failed" || rec.status === "blocked" || rec.status === "running") {
        rec.status = "pending"
        rec.attempts = 0
      }
    }
    for (const ms of Object.values(st.milestones)) {
      if (ms.failed) {
        ms.failed = false
        ms.rounds = 0
      }
    }
    st.replans = 0
    st.phase = st.graph ? "running" : "planning"
    st.note = undefined
    st.ended = undefined
    live.abort = new AbortController()
    live.running = new Map()
    live.outage = undefined
    appendEvent(live.dir, "resume", {})
    this.save(live)
    this.launch(live)
    return join(`Run ${st.id} resumed.`, 'NEXT ACTION: tell the user, then call teamwork with action "status".')
  }

  private async stop(sessionID: string): Promise<string> {
    const live = this.find(sessionID)
    if (!live) return "No teamwork run in this session."
    if (live.active) {
      live.abort.abort()
      await Promise.race([live.driver, new Promise((r) => setTimeout(r, 20_000))])
    }
    if (!isOver(live.st.phase)) {
      live.st.phase = "stopped"
      this.finishFiles(live)
    }
    this.save(live)
    return join(`Run ${live.st.id} stopped.`, this.render(live), 'NEXT ACTION: tell the user. "resume" continues it later.')
  }

  // ---- the digest ----

  private render(live: Live): string {
    const st = live.st
    const lines: string[] = []
    for (const t of st.graph?.tasks ?? []) {
      const rec = st.tasks[t.id]
      const tries = rec.attempts > 1 ? `, attempt ${rec.attempts}` : ""
      const fix = rec.fixes ? `, fix round ${rec.fixes}` : ""
      lines.push(`- ${t.id} [${rec.status}${tries}${fix}] ${t.title}${rec.status === "failed" || rec.status === "blocked" ? `: ${oneLine(rec.note ?? "")}` : ""}`)
    }
    const ms = (st.graph?.milestones ?? []).map((m) => {
      const r = st.milestones[m.id]
      return `- ${m.id}: ${r.verified ? "verified" : r.failed ? "FAILED" : "open"}${r.rounds ? ` (fix rounds ${r.rounds})` : ""}`
    })
    return join(lines.length ? "Tasks:\n" + lines.join("\n") : "", ms.length ? "Milestones:\n" + ms.join("\n") : "")
  }

  private digest(live: Live): string {
    const st = live.st
    const news = live.news.splice(0)
    const posts = live.board.posts.filter((p) => p.n > live.seen && p.from !== "team").slice(-15)
    live.seen = live.board.posts.length
    const running = [...live.running.keys()]
    const inactive = !live.active && !isOver(st.phase)
    const head = `Teamwork run ${st.id}: ${st.title}\nPhase: ${inactive ? `${st.phase} (not active: the plugin restarted)` : st.phase}${st.note ? ` (${st.note})` : ""}. Working now: ${running.length ? running.join(", ") : "nobody"}. Tokens used: ${st.tokens}${this.config.teamwork.maxTokens ? ` of ${this.config.teamwork.maxTokens}` : ""}.`
    const next = (() => {
      if (inactive) return 'NEXT ACTION: tell the user the run stopped when the plugin restarted, and call teamwork with action "resume" if they want to go on.'
      switch (st.phase) {
        case "planning":
        case "running":
        case "auditing":
          return 'NEXT ACTION: tell the user in 2-4 lines what changed, then call teamwork with action "status" again.'
        case "done":
          return `NEXT ACTION: the run is done; do not call status again. Report to the user: what was built, what was verified and how, the audit result, open issues. The full record: ${path.join(live.dir, "summary.md")}`
        default:
          return `NEXT ACTION: explain to the user why the run stopped (${st.phase}) in plain words. Options: "resume" (failed tasks are tried again; use "say" first to give a hint), or "stop"/leave it. Record: ${path.join(live.dir, "summary.md")}`
      }
    })()
    return join(
      head,
      this.render(live),
      news.length ? "News:\n" + news.map((n) => `- ${n.text}`).join("\n") : "",
      posts.length ? "Board:\n" + formatPosts(posts) : "",
      next,
    )
  }

  private news(live: Live, text: string, wake = true) {
    live.news.push({ text, wake })
    appendEvent(live.dir, "news", { text })
    this.wake(live)
  }

  private wake(live: Live) {
    for (const check of [...live.watchers]) check()
  }

  // ---- the engine ----

  private overBudget(st: RunState) {
    const max = this.config.teamwork.maxTokens
    return max > 0 && st.tokens >= max
  }

  private account(live: Live, role: Role, res: RunResult) {
    add(live.st.usage, role, res.usage)
    live.st.tokens += res.usage.input + res.usage.output
  }

  private async drive(live: Live) {
    const st = live.st
    try {
      if (!st.graph && !(await this.plan(live, false))) return await this.settle(live)
      st.phase = "running"
      this.save(live)
      while (!live.abort.signal.aborted) {
        this.schedule(live)
        if (live.running.size) {
          await Promise.race(live.running.values())
          continue
        }
        if ((await this.idle(live)) === "end") break
      }
    } catch (e) {
      this.log(`teamwork ${st.id}: engine error: ${(e as Error).stack ?? String(e)}`)
      st.phase = "failed"
      st.note = `internal error: ${(e as Error).message}`
      this.news(live, st.note)
    }
    await this.settle(live)
  }

  private spawn(live: Live, key: string, fn: () => Promise<void>, onError: (e: Error) => void) {
    const p = fn()
      .catch((e: Error) => {
        this.log(`teamwork ${live.st.id}: ${key} error: ${e.stack ?? e.message}`)
        onError(e)
      })
      .finally(() => {
        live.running.delete(key)
      })
    live.running.set(key, p)
  }

  /** Starts gates and ready tasks, up to the number of workers that may run at once. */
  private schedule(live: Live) {
    const st = live.st
    const graph = st.graph!
    if (live.abort.signal.aborted || this.overBudget(st)) return
    if (live.outage) return
    const max = this.config.teamwork.maxParallel
    const busyFiles = () => [...live.running.keys()].flatMap((k) => graph.tasks.find((t) => t.id === k)?.files ?? [])
    for (const m of graph.milestones) {
      if (live.running.size >= max) return
      const ms = st.milestones[m.id]
      if (ms.verified || ms.failed || live.running.has(`gate:${m.id}`)) continue
      if (!graph.tasks.filter((t) => t.milestone === m.id).every((t) => st.tasks[t.id].status === "done")) continue
      this.spawn(
        live,
        `gate:${m.id}`,
        () => this.gate(live, m),
        (e) => {
          ms.failed = true
          ms.verdict = `gate error: ${e.message}`
          this.news(live, `milestone ${m.id}: ${ms.verdict}`)
        },
      )
    }
    for (const t of readyTasks(graph, progressOf(st))) {
      if (live.running.size >= max) return
      if (setsOverlap(t.files, busyFiles())) continue
      this.spawn(
        live,
        t.id,
        () => this.work(live, t),
        (e) => {
          st.tasks[t.id].status = "failed"
          st.tasks[t.id].note = `internal error: ${e.message}`
          this.news(live, `${t.id} failed: ${e.message}`)
        },
      )
    }
  }

  /** Nothing is running: finish, audit, re-plan or give up. */
  private async idle(live: Live): Promise<"continue" | "end"> {
    const st = live.st
    const graph = st.graph!
    if (this.overBudget(st)) {
      st.phase = "budget"
      st.note = `token budget of ${this.config.teamwork.maxTokens} reached`
      this.news(live, `Out of budget: ${st.tokens} tokens used.`)
      return "end"
    }
    if (live.outage) {
      st.phase = "stuck"
      st.note = live.outage
      this.news(live, `Stuck: ${st.note}`)
      return "end"
    }
    const doneAll = graph.tasks.every((t) => st.tasks[t.id].status === "done") && graph.milestones.every((m) => st.milestones[m.id].verified)
    if (doneAll) {
      const verdict = await this.audit(live)
      if (verdict === "pass") {
        st.phase = "done"
        this.news(live, "The Success Auditor passed the project. The run is done.")
        return "end"
      }
      return verdict === "fixes" ? "continue" : "end"
    }
    const dead = graph.tasks.filter((t) => ["failed", "blocked"].includes(st.tasks[t.id].status)).map((t) => t.id)
    const deadMilestones = graph.milestones.filter((m) => st.milestones[m.id].failed).map((m) => m.id)
    const stuck = stuckTasks(graph, progressOf(st))
    if (!dead.length && !deadMilestones.length) {
      st.phase = "stuck"
      st.note = "the scheduler has nothing left to run"
      this.news(live, `Stuck: ${st.note} (${graph.tasks.filter((t) => st.tasks[t.id].status !== "done").map((t) => `${t.id}: ${st.tasks[t.id].status}`).join(", ")}).`)
      return "end"
    }
    const reason = `failed or blocked: ${[...dead, ...deadMilestones.map((m) => `milestone ${m}`)].join(", ")}${stuck.length ? `; waiting on them: ${stuck.join(", ")}` : ""}`
    if (st.replans < this.config.teamwork.replans) {
      st.replans++
      this.news(live, `Re-planning (${st.replans}/${this.config.teamwork.replans}): ${reason}.`)
      return (await this.plan(live, true)) ? "continue" : "end"
    }
    st.phase = "stuck"
    st.note = reason
    this.news(live, `Stuck: ${reason}. No re-plans left.`)
    return "end"
  }

  private async settle(live: Live) {
    const st = live.st
    for (const rec of Object.values(st.tasks)) if (rec.status === "running") rec.status = "pending"
    if (BUSY.includes(st.phase)) st.phase = "stopped"
    this.finishFiles(live)
    this.save(live)
    this.wake(live)
  }

  private finishFiles(live: Live) {
    const st = live.st
    st.ended = Date.now()
    appendEvent(live.dir, "end", { phase: st.phase, tokens: st.tokens })
    try {
      writeFileSync(path.join(live.dir, "summary.md"), this.summaryText(live))
      appendUsage(expandHome(this.config.taskDir), { task: `teamwork-${st.id}`, time: Date.now(), outcome: st.phase, usage: st.usage })
    } catch (e) {
      this.log(`teamwork ${st.id}: summary failed: ${(e as Error).message}`)
    }
  }

  private summaryText(live: Live): string {
    const st = live.st
    const chain = verifyChain(live.dir)
    const lines = [
      `# Teamwork run ${st.id}: ${st.title}`,
      "",
      `- Result: **${st.phase}**${st.note ? ` (${st.note})` : ""}`,
      `- Integrity mode: ${st.integrity}`,
      `- Time: ${new Date(st.started).toISOString()} to ${new Date(st.ended ?? Date.now()).toISOString()}`,
      `- Tokens: ${st.tokens}; re-plans used: ${st.replans}; audit rounds: ${st.auditRounds}`,
      `- Event log: ${chain.count} events, hash chain ${chain.ok ? "intact" : `BROKEN at event ${chain.badAt}`}`,
      "",
      "## Request",
      "",
      st.brief,
      "",
      "## Plan",
      "",
      st.graph?.summary ?? "(no plan)",
      "",
      "## Tasks",
      "",
    ]
    for (const t of st.graph?.tasks ?? []) {
      const rec = st.tasks[t.id]
      lines.push(`### ${t.id} (${t.milestone}): ${t.title} [${rec.status}]`, "", `Files: ${t.files.join(", ")}`, "", rec.summary ?? rec.note ?? "(no report)", "")
    }
    lines.push("## Milestones", "")
    for (const m of st.graph?.milestones ?? []) {
      const r = st.milestones[m.id]
      lines.push(`- ${m.id}: ${r.verified ? "verified" : r.failed ? "FAILED" : "open"}${r.verdict ? `: ${cap(r.verdict, 600)}` : ""}`)
    }
    lines.push("", "## Final audit", "", st.audit ?? "(not run)", "", "## Usage", "", "```", table(st.usage), "```", "")
    return lines.join("\n")
  }

  // ---- planning ----

  private async plan(live: Live, replan: boolean): Promise<boolean> {
    const st = live.st
    st.phase = "planning"
    this.save(live)
    const known: Record<string, string> = {}
    for (const t of st.graph?.tasks ?? []) if (st.tasks[t.id]?.status === "done") known[t.id] = t.milestone
    const prompt = this.planPrompt(live, replan)
    let res: RunResult | undefined
    for (let attempt = 0; attempt < 2; attempt++) {
      res = await runAgent(
        this.ctx,
        this.config,
        {
          role: "orchestrator",
          mode: "tw_plan",
          sessionID: attempt === 0 ? st.sessions.orchestrator : undefined,
          parentID: st.managerSession,
          title: replan ? `teamwork: orchestrator (re-plan ${st.replans})` : "teamwork: orchestrator",
          prompt,
          signal: live.abort.signal,
          extra: { root: st.workspace, scratch: path.join(live.dir, "scratch", "orchestrator"), known, maxTasks: this.config.teamwork.maxTasks },
        },
        this.log,
      )
      this.account(live, "orchestrator", res)
      if (res.sessionID) st.sessions.orchestrator = res.sessionID
      if (res.report || res.end === "aborted" || res.end === "config") break
    }
    if (!res || res.end === "aborted") return false
    const report = res.report
    if (report?.status === "GRAPH" && report.graph) {
      this.applyGraph(live, report.graph as Graph, report.content)
      return true
    }
    st.phase = "stuck"
    st.note = report ? `the Orchestrator can't plan: ${cap(report.content, 400)}` : `planning failed: ${res.failure ?? res.end}`
    this.news(live, st.note)
    return false
  }

  private applyGraph(live: Live, fresh: Graph, plan: string) {
    const st = live.st
    const merged = mergeGraph(st.graph, progressOf(st), fresh)
    const keep = new Set(merged.tasks.map((t) => t.id))
    for (const id of Object.keys(st.tasks)) if (!keep.has(id)) delete st.tasks[id]
    const touched = new Set<string>()
    for (const t of fresh.tasks) {
      st.tasks[t.id] = { status: "pending", attempts: 0, fixes: 0 }
      touched.add(t.milestone)
    }
    for (const m of merged.milestones) {
      if (!st.milestones[m.id] || touched.has(m.id)) st.milestones[m.id] = { verified: false, rounds: 0 }
    }
    for (const id of Object.keys(st.milestones)) if (!merged.milestones.some((m) => m.id === id)) delete st.milestones[id]
    st.graph = merged
    st.phase = "running"
    st.note = undefined
    writeFileSync(path.join(live.dir, "graph.json"), JSON.stringify(merged, null, 2))
    writeFileSync(path.join(live.dir, "plan.md"), plan + "\n")
    const first = readyTasks(merged, progressOf(st)).length
    appendEvent(live.dir, "plan", { tasks: merged.tasks.length, milestones: merged.milestones.length })
    this.news(
      live,
      `Plan ready: ${fresh.tasks.length} new task(s) in ${fresh.milestones.length} milestone(s); ${first} can start now, at most ${this.config.teamwork.maxParallel} run at once; longest chain ${criticalPath(merged)} task(s). ${oneLine(merged.summary)}`,
    )
    this.save(live)
  }

  private planPrompt(live: Live, replan: boolean): string {
    const st = live.st
    const parts = [
      replan ? "MODE: replan. Plan everything that is not done yet." : "MODE: plan.",
      `<request>\n${st.brief}\n</request>`,
      `Integrity mode: ${st.integrity}. Project folder: ${st.workspace}. At most ${this.config.teamwork.maxTasks} tasks; ${this.config.teamwork.maxParallel} workers run at the same time.`,
    ]
    const user = live.board.posts.filter((p) => p.from === "user").slice(-10)
    if (user.length) parts.push(`The user said while the team worked:\n${formatPosts(user)}`)
    if (replan && st.graph) {
      const done = st.graph.tasks.filter((t) => st.tasks[t.id].status === "done")
      const left = st.graph.tasks.filter((t) => st.tasks[t.id].status !== "done")
      parts.push(
        `Done (these stay; you may depend on them by id):\n${done.map((t) => `- ${t.id} (${t.milestone}): ${t.title}; files ${t.files.join(", ")}; ${oneLine(st.tasks[t.id].summary ?? "")}`).join("\n") || "(none)"}`,
        `Not done (plan these again; you may reuse their ids; don't repeat what failed):\n${left.map((t) => `- ${t.id}: ${t.title}; ${st.tasks[t.id].status}${st.tasks[t.id].note ? `: ${cap(st.tasks[t.id].note!, 600)}` : ""}`).join("\n") || "(none)"}`,
      )
      const failed = st.graph.milestones.filter((m) => st.milestones[m.id].failed)
      if (failed.length)
        parts.push(`Milestones whose verification failed (put the fix tasks in the same milestone id so it is verified again):\n${failed.map((m) => `- ${m.id}: ${cap(st.milestones[m.id].verdict ?? "", 1500)}`).join("\n")}`)
    }
    parts.push("Look at the project, then call report with GRAPH.")
    return join(...parts)
  }

  // ---- workers ----

  private ownerOf(live: Live) {
    return (file: string) => {
      const tasks = live.st.graph?.tasks ?? []
      const owners = tasks.filter((t) => ownsFile(t.files, file))
      return (owners.find((t) => live.st.tasks[t.id].status !== "done") ?? owners[0])?.id
    }
  }

  private workerPrompt(live: Live, t: GraphTask, reuse: boolean): string {
    const st = live.st
    const rec = st.tasks[t.id]
    const mine = live.board.unread(t.id, [t.milestone])
    const fix = rec.issues?.length ? `The gate that reviewed your milestone found these problems in your task. Fix them:\n${rec.issues.map((i) => `- ${i}`).join("\n")}` : ""
    const retry = !fix && rec.note ? `Your previous attempt did not finish: ${cap(rec.note, 800)}\nTake another route; don't repeat what failed.` : ""
    const posts = mine.length ? `Board posts for you:\n${formatPosts(mine)}` : ""
    if (reuse && fix) return join("MODE: fix", fix, posts, "Edit only your own files, run the narrow check, then call report.")
    const others = (st.graph?.tasks ?? []).filter((o) => o.id !== t.id)
    const deps = t.deps.map((d) => st.graph?.tasks.find((o) => o.id === d)).filter((o): o is GraphTask => !!o)
    return join(
      `MODE: task ${t.id}` + (fix ? " (fix)" : ""),
      `<request>\n${cap(st.brief, 6000)}\n</request>`,
      `Integrity mode: ${st.integrity}. Project folder: ${st.workspace}.`,
      `Your task: ${t.title}\nGoal: ${t.goal}\nAcceptance: ${t.acceptance}`,
      `Files you own (the only project files you may edit): ${t.files.join(", ")}`,
      `Your scratch folder (helper scripts, notes, logs; not part of the project): ${path.join(live.dir, "scratch", t.id)}`,
      `Your board name: @${t.id}. Your milestone group: @${t.milestone}.`,
      others.length ? `Teammates (post to the owner of a file you need changed):\n${others.map((o) => `- @${o.id} [${st.tasks[o.id].status}] ${o.title}; files ${o.files.join(", ")}`).join("\n")}` : "",
      deps.length ? `Finished tasks you build on:\n${deps.map((d) => `- @${d.id}: ${cap(st.tasks[d.id].summary ?? d.title, 900)}`).join("\n")}` : "",
      fix,
      retry,
      posts,
      "Do your task, then call report.",
    )
  }

  private async work(live: Live, t: GraphTask) {
    const st = live.st
    const rec = st.tasks[t.id]
    rec.status = "running"
    rec.attempts++
    const reuse = !!rec.issues?.length && !!rec.session
    const prompt = this.workerPrompt(live, t, reuse)
    const scratch = path.join(live.dir, "scratch", t.id)
    mkdirSync(scratch, { recursive: true })
    this.news(live, `${t.id} started${rec.issues?.length ? " (fixing issues from a review)" : ""}`, false)
    appendEvent(live.dir, "task_start", { id: t.id, attempt: rec.attempts, fix: !!rec.issues?.length })
    this.save(live)
    const res = await runAgent(
      this.ctx,
      this.config,
      {
        role: "worker",
        mode: "tw_work",
        sessionID: reuse ? rec.session : undefined,
        parentID: st.managerSession,
        title: `teamwork: ${t.id}`,
        prompt,
        signal: live.abort.signal,
        extra: {
          owned: t.files,
          root: st.workspace,
          scratch,
          board: live.board,
          taskId: t.id,
          group: t.milestone,
          waitSeconds: this.config.teamwork.boardWaitSeconds,
          waitsLeft: BOARD_WAITS,
          ownerOf: this.ownerOf(live),
        },
      },
      this.log,
    )
    this.account(live, "worker", res)
    if (res.sessionID) rec.session = res.sessionID
    for (const file of res.run?.edited ?? []) {
      const rel = path.relative(st.workspace, file) || file
      if (!(rec.files ??= []).includes(rel)) rec.files.push(rel)
    }
    if (res.end === "aborted") {
      rec.status = "pending"
      rec.attempts--
      return
    }
    if (res.end === "model") {
      // Every same-tier candidate is down: not a failure of the task. It is not counted, retried or re-planned; the run stops as stuck.
      rec.status = "pending"
      rec.attempts--
      // rec.note stays as it was: no attempt ran, so a later worker prompt must not claim one did not finish.
      live.outage = res.failure ?? "all candidates down"
      appendEvent(live.dir, "task_fail", { id: t.id, attempt: rec.attempts, why: cap(live.outage, 500), retry: false })
      this.news(live, `${t.id}: ${oneLine(live.outage)}`)
      this.save(live)
      return
    }
    const r = res.report
    if (r?.status === "DONE") {
      rec.status = "done"
      rec.summary = r.content
      rec.issues = undefined
      rec.note = undefined
      appendEvent(live.dir, "task_done", { id: t.id, files: rec.files })
      live.board.post("team", `${t.id} is done: ${oneLine(r.summary)}`)
      this.news(live, `${t.id} done: ${oneLine(r.summary)}`)
    } else {
      const why = r ? `${r.status}: ${r.content}` : (res.failure ?? res.end)
      rec.note = why
      const retry = r?.status !== "BLOCKED" && res.end !== "config" && rec.attempts < this.config.teamwork.workerAttempts
      appendEvent(live.dir, "task_fail", { id: t.id, attempt: rec.attempts, why: cap(why, 500), retry })
      if (retry) {
        rec.status = "pending"
        this.news(live, `${t.id} did not finish (attempt ${rec.attempts}): ${oneLine(why)}. Trying again.`, false)
      } else {
        rec.status = r?.status === "BLOCKED" ? "blocked" : "failed"
        live.board.post("team", `${t.id} ${rec.status}: ${oneLine(why)}`)
        this.news(live, `${t.id} ${rec.status}: ${oneLine(why)}`)
      }
    }
    this.save(live)
  }

  // ---- gates ----

  /** Sends gate or audit issues back to the tasks that own them; their milestones are verified again afterwards. */
  private assign(live: Live, items: string[], freshRounds = false): string[] {
    const st = live.st
    const graph = st.graph!
    const byTask = issuesByTask(items, graph.tasks.map((t) => t.id))
    for (const [id, issues] of byTask) {
      const rec = st.tasks[id]
      rec.status = "pending"
      rec.issues = issues
      rec.attempts = 0
      rec.fixes++
      rec.note = undefined
      const milestone = st.milestones[graph.tasks.find((t) => t.id === id)!.milestone]
      milestone.verified = false
      if (freshRounds) milestone.rounds = 0
    }
    return [...byTask.keys()]
  }

  private async gateCall(live: Live, role: "critic" | "challenger", m: GraphMilestone, tasks: GraphTask[]): Promise<RunResult> {
    const st = live.st
    const ms = st.milestones[m.id]
    const scratch = path.join(live.dir, "scratch", `${role}-${m.id}`)
    mkdirSync(scratch, { recursive: true })
    const prompt = join(
      `MODE: milestone gate (${role}), round ${ms.rounds + 1}.`,
      `<request>\n${cap(st.brief, 6000)}\n</request>`,
      `Integrity mode: ${st.integrity}. Project folder: ${st.workspace}.`,
      `Milestone ${m.id}: ${m.title}.${m.verify ? `\nThe gate must check: ${m.verify}` : ""}`,
      `Tasks of this milestone:\n${tasks.map((t) => `- ${t.id}: ${t.title}\n  Goal: ${t.goal}\n  Acceptance: ${t.acceptance}\n  Files: ${t.files.join(", ")}\n  Worker's report: ${cap(st.tasks[t.id].summary ?? "(none)", 1500)}`).join("\n")}`,
      ms.rounds && ms.verdict ? `An earlier round found problems that the workers say they fixed. Check them first:\n${cap(ms.verdict, 1500)}` : "",
      role === "challenger" ? `Your scratch folder for tests and scripts: ${scratch}` : "",
      "Call report when done.",
    )
    let res!: RunResult
    for (let attempt = 0; attempt < 2; attempt++) {
      res = await runAgent(
        this.ctx,
        this.config,
        {
          role,
          mode: role === "critic" ? "tw_critic" : "tw_challenge",
          parentID: st.managerSession,
          title: `teamwork: ${role} (${m.id})`,
          prompt,
          signal: live.abort.signal,
          extra: {
            root: st.workspace,
            scratch,
            owned: role === "challenger" ? [] : undefined,
            board: live.board,
            taskId: `${role}-${m.id}`,
            waitSeconds: 0,
            waitsLeft: 0,
            ownerOf: this.ownerOf(live),
            issueIds: tasks.map((t) => t.id),
          },
        },
        this.log,
      )
      this.account(live, role, res)
      if (res.report || res.end === "aborted" || res.end === "config" || res.end === "model") break
    }
    return res
  }

  private async gate(live: Live, m: GraphMilestone) {
    const st = live.st
    const ms = st.milestones[m.id]
    const tasks = st.graph!.tasks.filter((t) => t.milestone === m.id)
    const roles: ("critic" | "challenger")[] = this.config.teamwork.challenger === "milestone" ? ["critic", "challenger"] : ["critic"]
    this.news(live, `milestone ${m.id}: review started (${roles.join(" + ")}, round ${ms.rounds + 1})`, false)
    appendEvent(live.dir, "gate_start", { milestone: m.id, round: ms.rounds + 1 })
    const results = await Promise.all(roles.map((role) => this.gateCall(live, role, m, tasks)))
    if (live.abort.signal.aborted) return
    const down = results.find((r) => r.end === "model")
    if (down) {
      // Every same-tier candidate is down: the milestone is not failed (so resume reviews it again) and nothing is re-planned.
      live.outage = down.failure ?? "all candidates down"
      appendEvent(live.dir, "gate_broken", { milestone: m.id, broken: [live.outage] })
      this.news(live, `milestone ${m.id}: review stopped: ${oneLine(live.outage)}`)
      this.save(live)
      return
    }
    const issues: string[] = []
    const broken: string[] = []
    results.forEach((res, i) => {
      if (!res.report) broken.push(`${roles[i]}: ${res.failure ?? res.end}`)
      else if (res.report.status === "ISSUES") issues.push(...(res.report.items ?? []))
    })
    if (broken.length) {
      ms.failed = true
      ms.verdict = `the review could not run: ${broken.join("; ")}`
      appendEvent(live.dir, "gate_broken", { milestone: m.id, broken })
      this.news(live, `milestone ${m.id}: ${ms.verdict}`)
    } else if (!issues.length) {
      ms.verified = true
      ms.verdict = cap(results[0].report?.content ?? "", 1500)
      appendEvent(live.dir, "gate_pass", { milestone: m.id, round: ms.rounds + 1 })
      live.board.post("team", `milestone ${m.id} verified`)
      this.news(live, `milestone ${m.id} verified (${roles.join(" + ")} passed).`)
    } else if (ms.rounds >= this.config.teamwork.verifyRounds) {
      ms.failed = true
      ms.verdict = issues.join("\n")
      appendEvent(live.dir, "gate_fail", { milestone: m.id, issues })
      this.news(live, `milestone ${m.id} FAILED verification after ${ms.rounds} fix round(s): ${oneLine(issues[0])} (+${issues.length - 1} more)`)
    } else {
      ms.rounds++
      ms.verdict = issues.join("\n")
      const sent = this.assign(live, issues)
      appendEvent(live.dir, "gate_issues", { milestone: m.id, issues, sent })
      live.board.post("team", `milestone ${m.id} review found ${issues.length} issue(s); sent back to ${sent.join(", ")}`)
      this.news(live, `milestone ${m.id}: ${issues.length} issue(s) sent back to ${sent.join(", ")}`, false)
    }
    this.save(live)
  }

  private async audit(live: Live): Promise<"pass" | "fixes" | "stuck"> {
    const st = live.st
    const graph = st.graph!
    st.phase = "auditing"
    this.save(live)
    this.news(live, "All milestones verified. The Success Auditor checks the finished project.", false)
    const scratch = path.join(live.dir, "scratch", "auditor")
    mkdirSync(scratch, { recursive: true })
    const prompt = join(
      `MODE: final audit, round ${st.auditRounds + 1}.`,
      `<request>\n${cap(st.brief, 8000)}\n</request>`,
      `Integrity mode: ${st.integrity}. Project folder: ${st.workspace}.`,
      `Tasks:\n${graph.tasks.map((t) => `- ${t.id} (${t.milestone}): ${t.title}\n  Files: ${t.files.join(", ")}\n  Worker's report: ${cap(st.tasks[t.id].summary ?? "(none)", 1000)}`).join("\n")}`,
      `Milestone verdicts:\n${graph.milestones.map((m) => `- ${m.id}: ${cap(st.milestones[m.id].verdict ?? "verified", 500)}`).join("\n")}`,
      "Run the verification commands yourself, then call report.",
    )
    let res!: RunResult
    for (let attempt = 0; attempt < 2; attempt++) {
      res = await runAgent(
        this.ctx,
        this.config,
        {
          role: "auditor",
          mode: "tw_audit",
          parentID: st.managerSession,
          title: "teamwork: auditor",
          prompt,
          signal: live.abort.signal,
          extra: { root: st.workspace, scratch, board: live.board, taskId: "auditor", waitSeconds: 0, waitsLeft: 0, ownerOf: this.ownerOf(live), issueIds: graph.tasks.map((t) => t.id) },
        },
        this.log,
      )
      this.account(live, "auditor", res)
      if (res.report || res.end === "aborted" || res.end === "config") break
    }
    if (live.abort.signal.aborted) return "stuck"
    const report = res.report
    if (!report) {
      st.phase = "stuck"
      st.note = `the final audit could not run: ${res.failure ?? res.end}`
      this.news(live, st.note)
      return "stuck"
    }
    if (report.status === "PASS") {
      st.audit = report.content
      appendEvent(live.dir, "audit_pass", {})
      return "pass"
    }
    st.auditRounds++
    const items = report.items ?? []
    st.audit = `Round ${st.auditRounds}: ${items.join("\n")}`
    appendEvent(live.dir, "audit_issues", { round: st.auditRounds, items })
    if (st.auditRounds > this.config.teamwork.auditRounds) {
      st.phase = "stuck"
      st.note = `the final audit still found problems after ${this.config.teamwork.auditRounds} fix round(s)`
      this.news(live, `${st.note}: ${items.map(oneLine).join(" | ")}`)
      return "stuck"
    }
    const sent = this.assign(live, items, true)
    st.phase = "running"
    live.board.post("team", `final audit found ${items.length} issue(s); sent back to ${sent.join(", ")}`)
    this.news(live, `Final audit found ${items.length} issue(s); sent back to ${sent.join(", ")}.`, false)
    this.save(live)
    return "fixes"
  }

  /** For the TUI sidebar. */
  sidebar(sessionID: string): TeamworkView | undefined {
    const live = this.lives.get(sessionID) ?? this.lookup(sessionID)
    if (!live) return undefined
    const st = live.st
    const tasks = st.graph?.tasks ?? []
    const statusOf = (id: string) => st.tasks[id]?.status ?? "pending"
    return {
      title: st.title,
      phase: st.phase,
      integrity: st.integrity,
      active: live.active,
      ...(st.note ? { note: st.note } : {}),
      tokens: st.tokens,
      budget: this.config.teamwork.maxTokens,
      replans: st.replans,
      replanLimit: this.config.teamwork.replans,
      done: tasks.filter((t) => statusOf(t.id) === "done").length,
      total: tasks.length,
      tasks: tasks.map((t) => ({
        id: t.id,
        state: live.running.has(t.id) ? "running" : statusOf(t.id) === "running" ? "pending" : statusOf(t.id),
        fixing: (st.tasks[t.id]?.fixes ?? 0) > 0 && live.running.has(t.id),
        after: t.deps.filter((d) => statusOf(d) !== "done"),
      })),
      gates: (st.graph?.milestones ?? []).map((m) => {
        const ms = st.milestones[m.id]
        const reviewing = live.running.has(`gate:${m.id}`)
        return { id: m.id, state: ms?.verified ? "verified" : ms?.failed ? "failed" : reviewing ? "review" : "waiting", round: (ms?.rounds ?? 0) + (reviewing ? 1 : 0) }
      }),
      posts: live.board.recent(3).map((p) => ({ n: p.n, from: p.from, to: p.to, text: cap(p.text.replace(/\s+/g, " "), 120) })),
    }
  }

  /** The stored run of a session after a restart, looked for at most every few seconds (the sidebar asks often). */
  private lookup(sessionID: string): Live | undefined {
    const now = Date.now()
    if ((this.missed.get(sessionID) ?? 0) > now - 5000) return undefined
    const live = this.find(sessionID)
    if (!live) this.missed.set(sessionID, now)
    return live
  }
}
