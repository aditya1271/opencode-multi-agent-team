import { describe, expect, test } from "bun:test"
import { DEFAULTS, merge, tierOf, type RoutingConfig } from "../src/config.ts"
import { HealthTracker, health, resetHealth } from "../src/health.ts"

const MIN = 60_000

/** A fake clock and a tracker on it: no real timers anywhere. */
function setup(routing: RoutingConfig = DEFAULTS.routing) {
  let t = 1_000_000
  const h = new HealthTracker(() => t)
  h.configure(routing)
  return { h, advance: (minutes: number) => (t += Math.round(minutes * MIN)), at: () => t }
}

const kimi = { providerID: "fuse-kimi", id: "kimi-k2.6" }
const glm = { providerID: "fuse-glm", id: "glm-5" }
const sonnet = { providerID: "siemens", id: "claude-sonnet-5-5" }
const haiku = { providerID: "siemens", id: "claude-haiku-5-5" }
const llm = { providerID: "siemens-llm", id: "gpt-6" }
const copilot = { providerID: "github-copilot", id: "gpt-5" }

/** A fake provider: calls fail until it is "fixed"; the caller reports failures to the tracker like the router does. */
const fakeProvider = (h: HealthTracker, model: { providerID: string; id: string }, error: string) => {
  const state = { down: true, calls: 0 }
  return {
    state,
    call: () => {
      if (!h.isHealthy(model)) return "skipped"
      state.calls++
      if (state.down) {
        h.fail(model, error)
        return "failed"
      }
      return "ok"
    },
  }
}

describe("health: single model", () => {
  test("a fresh model is healthy", () => {
    const { h } = setup()
    expect(h.isHealthy(kimi)).toBe(true)
    expect(h.status(kimi).healthy).toBe(true)
  })
  test("a failure benches the model for 10 minutes, then it is tried again", () => {
    const { h, advance, at } = setup()
    const start = at()
    h.fail(kimi, "HTTP 503")
    expect(h.isHealthy(kimi)).toBe(false)
    const s = h.status(kimi)
    expect(s.healthy).toBe(false)
    expect(s.reason).toBe("HTTP 503")
    expect(s.until).toBe(start + 10 * MIN)
    advance(9.9)
    expect(h.isHealthy(kimi)).toBe(false)
    advance(0.1)
    expect(h.isHealthy(kimi)).toBe(true)
    expect(h.status(kimi).until).toBe(0)
  })
  test("any kind of failure counts, the reason is kept", () => {
    const { h } = setup()
    for (const [i, reason] of ["timeout after 30m", "ECONNREFUSED", "HTTP 429", "budget exceeded"].entries()) {
      const m = { providerID: `p${i}`, id: "m" }
      h.fail(m, reason)
      expect(h.status(m).reason).toBe(reason)
    }
  })
  test("a model failing again after recovery is benched again", () => {
    const { h, advance } = setup()
    h.fail(sonnet, "HTTP 500")
    advance(10)
    expect(h.isHealthy(sonnet)).toBe(true)
    h.fail(sonnet, "HTTP 500")
    expect(h.isHealthy(sonnet)).toBe(false)
  })
  test("one broken model does not bench its group", () => {
    const { h } = setup()
    h.fail(kimi, "HTTP 500")
    expect(h.isHealthy(kimi)).toBe(false)
    expect(h.isHealthy(glm)).toBe(true)
    expect(h.isGroupDown("fuse")).toBe(false)
  })
  test("the same model failing twice is not a group failure", () => {
    const { h, advance } = setup()
    h.fail(kimi, "HTTP 500")
    advance(3)
    h.fail(kimi, "HTTP 500 again")
    expect(h.isGroupDown("fuse")).toBe(false)
    expect(h.isHealthy(glm)).toBe(true)
    // The second failure restarts the cooldown of that model.
    advance(9)
    expect(h.isHealthy(kimi)).toBe(false)
    advance(1)
    expect(h.isHealthy(kimi)).toBe(true)
  })
  test("failures in different groups do not combine", () => {
    const { h } = setup()
    h.fail(kimi, "x")
    h.fail(sonnet, "x")
    expect(h.isGroupDown("fuse")).toBe(false)
    expect(h.isGroupDown("siemens")).toBe(false)
    expect(h.isHealthy(glm)).toBe(true)
    expect(h.isHealthy(haiku)).toBe(true)
  })
})

describe("health: groups", () => {
  test("groupOf uses the default groups, else the provider id", () => {
    const { h } = setup()
    expect(h.groupOf("fuse-kimi")).toBe("fuse")
    expect(h.groupOf("fuse-glm")).toBe("fuse")
    expect(h.groupOf("siemens")).toBe("siemens")
    expect(h.groupOf("siemens-llm")).toBe("siemens-llm")
    expect(h.groupOf("github-copilot")).toBe("github-copilot")
    expect(h.groupOf("other")).toBe("other")
  })
  test("two different models of one group bench the whole group", () => {
    const { h } = setup()
    h.fail(kimi, "budget exceeded")
    h.fail(glm, "budget exceeded")
    expect(h.isGroupDown("fuse")).toBe(true)
    // A third fuse model that never failed is benched too.
    const third = { providerID: "fuse-qwen", id: "qwen-4" }
    expect(h.isHealthy(third)).toBe(false)
    expect(h.status(third).reason).toContain("group fuse is down")
    // Other groups are fine.
    expect(h.isHealthy(sonnet)).toBe(true)
    expect(h.isGroupDown("siemens")).toBe(false)
  })
  test("two models of the siemens provider bench the siemens group", () => {
    const { h } = setup()
    h.fail(sonnet, "HTTP 500")
    h.fail(haiku, "HTTP 500")
    expect(h.isGroupDown("siemens")).toBe(true)
    expect(h.isHealthy(llm)).toBe(true)
  })
  test("siemens and siemens-llm are separate groups", () => {
    const { h } = setup()
    h.fail(sonnet, "x")
    h.fail(llm, "x")
    expect(h.isGroupDown("siemens")).toBe(false)
    expect(h.isGroupDown("siemens-llm")).toBe(false)
  })
  test("the group stays down until the later cooldown ends, then recovers", () => {
    const { h, advance, at } = setup()
    h.fail(kimi, "x")
    advance(4)
    const second = at()
    h.fail(glm, "x")
    // The first model's own cooldown ends at +10 min; the group lasts until the later expiry (second + 10 min).
    advance(6)
    expect(h.isHealthy(kimi)).toBe(false)
    expect(h.isGroupDown("fuse")).toBe(true)
    expect(h.status(kimi).until).toBe(second + 10 * MIN)
    advance(3.9)
    expect(h.isGroupDown("fuse")).toBe(true)
    expect(h.isHealthy({ providerID: "fuse-qwen", id: "q" })).toBe(false)
    advance(0.1)
    expect(h.isGroupDown("fuse")).toBe(false)
    expect(h.isHealthy(kimi)).toBe(true)
    expect(h.isHealthy(glm)).toBe(true)
  })
  test("failures further apart than the window do not make a group failure", () => {
    const { h, advance } = setup()
    h.fail(kimi, "x")
    advance(10)
    h.fail(glm, "x")
    expect(h.isGroupDown("fuse")).toBe(false)
    expect(h.isHealthy(kimi)).toBe(true)
    expect(h.isHealthy(glm)).toBe(false)
  })
  test("a later failure inside a down group extends it", () => {
    const { h, advance } = setup()
    h.fail(kimi, "x")
    h.fail(glm, "x")
    advance(8)
    h.fail({ providerID: "fuse-qwen", id: "q" }, "x")
    advance(5)
    expect(h.isGroupDown("fuse")).toBe(true)
    advance(5)
    expect(h.isGroupDown("fuse")).toBe(false)
  })
  test("custom groups and cooldown from the config", () => {
    const routing: RoutingConfig = {
      cooldownMinutes: 3,
      groups: { cloud: ["siemens", "github-copilot"], "fuse-a": ["fuse-a*"] },
      tiers: {},
    }
    const { h, advance } = setup(routing)
    expect(h.groupOf("github-copilot")).toBe("cloud")
    expect(h.groupOf("fuse-ab")).toBe("fuse-a")
    // fuse-kimi is not in any custom group here, so it is its own group.
    expect(h.groupOf("fuse-kimi")).toBe("fuse-kimi")
    h.fail(sonnet, "x")
    h.fail(copilot, "x")
    expect(h.isGroupDown("cloud")).toBe(true)
    expect(h.isHealthy(haiku)).toBe(false)
    advance(2.9)
    expect(h.isGroupDown("cloud")).toBe(true)
    advance(0.1)
    expect(h.isGroupDown("cloud")).toBe(false)
    expect(h.isHealthy(sonnet)).toBe(true)
  })
  test("configure replaces the rules for later calls", () => {
    const { h } = setup()
    h.configure({ ...DEFAULTS.routing, groups: { all: ["fuse-*", "siemens"] } })
    h.fail(kimi, "x")
    h.fail(sonnet, "x")
    expect(h.isGroupDown("all")).toBe(true)
  })
})

describe("health: cooldownMinutes 0", () => {
  test("tracking is off: everything stays healthy", () => {
    const { h } = setup({ ...DEFAULTS.routing, cooldownMinutes: 0 })
    h.fail(kimi, "x")
    h.fail(glm, "x")
    expect(h.isHealthy(kimi)).toBe(true)
    expect(h.isHealthy(glm)).toBe(true)
    expect(h.isGroupDown("fuse")).toBe(false)
    expect(h.status(kimi)).toEqual({ healthy: true, reason: "", until: 0 })
  })
})

describe("health: malformed routing config", () => {
  test("a non-numeric cooldownMinutes falls back to the default 10 minutes, never benches forever", () => {
    for (const bad of ["10 min", NaN, null, undefined, Infinity, {}]) {
      const { h, advance } = setup({ ...DEFAULTS.routing, cooldownMinutes: bad as unknown as number })
      h.fail(kimi, "timeout")
      expect(h.isHealthy(kimi)).toBe(false)
      expect(h.status(kimi).until).not.toBe(null)
      advance(10)
      expect(h.isHealthy(kimi)).toBe(true)
      advance(24 * 60)
      expect(h.isHealthy(kimi)).toBe(true)
    }
  })
  test("a null routing section keeps the defaults and configure(null) does not throw", () => {
    const c = merge(DEFAULTS, { routing: null })
    expect(c.routing).toEqual(DEFAULTS.routing)
    const { h } = setup()
    h.configure(null)
    h.configure(undefined)
    h.fail(kimi, "x")
    h.fail(glm, "x")
    expect(h.isGroupDown("fuse")).toBe(true)
  })
  test("malformed groups are ignored", () => {
    const { h } = setup({ ...DEFAULTS.routing, groups: { a: "fuse-*" as unknown as string[], b: [1 as unknown as string, "fuse-*"] } })
    expect(h.groupOf("fuse-kimi")).toBe("b")
  })
})

describe("health: fake failing providers", () => {
  test("a dead provider is called once, then skipped until the cooldown ends and it has recovered", () => {
    const { h, advance } = setup()
    const p = fakeProvider(h, kimi, "HTTP 503")
    expect(p.call()).toBe("failed")
    expect(p.call()).toBe("skipped")
    expect(p.call()).toBe("skipped")
    expect(p.state.calls).toBe(1)
    advance(10)
    // Still broken: tried once more, benched again.
    expect(p.call()).toBe("failed")
    expect(p.call()).toBe("skipped")
    expect(p.state.calls).toBe(2)
    advance(10)
    p.state.down = false
    expect(p.call()).toBe("ok")
    expect(p.call()).toBe("ok")
  })
  test("a budget cap on every fuse model benches all of fuse after two failures", () => {
    const { h } = setup()
    const models = [kimi, glm, { providerID: "fuse-qwen", id: "qwen-4" }, { providerID: "fuse-minimax", id: "m3" }]
    const providers = models.map((m) => fakeProvider(h, m, "budget exceeded"))
    const results = providers.map((p) => p.call())
    expect(results).toEqual(["failed", "failed", "skipped", "skipped"])
    expect(providers[2].state.calls).toBe(0)
    expect(providers[3].state.calls).toBe(0)
  })
})

describe("health: shared singleton and defaults", () => {
  test("the exported tracker is one shared object (parallel workers see each other's failures)", async () => {
    resetHealth()
    const worker = async (m: { providerID: string; id: string }) => health.fail(m, "HTTP 500")
    await Promise.all([worker(kimi), worker(glm)])
    expect(health.isGroupDown("fuse")).toBe(true)
    expect(health.isHealthy({ providerID: "fuse-x", id: "y" })).toBe(false)
    resetHealth()
    expect(health.isHealthy(kimi)).toBe(true)
    expect(health.isGroupDown("fuse")).toBe(false)
  })
  test("a config without a routing key gets the defaults", () => {
    const c = merge(DEFAULTS, { limits: { taskAttempts: 7 } })
    expect(c.routing).toEqual(DEFAULTS.routing)
    expect(c.routing.cooldownMinutes).toBe(10)
    expect(c.routing.groups.fuse).toEqual(["fuse-*"])
    expect(c.routing.groups.siemens).toEqual(["siemens"])
    expect(c.routing.groups["siemens-llm"]).toEqual(["siemens-llm"])
    expect(c.routing.groups["github-copilot"]).toEqual(["github-copilot"])
    const { h } = setup(c.routing)
    h.fail(kimi, "x")
    h.fail(glm, "x")
    expect(h.isGroupDown("fuse")).toBe(true)
  })
  test("routing in a config merges by key: arrays are replaced, other keys are kept", () => {
    const c = merge(DEFAULTS, { routing: { cooldownMinutes: 2, groups: { fuse: ["fuse-kimi"], extra: ["x-*"] }, tiers: { intern: "mid" } } })
    expect(c.routing.cooldownMinutes).toBe(2)
    expect(c.routing.groups.fuse).toEqual(["fuse-kimi"])
    expect(c.routing.groups.extra).toEqual(["x-*"])
    expect(c.routing.groups.siemens).toEqual(["siemens"])
    expect(c.routing.tiers.intern).toBe("mid")
    expect(c.routing.tiers.architect).toBe("high")
  })
  test("tiers: defaults, overrides, and a config with no routing at all", () => {
    expect(tierOf(DEFAULTS, "architect")).toBe("high")
    expect(tierOf(DEFAULTS, "principal")).toBe("high")
    expect(tierOf(DEFAULTS, "orchestrator")).toBe("mid")
    expect(tierOf(DEFAULTS, "auditor")).toBe("high")
    for (const r of ["manager", "sentinel", "lead", "developer", "orchestrator", "reviewer", "critic", "challenger"] as const)
      expect(tierOf(DEFAULTS, r)).toBe("mid")
    expect(tierOf(DEFAULTS, "worker")).toBe("low")
    expect(tierOf(DEFAULTS, "intern")).toBe("low")
    expect(tierOf(merge(DEFAULTS, { routing: { tiers: { worker: "high" } } }), "worker")).toBe("high")
    const bare = { ...DEFAULTS, routing: undefined } as unknown as typeof DEFAULTS
    expect(tierOf(bare, "intern")).toBe("low")
  })
})
