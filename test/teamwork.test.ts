import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { evaluate, permissionsFor, roleOf, toolVisible } from "../src/agents.ts"
import { Board, formatPost, mentionsIn } from "../src/board.ts"
import { DEFAULTS, modelsFor, merge } from "../src/config.ts"
import { health, resetHealth } from "../src/health.ts"
import { appendEvent, verifyChain } from "../src/events.ts"
import { boardAction, ownershipProblem } from "../src/guards.ts"
import { criticalPath, ownedBy, parseGraph, patternsOverlap, readyTasks, stuckTasks, type Graph, type Progress } from "../src/graph.ts"
import { acceptReport, allowedStatuses } from "../src/report.ts"
import { beginRun, runs } from "../src/runtime.ts"
import type { TeamworkView } from "../src/rpc.ts"
import { issuesByTask, mergeGraph, Teamwork } from "../src/teamwork.ts"
import { teamworkHeader, teamworkLines, WIDTH } from "../src/twsidebar.ts"

const ROOT = "/proj"
const graphText = (tasks: unknown[], milestones: unknown[] = []) => JSON.stringify({ summary: "s", tasks, milestones })
const task = (id: string, extra: Record<string, unknown> = {}) => ({ id, goal: `do ${id}`, acceptance: "tests pass", files: [`src/${id}/`], deps: [], milestone: "core", ...extra })

describe("graph", () => {
  test("a valid graph parses and gets its milestones", () => {
    const p = parseGraph(graphText([task("a"), task("b", { deps: ["a"] })]), ROOT, { maxTasks: 5 })
    expect(p.errors).toEqual([])
    expect(p.graph?.tasks.map((t) => t.id)).toEqual(["a", "b"])
    expect(p.graph?.milestones.map((m) => m.id)).toEqual(["core"])
  })
  test("JSON in a fenced block is found", () => {
    const p = parseGraph("plan:\n```json\n" + graphText([task("a")]) + "\n```", ROOT, { maxTasks: 5 })
    expect(p.graph?.tasks.length).toBe(1)
  })
  test("cycles, missing dependencies and too many tasks are errors", () => {
    expect(parseGraph(graphText([task("a", { deps: ["b"] }), task("b", { deps: ["a"] })]), ROOT, { maxTasks: 5 }).errors.join()).toContain("cycle")
    expect(parseGraph(graphText([task("a", { deps: ["zz"] })]), ROOT, { maxTasks: 5 }).errors.join()).toContain("doesn't exist")
    expect(parseGraph(graphText([task("a"), task("b"), task("c")]), ROOT, { maxTasks: 2 }).errors.join()).toContain("at most 2")
  })
  test("tasks that can run together may not share files; a dependency lifts that", () => {
    const shared = { files: ["src/x.py"] }
    expect(parseGraph(graphText([task("a", shared), task("b", shared)]), ROOT, { maxTasks: 5 }).errors.join()).toContain("overlap")
    expect(parseGraph(graphText([task("a", shared), task("b", { ...shared, deps: ["a"] })]), ROOT, { maxTasks: 5 }).errors).toEqual([])
    expect(parseGraph(graphText([task("a", { files: ["src/"] }), task("b", { files: ["src/api/**"] })]), ROOT, { maxTasks: 5 }).errors.join()).toContain("overlap")
  })
  test("reserved names and paths outside the project are refused", () => {
    expect(parseGraph(graphText([task("critic")]), ROOT, { maxTasks: 5 }).errors.join()).toContain("taken")
    expect(parseGraph(graphText([task("a", { files: ["../etc/passwd"] })]), ROOT, { maxTasks: 5 }).errors.join()).toContain("outside")
    expect(parseGraph(graphText([task("a", { files: ["."] })]), ROOT, { maxTasks: 5 }).errors.join()).toContain("whole project")
    expect(parseGraph(graphText([task("a", { milestone: "all" })]), ROOT, { maxTasks: 5 }).errors.join()).toContain("reserved")
  })
  test("a re-plan may depend on tasks that stay but not reuse their ids", () => {
    const known = { done1: "core" }
    expect(parseGraph(graphText([task("n", { deps: ["done1"] })]), ROOT, { maxTasks: 5, known }).errors).toEqual([])
    expect(parseGraph(graphText([task("done1")]), ROOT, { maxTasks: 5, known }).errors.join()).toContain("taken")
  })
  test("absolute paths inside the project are made relative", () => {
    const p = parseGraph(graphText([task("a", { files: ["/proj/src/a.py"] })]), ROOT, { maxTasks: 5 })
    expect(p.graph?.tasks[0].files).toEqual(["src/a.py"])
  })
  test("ownership patterns", () => {
    expect(ownedBy("src/a", "src/a/x.py")).toBe(true)
    expect(ownedBy("src/a/", "src/a.py")).toBe(false)
    expect(ownedBy("src/**/*.py", "src/a/b/c.py")).toBe(true)
    expect(ownedBy("src/*.py", "src/a/c.py")).toBe(false)
    expect(patternsOverlap("src/a", "src/b")).toBe(false)
    expect(patternsOverlap("tests/*.py", "tests/*.md")).toBe(false)
  })
})

describe("scheduling", () => {
  const graph: Graph = {
    summary: "",
    tasks: [
      { ...task("a"), title: "a", milestone: "m1" },
      { ...task("b"), title: "b", milestone: "m1" },
      { ...task("c", { deps: ["a"] }), title: "c", milestone: "m2" },
    ] as Graph["tasks"],
    milestones: [
      { id: "m1", title: "m1", verify: "" },
      { id: "m2", title: "m2", verify: "" },
    ],
  }
  const progress = (a: string, b: string, c: string, m1: boolean): Progress => ({
    tasks: { a: { status: a as never }, b: { status: b as never }, c: { status: c as never } },
    milestones: { m1: { verified: m1 }, m2: { verified: false } },
  })
  test("independent tasks are ready together; a task across milestones waits for the verification", () => {
    expect(readyTasks(graph, progress("pending", "pending", "pending", false)).map((t) => t.id)).toEqual(["a", "b"])
    expect(readyTasks(graph, progress("done", "running", "pending", false)).map((t) => t.id)).toEqual([])
    expect(readyTasks(graph, progress("done", "done", "pending", true)).map((t) => t.id)).toEqual(["c"])
  })
  test("a failed dependency leaves its dependents stuck", () => {
    expect(stuckTasks(graph, progress("failed", "pending", "pending", false))).toEqual(["c"])
  })
  test("critical path", () => {
    expect(criticalPath(graph)).toBe(2)
  })
  test("a re-plan keeps finished tasks and replaces the rest", () => {
    const p = progress("done", "failed", "pending", false)
    const fresh: Graph = { summary: "again", tasks: [{ ...task("d"), title: "d", milestone: "m1" }] as Graph["tasks"], milestones: [{ id: "m1", title: "m1", verify: "" }] }
    const merged = mergeGraph(graph, p, fresh)
    expect(merged.tasks.map((t) => t.id)).toEqual(["a", "d"])
    expect(merged.milestones.map((m) => m.id)).toEqual(["m1"])
  })
  test("issues are split by owning task", () => {
    const by = issuesByTask(["a: first", "b: second", "a: third", "zzz: nobody"], ["a", "b"])
    expect(by.get("a")).toEqual(["first", "third"])
    expect(by.get("b")).toEqual(["second"])
    expect(by.has("zzz")).toBe(false)
  })
})

describe("board", () => {
  test("mentions wake the addressed member once", () => {
    const b = new Board()
    b.post("a", "@b please add Token.line", [])
    b.post("a", "no mention here")
    expect(b.unread("b").map((p) => p.n)).toEqual([1])
    expect(b.unread("b")).toEqual([])
    expect(b.unread("a")).toEqual([])
  })
  test("a milestone id is a group and all reaches everyone but the sender", () => {
    const b = new Board()
    b.post("user", "@core stop using tabs")
    b.post("user", "hello", ["all"])
    expect(b.unread("x", ["core"]).map((p) => p.n)).toEqual([1, 2])
    expect(b.unread("y", ["other"]).map((p) => p.n)).toEqual([2])
    expect(b.unread("user")).toEqual([])
  })
  test("mentionsIn ignores emails", () => {
    expect(mentionsIn("mail a@b.com, ask @parser and @api-tests")).toEqual(["parser", "api-tests"])
  })
  test("wait sleeps until a mention arrives, or times out", async () => {
    const b = new Board()
    const pending = b.wait("w", [], 5000)
    setTimeout(() => b.post("x", "@w ready"), 20)
    const got = await pending
    expect(got.map((p) => p.text)).toEqual(["@w ready"])
    const none = await b.wait("w", [], 30)
    expect(none).toEqual([])
  })
  test("wait ends when aborted", async () => {
    const b = new Board()
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 20)
    const t = Date.now()
    await b.wait("w", [], 5000, ac.signal)
    expect(Date.now() - t).toBeLessThan(2000)
  })
  test("posts survive in the file", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "board-"))
    try {
      const file = path.join(dir, "board.jsonl")
      new Board(file).post("a", "@b hi")
      const again = new Board(file)
      expect(again.posts.length).toBe(1)
      expect(formatPost(again.posts[0])).toContain("@a → @b")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("events", () => {
  test("the hash chain detects an edit", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "events-"))
    try {
      appendEvent(dir, "start", { a: 1 })
      appendEvent(dir, "task_done", { id: "x" })
      appendEvent(dir, "end", {})
      expect(verifyChain(dir)).toEqual({ ok: true, count: 3 })
      const file = path.join(dir, "events.jsonl")
      writeFileSync(file, readFileSync(file, "utf8").replace('"id":"x"', '"id":"y"'))
      expect(verifyChain(dir).ok).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("roles and permissions", () => {
  test("the Sentinel is the teamwork front agent", () => {
    expect(roleOf(DEFAULTS, "teamwork-manager")).toBe("sentinel")
    expect(roleOf(DEFAULTS, "team-worker")).toBe("worker")
    const rules = permissionsFor(DEFAULTS, "sentinel")
    expect(evaluate(rules, "teamwork", ["*"])).toBe("allow")
    expect(evaluate(rules, "edit", ["a.ts"])).toBe("deny")
    expect(toolVisible(rules, "shell")).toBe(false)
  })
  test("workers edit and use the board; critics don't edit", () => {
    expect(toolVisible(permissionsFor(DEFAULTS, "worker"), "write")).toBe(true)
    expect(toolVisible(permissionsFor(DEFAULTS, "worker"), "board")).toBe(true)
    expect(toolVisible(permissionsFor(DEFAULTS, "critic"), "write")).toBe(false)
    expect(toolVisible(permissionsFor(DEFAULTS, "auditor"), "board")).toBe(true)
  })
  test("teamwork roles use the models of the roles they resemble", () => {
    const c = merge(DEFAULTS, { agents: { developer: { model: "fuse/dev" }, intern: { model: "fuse/low" }, reviewer: { model: "fuse/rev" }, architect: { model: "a/arch" }, manager: { model: "a/man" } } })
    expect(modelsFor(c, "worker")[0].id).toBe("low")
    expect(modelsFor(c, "critic")[0].id).toBe("rev")
    expect(modelsFor(c, "orchestrator")[0].id).toBe("man")
    expect(modelsFor(c, "sentinel")[0].id).toBe("man")
    const own = merge(c, { agents: { worker: { model: "x/w" } } })
    expect(modelsFor(own, "worker")[0].id).toBe("w")
  })
})

describe("file ownership", () => {
  const run = (owned: string[]) =>
    beginRun("ses_w", {
      role: "worker",
      mode: "tw_work",
      toolLimit: 10,
      owned,
      root: "/proj",
      scratch: "/run/scratch/a",
      taskId: "a",
      ownerOf: (f) => (f.startsWith("src/b/") ? "b" : undefined),
    })
  test("own files and the scratch folder are allowed", () => {
    const r = run(["src/a/"])
    expect(ownershipProblem(r, { filePath: "src/a/x.py" })).toBeUndefined()
    expect(ownershipProblem(r, { filePath: "/proj/src/a/y.py" })).toBeUndefined()
    expect(ownershipProblem(r, { filePath: "/run/scratch/a/notes.md" })).toBeUndefined()
  })
  test("another task's file names its owner; other files are refused", () => {
    const r = run(["src/a/"])
    expect(ownershipProblem(r, { filePath: "src/b/x.py" })).toContain("@b")
    expect(ownershipProblem(r, { filePath: "README.md" })).toContain("not yours")
    expect(ownershipProblem(r, { filePath: "/etc/passwd" })).toContain("not yours")
    expect(ownershipProblem(r, { patchText: "*** Update File: src/b/z.py\n" })).toContain("@b")
  })
  test("a challenger owns nothing", () => {
    const r = run([])
    expect(ownershipProblem(r, { filePath: "src/a/x.py" })).toContain("not yours")
  })
  test("runs without a project root are unrestricted", () => {
    const r = beginRun("ses_o", { role: "developer", mode: "fix", toolLimit: 10 })
    expect(ownershipProblem(r, { filePath: "anything" })).toBeUndefined()
  })
})

describe("board tool", () => {
  test("post, read and wait for a worker run", async () => {
    const board = new Board()
    beginRun("ses_bw", { role: "worker", mode: "tw_work", toolLimit: 10, board, taskId: "w", group: "core", waitSeconds: 0.05, waitsLeft: 1 })
    expect(await boardAction("ses_bw", { action: "post", text: "@x need help" })).toContain("@x will see it")
    expect(await boardAction("ses_bw", { action: "post", text: "no mention" })).toContain("Nobody was mentioned")
    expect(await boardAction("ses_bw", { action: "read" })).toContain("#1 @w")
    expect(await boardAction("ses_bw", { action: "wait" })).toContain("Nobody answered")
    expect(await boardAction("ses_bw", { action: "wait" })).toContain("No waits left")
    expect(await boardAction("ses_none", { action: "read" })).toContain("only for team members")
  })
})

describe("reports", () => {
  const config = DEFAULTS
  test("statuses per mode", () => {
    expect(allowedStatuses(config, "tw_work")).toEqual(["DONE", "FAILED", "BLOCKED"])
    expect(allowedStatuses(config, "tw_plan")).toEqual(["GRAPH", "BLOCKED"])
    expect(allowedStatuses(config, "tw_critic")).toEqual(["PASS", "ISSUES"])
  })
  test("GRAPH is validated and replaced by the parsed graph", () => {
    beginRun("ses_p", { role: "orchestrator", mode: "tw_plan", toolLimit: 10, root: "/proj", maxTasks: 3 })
    const bad = { status: "GRAPH", summary: "s", content: "plan", graph: { tasks: [task("a", { files: [] })] } }
    expect(() => acceptReport(config, "ses_p", bad)).toThrow("files is empty")
    acceptReport(config, "ses_p", { ...bad, graph: JSON.parse(graphText([task("a"), task("b")])) })
    expect((runs.get("ses_p")!.report!.graph as Graph).tasks.length).toBe(2)
  })
  test("a worker's DONE needs no check command, but a given one must have run", () => {
    beginRun("ses_d", { role: "worker", mode: "tw_work", toolLimit: 10 })
    expect(acceptReport(config, "ses_d", { status: "DONE", summary: "s", content: "c" })).toContain("Report received")
    const r = beginRun("ses_d2", { role: "worker", mode: "tw_work", toolLimit: 10 })
    expect(() => acceptReport(config, "ses_d2", { status: "DONE", summary: "s", content: "c", checkCommand: "make test" })).toThrow("not run")
    r.shells.push({ command: "make test", exit: 0 })
    expect(acceptReport(config, "ses_d2", { status: "DONE", summary: "s", content: "c", checkCommand: "make test" })).toContain("Report received")
  })
  test("gate issues name the owning task", () => {
    beginRun("ses_c", { role: "critic", mode: "tw_critic", toolLimit: 10, issueIds: ["a", "b"] })
    expect(() => acceptReport(config, "ses_c", { status: "ISSUES", summary: "s", content: "c" })).toThrow("items")
    expect(() => acceptReport(config, "ses_c", { status: "ISSUES", summary: "s", content: "c", items: ["nope: x"] })).toThrow("owns the problem")
    expect(acceptReport(config, "ses_c", { status: "ISSUES", summary: "s", content: "c", items: ["a: fix the call"] })).toContain("Report received")
  })
  test("the audit passes only with a command that exited 0", () => {
    const r = beginRun("ses_a", { role: "auditor", mode: "tw_audit", toolLimit: 10, issueIds: ["a"] })
    expect(() => acceptReport(config, "ses_a", { status: "PASS", summary: "s", content: "c" })).toThrow("evidence")
    r.shells.push({ command: "make test", exit: 1 })
    expect(() => acceptReport(config, "ses_a", { status: "PASS", summary: "s", content: "c" })).toThrow("evidence")
    r.shells.push({ command: "make test", exit: 0 })
    expect(acceptReport(config, "ses_a", { status: "PASS", summary: "s", content: "c" })).toContain("Report received")
  })
})

describe("sidebar", () => {
  const view: TeamworkView = {
    title: "Expression Calculator in Python",
    phase: "running",
    integrity: "development",
    active: true,
    tokens: 634_004,
    budget: 0,
    replans: 1,
    replanLimit: 2,
    done: 1,
    total: 4,
    tasks: [
      { id: "lexer", state: "done", fixing: false, after: [] },
      { id: "parser", state: "running", fixing: true, after: [] },
      { id: "a-very-long-task-name", state: "pending", fixing: false, after: ["lexer", "parser"] },
      { id: "docs", state: "failed", fixing: false, after: [] },
    ],
    gates: [{ id: "calc", state: "review", round: 2 }],
    posts: [
      { n: 1, from: "parser", to: ["lexer", "docs", "calc"], text: "what is the token shape that tokenize returns, exactly, with every field?" },
      { n: 2, from: "team", to: [], text: "lexer is done" },
    ],
  }
  test("lines fit the sidebar and show every state", () => {
    const lines = teamworkLines(view, 3)
    for (const l of lines) expect(l.text.length).toBeLessThanOrEqual(WIDTH)
    const text = lines.map((l) => l.text).join("\n")
    expect(text).toContain("▰▰▰▱▱▱▱▱▱▱ 1/4 tasks")
    expect(text).toContain("✓ lexer")
    expect(text).toContain("⠸ parser    fixing")
    expect(text).toContain("after lexer, parser")
    expect(text).toContain("✗ docs")
    expect(text).toContain("review · round 2")
    expect(text).toContain("@parser → @lexer +2")
    expect(text).toContain("634k tok · replan 1/2")
  })
  test("many tasks fold the finished ones, and the spinner moves", () => {
    const many = { ...view, tasks: Array.from({ length: 10 }, (_, i) => ({ id: `t${i}`, state: i < 6 ? "done" : "running", fixing: false, after: [] }) as TeamworkView["tasks"][number]) }
    const text = teamworkLines(many, 0).map((l) => l.text).join("\n")
    expect(text).toContain("✓ 6 tasks done")
    expect(text).not.toContain("t0")
    expect(teamworkLines(many, 0)[3].text).not.toBe(teamworkLines(many, 1)[3].text)
  })
  test("an ended run says why", () => {
    const text = teamworkLines({ ...view, phase: "stuck", active: false, note: "failed or blocked: docs" }, 0).map((l) => l.text).join("\n")
    expect(text).toContain("stuck: failed or blocked: docs")
    expect(teamworkHeader({ ...view, phase: "stuck" })).toBe("teamwork · stuck")
  })
  test("a stored run shows after a restart, and a session without one shows nothing", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tw-sidebar-"))
    try {
      const id = "20260101-000000-x"
      const run = path.join(dir, id)
      mkdirSync(run, { recursive: true })
      const st = {
        id,
        title: "X",
        workspace: "/proj",
        managerSession: "ses_m",
        brief: "b",
        integrity: "development",
        phase: "running",
        graph: { summary: "", tasks: [{ id: "a", title: "a", goal: "g", files: ["a.py"], deps: [], milestone: "m", acceptance: "ok" }, { id: "b", title: "b", goal: "g", files: ["b.py"], deps: ["a"], milestone: "m", acceptance: "ok" }], milestones: [{ id: "m", title: "m", verify: "v" }] },
        tasks: { a: { status: "done", attempts: 1, fixes: 0 }, b: { status: "running", attempts: 1, fixes: 0 } },
        milestones: { m: { verified: false, rounds: 0 } },
        replans: 0,
        auditRounds: 0,
        tokens: 5000,
        usage: {},
        sessions: {},
        started: 1,
      }
      writeFileSync(path.join(run, "run.json"), JSON.stringify(st))
      const tw = new Teamwork({} as never, merge(DEFAULTS, { teamwork: { dir } }), () => {})
      const got = tw.sidebar("ses_m")!
      expect(got.done).toBe(1)
      expect(got.active).toBe(false)
      expect(got.tasks.map((t) => [t.id, t.state])).toEqual([["a", "done"], ["b", "pending"]])
      expect(got.gates).toEqual([{ id: "m", state: "waiting", round: 0 }])
      expect(tw.sidebar("ses_other")).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("every same-tier candidate down: the run stops as stuck (R5)", () => {
  const workerModels = ["siemens/w1", "siemens-llm/w2"]
  const criticModels = ["siemens/c1", "siemens-llm/c2"]
  const config = (dir: string) =>
    merge(DEFAULTS, { teamwork: { dir }, agents: { worker: { model: workerModels }, critic: { model: criticModels }, challenger: { model: criticModels }, auditor: { model: ["siemens/a1", "siemens-llm/a2"] } } })
  const down = (specs: string[], why = "503 unavailable") => {
    for (const s of specs) {
      const [providerID, id] = s.split("/")
      health.fail({ providerID, id }, why)
    }
  }

  /** A fake `ctx.session`: nothing is real. A prompt "succeeds" at once and reports for its role. */
  function fakeCtx() {
    const calls: { fn: string; arg: any }[] = []
    const sessions = new Map<string, { model: any }>()
    let n = 0
    const session = {
      async create(arg: any) {
        calls.push({ fn: "create", arg })
        const id = `s${++n}`
        sessions.set(id, { model: arg.model })
        return { id }
      },
      async get(arg: any) {
        calls.push({ fn: "get", arg })
        return { model: sessions.get(arg.sessionID)!.model, outcome: "succeeded", tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }
      },
      async prompt(arg: any) {
        calls.push({ fn: "prompt", arg })
        const run = runs.get(arg.sessionID)
        if (run) run.report = { status: run.role === "worker" ? "DONE" : "PASS", summary: "s", content: "c", checkCommand: "true" }
      },
      async wait(arg: any) {
        calls.push({ fn: "wait", arg })
      },
      async interrupt(arg: any) {
        calls.push({ fn: "interrupt", arg })
      },
      async switchModel(arg: any) {
        calls.push({ fn: "switchModel", arg })
      },
      async hook() {},
    }
    return { ctx: { session } as never, calls, count: (fn: string) => calls.filter((c) => c.fn === fn).length }
  }

  /** A stored, stuck run: task a (pending or done) in milestone m. */
  function seed(dir: string, taskStatus: "pending" | "done", id = "20260101-000000-outage") {
    const run = path.join(dir, id)
    mkdirSync(run, { recursive: true })
    const st = {
      id,
      title: "X",
      workspace: "/proj",
      managerSession: "ses_m",
      brief: "b",
      integrity: "development",
      phase: "stuck",
      graph: { summary: "", tasks: [{ id: "a", title: "a", goal: "g", files: ["a.py"], deps: [], milestone: "m", acceptance: "ok" }], milestones: [{ id: "m", title: "m", verify: "v" }] },
      tasks: { a: { status: taskStatus, attempts: 0, fixes: 0, summary: taskStatus === "done" ? "done" : undefined } },
      milestones: { m: { verified: false, rounds: 0 } },
      replans: 0,
      auditRounds: 0,
      tokens: 0,
      usage: {},
      sessions: {},
      started: 1,
    }
    writeFileSync(path.join(run, "run.json"), JSON.stringify(st))
    return st
  }

  /** Resumes the stored run and waits for the engine to stop; returns the state it left. */
  async function resumeAndWait(tw: Teamwork) {
    const out = await tw.handle({ action: "resume" }, "ses_m", new AbortController().signal)
    expect(out).toContain("resumed")
    const live = (tw as any).find("ses_m")
    await live.driver
    return live.st
  }

  afterEach(() => resetHealth())

  test("a worker with every candidate down: stuck with the failure as note, no attempt counted, no re-plan", async () => {
    resetHealth()
    const dir = mkdtempSync(path.join(tmpdir(), "tw-outage-"))
    try {
      seed(dir, "pending")
      down(workerModels, "429 budget exceeded")
      const f = fakeCtx()
      const tw = new Teamwork(f.ctx, config(dir), () => {})
      const st = await resumeAndWait(tw)
      expect(st.phase).toBe("stuck")
      expect(st.note).toContain("low-tier")
      expect(st.note).toContain("siemens/w1: ")
      expect(st.note).toContain("siemens-llm/w2: ")
      expect(st.note).toContain("No lower-tier model is used")
      expect(st.tasks.a.status).toBe("pending")
      expect(st.tasks.a.attempts).toBe(0)
      // No attempt ran, so the task carries no failure note (a resumed worker prompt must not say "previous attempt did not finish").
      expect(st.tasks.a.note).toBeUndefined()
      expect(st.replans).toBe(0)
      // No orchestrator (re-plan) and no worker session was created or prompted.
      expect(f.calls.length).toBe(0)
      // Nothing was written as a failure the user would have to resume from: the stored run says the same.
      const stored = JSON.parse(readFileSync(path.join(dir, "20260101-000000-outage", "run.json"), "utf8"))
      expect(stored.phase).toBe("stuck")
      expect(stored.tasks.a.status).toBe("pending")
      expect(stored.tasks.a.attempts).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a critic/challenger gate with every candidate down: stuck, milestone not failed, no re-plan", async () => {
    resetHealth()
    const dir = mkdtempSync(path.join(tmpdir(), "tw-outage-"))
    try {
      seed(dir, "done")
      down(criticModels, "503 provider down")
      const f = fakeCtx()
      const tw = new Teamwork(f.ctx, config(dir), () => {})
      const st = await resumeAndWait(tw)
      expect(st.phase).toBe("stuck")
      expect(st.note).toContain("mid-tier")
      expect(st.note).toContain("siemens/c1: ")
      expect(st.milestones.m.failed).toBeFalsy()
      expect(st.milestones.m.verified).toBe(false)
      expect(st.milestones.m.rounds).toBe(0)
      expect(st.tasks.a.status).toBe("done")
      expect(st.replans).toBe(0)
      expect(f.calls.length).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("resume after an outage tries the same task again, and the run finishes", async () => {
    resetHealth()
    const dir = mkdtempSync(path.join(tmpdir(), "tw-outage-"))
    try {
      seed(dir, "pending")
      down(workerModels)
      const f = fakeCtx()
      const tw = new Teamwork(f.ctx, config(dir), () => {})
      const first = await resumeAndWait(tw)
      expect(first.phase).toBe("stuck")
      expect(first.tasks.a.attempts).toBe(0)
      expect(f.calls.length).toBe(0)
      // The providers are back (the cooldown is over): resume tries the same task again, on its first attempt.
      resetHealth()
      const st = await resumeAndWait(tw)
      expect(st.tasks.a.status).toBe("done")
      expect(st.tasks.a.attempts).toBe(1)
      expect(st.milestones.m.verified).toBe(true)
      expect(st.phase).toBe("done")
      expect(st.note).toBeUndefined()
      expect(st.replans).toBe(0)
      const created = f.calls.filter((c) => c.fn === "create").map((c) => c.arg.title)
      expect(created).toContain("teamwork: a")
      expect(created.filter((t) => t === "teamwork: a").length).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
