import { afterEach, describe, expect, test } from "bun:test"
import { agentId } from "../src/agents.ts"
import { DEFAULTS, merge, modelLabel, parseModel, type Config } from "../src/config.ts"
import { registerFallback } from "../src/fallback.ts"
import { HealthTracker, health, resetHealth } from "../src/health.ts"
import { allDownMessage, candidates, errorText, nextHealthy } from "../src/routing.ts"
import { beginRun, runs } from "../src/runtime.ts"
import { runAgent } from "../src/run.ts"

const MIN = 60_000

/** A fake clock and a tracker on it: no real timers anywhere. */
function clock() {
  runs.clear()
  let t = 5_000_000
  const tracker = new HealthTracker(() => t)
  tracker.configure(DEFAULTS.routing)
  return { tracker, advance: (minutes: number) => (t += minutes * MIN) }
}

const configWith = (agents: Config["agents"]): Config => merge(DEFAULTS, { agents })

const ref = (spec: string) => parseModel(spec)
const labels = (list: { providerID: string; id: string }[]) => list.map((m) => `${m.providerID}/${m.id}`)

type Script = (model: string, prompt: number) => "ok" | "fail"

/**
 * A fake `ctx.session`: every call is recorded, nothing is real. A prompt "runs" on the session's current model:
 * `script` says whether that model answers (the worker reports) or fails (outcome "failed" with an error text).
 */
function fakeCtx(script: Script, opts: { abortOnFailedGet?: AbortController; startModel?: string } = {}) {
  const calls: { fn: string; arg: any }[] = []
  const sessions = new Map<string, { model: any; outcome?: string; error?: string; prompts: number }>()
  let n = 0
  const hooks: Record<string, (event: any) => Promise<void> | void> = {}
  const session = {
    async create(arg: any) {
      calls.push({ fn: "create", arg })
      const id = `s${++n}`
      sessions.set(id, { model: arg.model, prompts: 0 })
      return { id }
    },
    async get(arg: any) {
      calls.push({ fn: "get", arg })
      const s = sessions.get(arg.sessionID)!
      if (s.outcome === "failed" && opts.abortOnFailedGet) opts.abortOnFailedGet.abort()
      return { model: s.model, outcome: s.outcome, error: s.error ? { message: s.error } : undefined, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }
    },
    async prompt(arg: any) {
      calls.push({ fn: "prompt", arg })
      const s = sessions.get(arg.sessionID)!
      s.prompts++
      const label = `${s.model.providerID}/${s.model.id}`
      if (script(label, s.prompts) === "ok") {
        s.outcome = "succeeded"
        s.error = undefined
        const run = runs.get(arg.sessionID)
        if (run) run.report = { status: "done", summary: "s", content: "c" }
      } else {
        s.outcome = "failed"
        s.error = `503 ${label} unavailable`
      }
    },
    async wait(arg: any) {
      calls.push({ fn: "wait", arg })
    },
    async interrupt(arg: any) {
      calls.push({ fn: "interrupt", arg })
    },
    async switchModel(arg: any) {
      calls.push({ fn: "switchModel", arg })
      const s = sessions.get(arg.sessionID)
      if (s) s.model = arg.model
    },
    async hook(name: string, fn: (event: any) => Promise<void> | void) {
      hooks[name] = fn
    },
  }
  if (opts.startModel) sessions.set("resumed", { model: ref(opts.startModel), prompts: 0 })
  const of = (fn: string) => calls.filter((c) => c.fn === fn).map((c) => c.arg)
  return { ctx: { session } as never, session, calls, of, hooks, sessions }
}

const input = (role: any, extra: object = {}) => ({
  role,
  mode: "code" as never,
  parentID: "parent",
  title: "t",
  prompt: "go",
  signal: new AbortController().signal,
  ...extra,
})

const noPause = async () => {}
const quiet = () => {}

afterEach(() => {
  resetHealth()
  runs.clear()
})

const workerModels = ["fuse-kimi/kimi-k2.6", "fuse-glm/glm-5", "siemens/claude-sonnet-5-5", "siemens/claude-haiku-5-5"]

describe("routing helpers", () => {
  test("candidates keeps the configured order and drops benched models", () => {
    const { tracker } = clock()
    const config = configWith({ worker: { model: workerModels } })
    expect(labels(candidates(config, "worker", tracker))).toEqual(workerModels)
    tracker.fail(ref(workerModels[1]), "429")
    expect(labels(candidates(config, "worker", tracker))).toEqual([workerModels[0], workerModels[2], workerModels[3]])
  })

  test("nextHealthy looks only after the current model and skips benched ones", () => {
    const { tracker } = clock()
    const config = configWith({ worker: { model: ["siemens/a", "siemens-llm/b", "github-copilot/c", "siemens-llm/d"] } })
    tracker.fail(ref("siemens-llm/b"), "500")
    expect(nextHealthy(config, "worker", ref("siemens/a"), tracker)).toEqual(ref("github-copilot/c"))
    expect(nextHealthy(config, "worker", ref("github-copilot/c"), tracker)).toEqual(ref("siemens-llm/d"))
    expect(nextHealthy(config, "worker", ref("siemens-llm/d"), tracker)).toBeUndefined()
  })

  test("allDownMessage names the tier, every provider failure, and says no lower tier is used", () => {
    const { tracker } = clock()
    const config = configWith({ architect: { model: ["fuse-kimi/k", "siemens/s"] } })
    tracker.fail(ref("fuse-kimi/k"), "budget exceeded")
    tracker.fail(ref("siemens/s"), "timeout")
    const msg = allDownMessage(config, "architect", tracker)
    expect(msg).toContain("high-tier")
    expect(msg).toContain("fuse-kimi/k: budget exceeded")
    expect(msg).toContain("siemens/s: timeout")
    expect(msg).toContain("No lower-tier model is used")
  })

  test("errorText reads strings, messages and nested data, and falls back", () => {
    expect(errorText("boom")).toBe("boom")
    expect(errorText({ message: "429 quota" })).toBe("429 quota")
    expect(errorText({ _tag: "ApiError", data: { message: "bad key" } })).toBe("ApiError: bad key")
    expect(errorText(undefined)).toBe("request failed")
    expect(errorText({})).toBe("request failed")
  })
})

describe("R4: a new session never starts on a dead provider", () => {
  test("with the fuse group down a worker lands on a Siemens model", async () => {
    const { tracker } = clock()
    tracker.fail(ref("fuse-kimi/kimi-k2.6"), "budget cap")
    tracker.fail(ref("fuse-glm/glm-5"), "budget cap")
    expect(tracker.isGroupDown("fuse")).toBe(true)
    const f = fakeCtx(() => "ok")
    const res = await runAgent(f.ctx, configWith({ worker: { model: workerModels } }), input("worker"), quiet, tracker, noPause)
    expect(res.end).toBe("report")
    expect(f.of("create").length).toBe(1)
    expect(f.of("create")[0].model).toEqual(ref("siemens/claude-sonnet-5-5"))
    expect(f.of("create")[0].agent).toBe(agentId(DEFAULTS, "worker"))
    expect(f.of("switchModel")).toEqual([])
    expect(res.usage.model).toBe("siemens/claude-sonnet-5-5")
  })

  test("a fuse model that never failed is skipped too while its group is down", async () => {
    const { tracker } = clock()
    tracker.fail(ref("fuse-kimi/kimi-k2.6"), "budget cap")
    tracker.fail(ref("fuse-glm/glm-5"), "budget cap")
    const f = fakeCtx(() => "ok")
    const models = ["fuse-minimax/m3", "siemens/claude-sonnet-5-5"]
    await runAgent(f.ctx, configWith({ worker: { model: models } }), input("worker"), quiet, tracker, noPause)
    expect(f.of("create")[0].model).toEqual(ref("siemens/claude-sonnet-5-5"))
  })

  test("one failed fuse model alone does not bench the group: the next fuse model is used", async () => {
    const { tracker } = clock()
    tracker.fail(ref("fuse-kimi/kimi-k2.6"), "500")
    const f = fakeCtx(() => "ok")
    await runAgent(f.ctx, configWith({ worker: { model: workerModels } }), input("worker"), quiet, tracker, noPause)
    expect(f.of("create")[0].model).toEqual(ref("fuse-glm/glm-5"))
  })

  test("a resumed session whose model is down moves to a healthy one before it is prompted", async () => {
    const { tracker } = clock()
    tracker.fail(ref("fuse-kimi/kimi-k2.6"), "budget cap")
    tracker.fail(ref("fuse-glm/glm-5"), "budget cap")
    const f = fakeCtx(() => "ok", { startModel: "fuse-kimi/kimi-k2.6" })
    const res = await runAgent(f.ctx, configWith({ worker: { model: workerModels } }), input("worker", { sessionID: "resumed" }), quiet, tracker, noPause)
    expect(res.end).toBe("report")
    expect(f.of("create")).toEqual([])
    expect(f.of("switchModel")[0].model).toEqual(ref("siemens/claude-sonnet-5-5"))
    const order = f.calls.map((c) => c.fn)
    expect(order.indexOf("switchModel")).toBeLessThan(order.indexOf("prompt"))
  })

  test("a new session whose model cannot be read back is still tracked as the model it was created on", async () => {
    const { tracker } = clock()
    tracker.fail(ref("fuse-kimi/kimi-k2.6"), "500")
    const f = fakeCtx((m) => (m === "fuse-glm/glm-5" ? "fail" : "ok"))
    const get = f.session.get.bind(f.session)
    f.session.get = async (arg: any) => ({ ...(await get(arg)), model: undefined })
    const res = await runAgent(f.ctx, configWith({ worker: { model: workerModels } }), input("worker"), quiet, tracker, noPause)
    expect(res.end).toBe("report")
    expect(f.of("create")[0].model).toEqual(ref("fuse-glm/glm-5"))
    expect(tracker.isHealthy(ref("fuse-glm/glm-5"))).toBe(false)
    expect(f.of("switchModel").map((a: any) => `${a.model.providerID}/${a.model.id}`)).toEqual(["siemens/claude-sonnet-5-5"])
  })

  test("a resumed session on a healthy model is left alone", async () => {
    const { tracker } = clock()
    const f = fakeCtx(() => "ok", { startModel: "siemens/claude-sonnet-5-5" })
    await runAgent(f.ctx, configWith({ worker: { model: workerModels } }), input("worker", { sessionID: "resumed" }), quiet, tracker, noPause)
    expect(f.of("switchModel")).toEqual([])
  })

  test("a resumed session on a model outside the role's list moves to the first healthy listed model", async () => {
    const { tracker } = clock()
    const config = configWith({ worker: { model: ["fuse-kimi/k", "siemens/s"] } })
    const f = fakeCtx(() => "ok", { startModel: "siemens/foreign" })
    const res = await runAgent(f.ctx, config, input("worker", { sessionID: "resumed" }), quiet, tracker, noPause)
    expect(res.end).toBe("report")
    expect(f.of("switchModel").map((a) => modelLabel(a.model))).toEqual(["fuse-kimi/k"])
    const order = f.calls.map((c) => c.fn)
    expect(order.indexOf("switchModel")).toBeLessThan(order.indexOf("prompt"))
    expect(res.usage.model).toBe("fuse-kimi/k")
  })

  test("a failure after resuming from a foreign model is never blamed on a listed model that was not prompted", async () => {
    const { tracker } = clock()
    const config = configWith({ worker: { model: ["fuse-kimi/k", "siemens/s"] } })
    // the foreign model fails on every prompt, listed models answer: nothing listed is benched
    const f = fakeCtx((model) => (model === "siemens/foreign" ? "fail" : "ok"), { startModel: "siemens/foreign" })
    await runAgent(f.ctx, config, input("worker", { sessionID: "resumed" }), quiet, tracker, noPause)
    expect(tracker.isHealthy(ref("fuse-kimi/k"))).toBe(true)
    expect(tracker.isHealthy(ref("siemens/foreign"))).toBe(true)
    // every listed model fails: each is benched with its own error, the foreign one never
    const g = fakeCtx(() => "fail", { startModel: "siemens/foreign" })
    const res = await runAgent(g.ctx, config, input("worker", { sessionID: "resumed" }), quiet, tracker, noPause)
    expect(res.end).toBe("model")
    expect(tracker.status(ref("fuse-kimi/k")).reason).toBe("503 fuse-kimi/k unavailable")
    expect(tracker.status(ref("siemens/s")).reason).toBe("503 siemens/s unavailable")
    expect(tracker.isHealthy(ref("siemens/foreign"))).toBe(true)
  })

  test("a resumed session with every model down ends without prompting", async () => {
    const { tracker } = clock()
    const config = configWith({ worker: { model: ["fuse-kimi/k", "siemens/s"] } })
    tracker.fail(ref("fuse-kimi/k"), "budget cap")
    tracker.fail(ref("siemens/s"), "timeout")
    const f = fakeCtx(() => "ok", { startModel: "fuse-kimi/k" })
    const res = await runAgent(f.ctx, config, input("worker", { sessionID: "resumed" }), quiet, tracker, noPause)
    expect(res.end).toBe("model")
    expect(f.of("prompt")).toEqual([])
    expect(runs.size).toBe(0)
  })
})

describe("R4: a mid-session failure switches to the next healthy same-tier candidate", () => {
  test("a benched model in between is skipped and the failure is recorded with its error text", async () => {
    const { tracker } = clock()
    const config = configWith({ worker: { model: ["siemens/s1", "siemens/s2", "siemens-llm/l1"] } })
    tracker.fail(ref("siemens/s2"), "500 earlier")
    // s2 benched alone: group siemens is not down yet. s1 fails now -> group siemens down (two different models).
    const f = fakeCtx((model) => (model === "siemens-llm/l1" ? "ok" : "fail"))
    const res = await runAgent(f.ctx, config, input("worker"), quiet, tracker, noPause)
    expect(res.end).toBe("report")
    expect(f.of("create")[0].model).toEqual(ref("siemens/s1"))
    expect(f.of("switchModel").map((a) => modelLabel(a.model))).toEqual(["siemens-llm/l1"])
    expect(tracker.status(ref("siemens/s1")).reason).toBe("503 siemens/s1 unavailable")
    expect(tracker.isGroupDown("siemens")).toBe(true)
    expect(res.usage.model).toBe("siemens-llm/l1")
  })

  test("a fuse model fails and the next healthy candidate (a Siemens one) takes over", async () => {
    const { tracker } = clock()
    const f = fakeCtx((model) => (model.startsWith("fuse") ? "fail" : "ok"))
    const res = await runAgent(f.ctx, configWith({ worker: { model: workerModels } }), input("worker"), quiet, tracker, noPause)
    expect(res.end).toBe("report")
    // kimi fails -> glm is tried next (group not down after one failure) -> glm fails -> both benched -> siemens.
    expect(f.of("switchModel").map((a) => modelLabel(a.model))).toEqual(["fuse-glm/glm-5", "siemens/claude-sonnet-5-5"])
    expect(tracker.isGroupDown("fuse")).toBe(true)
    // a following session never starts on fuse
    const f2 = fakeCtx(() => "ok")
    await runAgent(f2.ctx, configWith({ worker: { model: workerModels } }), input("worker"), quiet, tracker, noPause)
    expect(f2.of("create")[0].model).toEqual(ref("siemens/claude-sonnet-5-5"))
  })

  test("a resumed session on the LAST model that fails goes back to an earlier healthy candidate", async () => {
    const { tracker } = clock()
    const config = configWith({ worker: { model: ["fuse-kimi/k", "siemens/s", "siemens-llm/l"] } })
    const f = fakeCtx((model) => (model === "siemens-llm/l" ? "fail" : "ok"), { startModel: "siemens-llm/l" })
    const res = await runAgent(f.ctx, config, input("worker", { sessionID: "resumed" }), quiet, tracker, noPause)
    expect(res.end).toBe("report")
    expect(f.of("switchModel").map((a) => modelLabel(a.model))).toEqual(["fuse-kimi/k"])
  })

  test("a provider that recovers during the run is tried when the later ones have failed", async () => {
    const { tracker, advance } = clock()
    const config = configWith({ worker: { model: ["fuse-a/m1", "siemens/s1"] } })
    tracker.fail(ref("fuse-a/m1"), "budget cap")
    const f = fakeCtx((model) => {
      if (model !== "siemens/s1") return "ok"
      advance(11) // the fuse cooldown ends while s1 is failing
      return "fail"
    })
    const res = await runAgent(f.ctx, config, input("worker"), quiet, tracker, noPause)
    expect(res.end).toBe("report")
    expect(f.of("create")[0].model).toEqual(ref("siemens/s1"))
    expect(f.of("switchModel").map((a) => modelLabel(a.model))).toEqual(["fuse-a/m1"])
  })

  test("a model is not tried twice in one run: the run ends once every model has failed", async () => {
    const { tracker } = clock()
    const config = configWith({ worker: { model: ["fuse-kimi/k", "siemens/s", "siemens-llm/l"] } })
    const f = fakeCtx(() => "fail", { startModel: "siemens/s" })
    const res = await runAgent(f.ctx, config, input("worker", { sessionID: "resumed" }), quiet, tracker, noPause)
    expect(res.end).toBe("model")
    expect(f.of("prompt").length).toBe(3)
    expect(res.failure).toContain("mid-tier")
  })

  test("health is shared: a failure seen by one worker keeps a parallel worker off that model", async () => {
    const { tracker } = clock()
    const config = configWith({ worker: { model: ["fuse-kimi/k", "fuse-glm/g", "siemens/s"] } })
    const a = fakeCtx((model) => (model === "fuse-kimi/k" ? "fail" : "ok"))
    const b = fakeCtx(() => "ok")
    await runAgent(a.ctx, config, input("worker"), quiet, tracker, noPause)
    await runAgent(b.ctx, config, input("worker"), quiet, tracker, noPause)
    expect(b.of("create")[0].model).toEqual(ref("fuse-glm/g"))
  })
})

describe("R5: every same-tier candidate is down", () => {
  test("at the start no session is created and the failure names the tier and each provider", async () => {
    const { tracker } = clock()
    const config = configWith({ worker: { model: ["fuse-kimi/k", "siemens/s"] } })
    tracker.fail(ref("fuse-kimi/k"), "budget exceeded")
    tracker.fail(ref("siemens/s"), "connection refused")
    const f = fakeCtx(() => "ok")
    const res = await runAgent(f.ctx, config, input("worker"), quiet, tracker, noPause)
    expect(res.end).toBe("model")
    expect(f.calls).toEqual([])
    expect(res.sessionID).toBeUndefined()
    expect(res.failure).toContain("mid")
    expect(res.failure).toContain("fuse-kimi/k: budget exceeded")
    expect(res.failure).toContain("siemens/s: connection refused")
    expect(res.failure).toContain("No lower-tier model is used")
    expect(res.usage).toEqual({ prompts: 0, tools: {}, input: 0, cacheRead: 0, output: 0 })
  })

  test("mid-session: the last candidate fails, the run ends with end 'model' and never switches to a lower tier", async () => {
    const { tracker } = clock()
    // worker's own list holds only mid-tier models; the intern (low tier) list must never be consulted
    const config = configWith({
      worker: { model: ["fuse-kimi/k", "siemens/s"] },
      intern: { model: ["siemens/cheap-low-tier"] },
    })
    const f = fakeCtx(() => "fail")
    const res = await runAgent(f.ctx, config, input("worker"), quiet, tracker, noPause)
    expect(res.end).toBe("model")
    expect(res.failure).toContain("mid-tier")
    expect(res.failure).toContain("fuse-kimi/k: 503 fuse-kimi/k unavailable")
    expect(res.failure).toContain("siemens/s: 503 siemens/s unavailable")
    expect(f.of("switchModel").map((a) => modelLabel(a.model))).toEqual(["siemens/s"])
    expect(f.of("prompt").length).toBe(2)
    expect(runs.size).toBe(0)
  })

  test("an architect (high tier) names the high tier", async () => {
    const { tracker } = clock()
    const config = configWith({ architect: { model: ["siemens/opus"] } })
    tracker.fail(ref("siemens/opus"), "quota")
    const res = await runAgent(fakeCtx(() => "ok").ctx, config, input("architect"), quiet, tracker, noPause)
    expect(res.end).toBe("model")
    expect(res.failure).toContain("high-tier")
  })

  test("a user stop is not recorded as a provider failure and switches nothing", async () => {
    const { tracker } = clock()
    const abort = new AbortController()
    const config = configWith({ worker: { model: ["fuse-kimi/k", "siemens/s"] } })
    const f = fakeCtx(() => "fail", { abortOnFailedGet: abort })
    const res = await runAgent(f.ctx, config, input("worker", { signal: abort.signal }), quiet, tracker, noPause)
    expect(res.end).toBe("aborted")
    expect(tracker.isHealthy(ref("fuse-kimi/k"))).toBe(true)
    expect(f.of("switchModel")).toEqual([])
  })

  for (const kind of ["timeout", "stall"] as const) {
    test(`a ${kind} ended by the watchdog benches the model, so the next session starts elsewhere`, async () => {
      const { tracker } = clock()
      const limits = kind === "timeout" ? { callMinutes: { default: 0.0001, developer: 0.0001 } } : { stallMinutes: 0.0001 }
      const config = merge(DEFAULTS, { limits, agents: { worker: { model: ["fuse-a/w1", "siemens/w2"] } } })
      const f = fakeCtx(() => "ok")
      // The session never goes idle: the watchdog (checked every 1 ms here) ends the call.
      f.session.wait = () => new Promise(() => {})
      const res = await runAgent(f.ctx, config, input("worker"), quiet, tracker, noPause, 1)
      expect(res.end).toBe(kind)
      expect(tracker.isHealthy(ref("fuse-a/w1"))).toBe(false)
      expect(tracker.status(ref("fuse-a/w1")).reason).toBe(res.failure)
      const next = fakeCtx(() => "ok")
      await runAgent(next.ctx, config, input("worker"), quiet, tracker, noPause)
      expect(next.of("create")[0].model).toEqual(ref("siemens/w2"))
    })
  }

  test("a user stop during a hang records nothing", async () => {
    const { tracker } = clock()
    const ac = new AbortController()
    const f = fakeCtx(() => "ok")
    f.session.wait = () => new Promise(() => {})
    setTimeout(() => ac.abort(), 5)
    const res = await runAgent(f.ctx, configWith({ worker: { model: ["fuse-a/w1", "siemens/w2"] } }), input("worker", { signal: ac.signal }), quiet, tracker, noPause, 1)
    expect(res.end).toBe("aborted")
    expect(tracker.isHealthy(ref("fuse-a/w1"))).toBe(true)
  })

  test("cooldown expiry brings the provider back", async () => {
    const { tracker, advance } = clock()
    const config = configWith({ worker: { model: ["fuse-kimi/k", "siemens/s"] } })
    tracker.fail(ref("fuse-kimi/k"), "budget exceeded")
    tracker.fail(ref("siemens/s"), "timeout")
    expect((await runAgent(fakeCtx(() => "ok").ctx, config, input("worker"), quiet, tracker, noPause)).end).toBe("model")
    advance(9)
    expect(candidates(config, "worker", tracker)).toEqual([])
    advance(2)
    const f = fakeCtx(() => "ok")
    const res = await runAgent(f.ctx, config, input("worker"), quiet, tracker, noPause)
    expect(res.end).toBe("report")
    expect(f.of("create")[0].model).toEqual(ref("fuse-kimi/k"))
  })
})

describe("R4: manager and sentinel fallback respect health", () => {
  const event = (agent: string, sessionID: string, model: string, attempt = 3) => ({
    sessionID,
    agent,
    model: ref(model),
    error: { message: `429 ${model} quota` },
    attempt,
    decision: { retry: true, delay: 5 } as any,
  })

  test("the backup is the next healthy model and the failing model is recorded with its error text", async () => {
    const { tracker } = clock()
    const config = configWith({ manager: { model: ["fuse-kimi/k", "fuse-glm/g", "siemens/s"] } })
    const f = fakeCtx(() => "ok")
    await registerFallback(f.ctx, config, quiet, tracker)
    const manager = agentId(config, "manager")
    const e1 = event(manager, "m1", "fuse-kimi/k")
    await f.hooks.retry(e1)
    expect(f.of("switchModel")[0].model).toEqual(ref("fuse-glm/g"))
    expect(e1.decision).toEqual({ retry: true, delay: 1000 })
    expect(tracker.status(ref("fuse-kimi/k")).reason).toContain("429 fuse-kimi/k quota")
    // glm fails too: the fuse group is down, so the backup is Siemens, not another fuse model
    const e2 = event(manager, "m2", "fuse-glm/g")
    await f.hooks.retry(e2)
    expect(f.of("switchModel")[1].model).toEqual(ref("siemens/s"))
    expect(tracker.isGroupDown("fuse")).toBe(true)
  })

  test("a benched model is not chosen as the sentinel's backup", async () => {
    const { tracker } = clock()
    const config = configWith({ manager: { model: ["fuse-kimi/k", "siemens/a", "siemens-llm/b"] } })
    tracker.fail(ref("siemens/a"), "500")
    const f = fakeCtx(() => "ok")
    await registerFallback(f.ctx, config, quiet, tracker)
    const sentinel = agentId(config, "sentinel") // sentinel falls back to the manager's models
    await f.hooks.retry(event(sentinel, "t1", "fuse-kimi/k"))
    expect(f.of("switchModel")[0].model).toEqual(ref("siemens-llm/b"))
  })

  test("with no healthy backup the decision is left unchanged and allDownMessage is logged", async () => {
    const { tracker } = clock()
    const config = configWith({ manager: { model: ["fuse-kimi/k", "siemens/s"] } })
    tracker.fail(ref("siemens/s"), "timeout")
    const logs: string[] = []
    const f = fakeCtx(() => "ok")
    await registerFallback(f.ctx, config, (m) => logs.push(m), tracker)
    const e = event(agentId(config, "manager"), "m1", "fuse-kimi/k")
    await f.hooks.retry(e)
    expect(f.of("switchModel")).toEqual([])
    expect(e.decision).toEqual({ retry: true, delay: 5 })
    expect(logs.join("\n")).toContain("mid-tier")
    expect(logs.join("\n")).toContain("siemens/s: timeout")
  })

  test("short waits are ignored and worker sessions still stop retrying", async () => {
    const { tracker } = clock()
    const config = configWith({ manager: { model: ["fuse-kimi/k", "siemens/s"] }, worker: { model: ["fuse-kimi/k", "siemens/s"] } })
    const f = fakeCtx(() => "ok")
    await registerFallback(f.ctx, config, quiet, tracker)
    const early = event(agentId(config, "manager"), "m1", "fuse-kimi/k", 1)
    await f.hooks.retry(early)
    expect(tracker.isHealthy(ref("fuse-kimi/k"))).toBe(true)
    expect(early.decision).toEqual({ retry: true, delay: 5 })
    beginRun("w1", { role: "worker", mode: "code" as never, toolLimit: 1, signal: new AbortController().signal })
    const w = event(agentId(config, "worker"), "w1", "fuse-kimi/k")
    await f.hooks.retry(w)
    expect(w.decision).toEqual({ retry: false })
    expect(f.of("switchModel")).toEqual([])
    expect(tracker.status(ref("fuse-kimi/k")).reason).toContain("429")
  })
})

describe("R6: a config without routing keys behaves as before", () => {
  const legacy = (agents: Config["agents"]): Config => {
    const c = configWith(agents) as Partial<Config>
    delete c.routing
    return c as Config
  }

  test("the first model starts the session and failures switch in list order", async () => {
    const { tracker } = clock()
    const config = legacy({ worker: { model: ["p1/a", "p2/b", "p3/c"] } })
    expect(config.routing).toBeUndefined()
    const f = fakeCtx((model) => (model === "p3/c" ? "ok" : "fail"))
    const res = await runAgent(f.ctx, config, input("worker"), quiet, tracker, noPause)
    expect(res.end).toBe("report")
    expect(f.of("create")[0].model).toEqual(ref("p1/a"))
    expect(f.of("switchModel").map((a) => modelLabel(a.model))).toEqual(["p2/b", "p3/c"])
    expect(f.of("prompt").map((a) => a.text)).toEqual([
      "go",
      "The previous model request failed. Continue the task where it stopped, and finish by calling `report`.",
      "The previous model request failed. Continue the task where it stopped, and finish by calling `report`.",
    ])
  })

  test("with no failure the run is a single create and prompt on the first model", async () => {
    const { tracker } = clock()
    const f = fakeCtx(() => "ok")
    const res = await runAgent(f.ctx, legacy({ worker: { model: "p1/a" } }), input("worker"), quiet, tracker, noPause)
    expect(res.end).toBe("report")
    expect(f.of("create").length).toBe(1)
    expect(f.of("prompt").length).toBe(1)
    expect(f.of("switchModel")).toEqual([])
    expect(res.usage.model).toBe("p1/a")
  })

  test("when every model fails the run ends with end 'model' (as before)", async () => {
    const { tracker } = clock()
    const f = fakeCtx(() => "fail")
    const res = await runAgent(f.ctx, legacy({ worker: { model: ["p1/a", "p2/b"] } }), input("worker"), quiet, tracker, noPause)
    expect(res.end).toBe("model")
    expect(res.failure).toContain("p1/a")
    expect(res.failure).toContain("p2/b")
  })

  test("a role with no model still ends with end 'config'", async () => {
    const res = await runAgent(fakeCtx(() => "ok").ctx, legacy({}), input("worker"), quiet, clock().tracker, noPause)
    expect(res.end).toBe("config")
  })

  test("the manager backup is still the first other model", async () => {
    const { tracker } = clock()
    const config = legacy({ manager: { model: ["p1/a", "p2/b", "p3/c"] } })
    const f = fakeCtx(() => "ok")
    await registerFallback(f.ctx, config, quiet, tracker)
    const e = { sessionID: "m1", agent: agentId(config, "manager"), model: ref("p2/b"), error: undefined, attempt: 3, decision: { retry: true, delay: 5 } as any }
    await f.hooks.retry(e)
    expect(f.of("switchModel")[0].model).toEqual(ref("p1/a"))
    expect(e.decision).toEqual({ retry: true, delay: 1000 })
  })

  test("cooldownMinutes 0 turns health off: nothing is ever benched", async () => {
    const t = new HealthTracker(() => 1)
    t.configure({ ...DEFAULTS.routing, cooldownMinutes: 0 })
    const config = configWith({ worker: { model: ["fuse-kimi/k", "siemens/s"] } })
    t.fail(ref("fuse-kimi/k"), "x")
    expect(labels(candidates(config, "worker", t))).toEqual(["fuse-kimi/k", "siemens/s"])
  })

  test("the shared singleton starts empty", () => {
    expect(health.isHealthy(ref("fuse-kimi/k"))).toBe(true)
  })
})
