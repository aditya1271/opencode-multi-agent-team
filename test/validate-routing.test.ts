import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { ROLES } from "../src/config.ts"
import { formatReport, main, validate, type CheckResult, type TiersFile, type ValidateInput } from "../scripts/validate-routing.ts"

const root = path.resolve(import.meta.dirname, "..")
const tiers: TiersFile = JSON.parse(readFileSync(path.join(root, "routing", "tiers.json"), "utf8"))
const listing = readFileSync(path.join(root, "routing", "copilot-models.txt"), "utf8").split("\n").map((l) => l.trim()).filter(Boolean)
const COPILOT = "github-copilot/"

/** Built only from tiers.json `order`: the cheapest first candidate from each provider group, kept in global price order. */
function goodAgents(t: TiersFile = tiers): Record<string, { model: string[] }> {
  const agents: Record<string, { model: string[] }> = {}
  for (const role of ROLES) {
    const order = t.order[t.roles[role]]
    const first = (pick: (id: string) => boolean) => order.find(pick)
    const selected = new Set([first((id) => id.startsWith("fuse-")), first((id) => id.startsWith("siemens")), first((id) => id.startsWith(COPILOT))].filter((x): x is string => !!x))
    const model = order.filter((id) => selected.has(id))
    agents[role] = { model }
  }
  return agents
}

const opencodeIds = (t: TiersFile = tiers) => Object.keys(t.models).filter((id) => !id.startsWith(COPILOT))

function input(over: Partial<ValidateInput> = {}): ValidateInput {
  return { tiers, agents: goodAgents(), opencodeModels: opencodeIds(), copilotModels: listing, ...over }
}

const failed = (r: { checks: CheckResult[] }) => r.checks.filter((c) => !c.ok).map((c) => c.id)
const problems = (r: { checks: CheckResult[] }, id: string) => r.checks.find((c) => c.id === id)!.problems.join("\n")
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x))

describe("validate-routing: fixtures built from tiers.json order", () => {
  test("the fixture really has three groups in every tier", () => {
    for (const a of Object.values(goodAgents())) expect(a.model.length).toBeGreaterThanOrEqual(2)
  })

  test("a good config passes all five checks", () => {
    const r = validate(input())
    expect(failed(r)).toEqual([])
    expect(r.ok).toBe(true)
    expect(r.checks.map((c) => c.id)).toEqual(["a", "b", "c", "d", "e"])
    expect(formatReport(r)).toContain("RESULT: PASS")
  })

  test("a model of another tier fails (b) and names the role and the model", () => {
    const agents = goodAgents()
    const high = tiers.order.high.find((id) => id.startsWith("siemens"))!
    agents.developer.model.push(high)
    const r = validate(input({ agents }))
    expect(r.ok).toBe(false)
    expect(failed(r)).toContain("b")
    expect(problems(r, "b")).toContain(`agents.developer.model: ${high} is a high model but developer is a mid role`)
    expect(formatReport(r)).toContain("FAIL (b)")
  })

  test("a lower-tier fallback fails too (no silent drop)", () => {
    const agents = goodAgents()
    agents.architect.model.push(tiers.order.low[0])
    expect(problems(validate(input({ agents })), "b")).toContain("architect")
  })

  test("a role with a single provider group fails (c)", () => {
    const agents = goodAgents()
    agents.intern.model = agents.intern.model.filter((id) => id.startsWith("fuse-"))
    const r = validate(input({ agents }))
    expect(failed(r)).toEqual(["c"])
    expect(problems(r, "c")).toContain("intern")
  })

  test("a role with no models and no fallback has no candidates (c)", () => {
    const agents = goodAgents()
    delete (agents as Record<string, unknown>).intern
    expect(problems(validate(input({ agents })), "c")).toContain("intern: no candidates")
  })

  test("a role without own models takes the list of the role it resembles", () => {
    const agents = goodAgents()
    delete (agents as Record<string, unknown>).worker // inherits developer (mid), same tier
    expect(validate(input({ agents })).ok).toBe(true)
    delete (agents as Record<string, unknown>).developer
    expect(problems(validate(input({ agents })), "c")).toContain("worker (models inherited from developer): no candidates")
  })

  test("a model ID that opencode.json does not have fails (a)", () => {
    const agents = goodAgents()
    agents.manager.model.unshift("fuse-gpt-9/does-not-exist")
    const r = validate(input({ agents }))
    expect(failed(r)).toContain("a")
    expect(problems(r, "a")).toContain("agents.manager.model: fuse-gpt-9/does-not-exist is not a provider/model of opencode.json")
  })

  test("an ID of tiers.json order missing from opencode.json fails (a)", () => {
    const gone = tiers.order.mid.find((id) => id.startsWith("siemens"))!
    const r = validate(input({ opencodeModels: opencodeIds().filter((id) => id !== gone) }))
    expect(failed(r)).toContain("a")
    expect(problems(r, "a")).toContain(`tiers.json order: ${gone}`)
  })

  test("a #variant suffix is ignored when looking the model up", () => {
    const agents = goodAgents()
    agents.architect.model[0] += "#high"
    expect(validate(input({ agents })).ok).toBe(true)
  })

  test("a Copilot ID that is not in the listing fails (d)", () => {
    const agents = goodAgents()
    agents.reviewer.model.push(`${COPILOT}gpt-4`)
    const r = validate(input({ agents }))
    expect(failed(r)).toContain("d")
    expect(problems(r, "d")).toContain("agents.reviewer.model: github-copilot/gpt-4 is not in the Copilot listing")
  })

  test("with an empty listing no Copilot ID may be present (d)", () => {
    const r = validate(input({ copilotModels: [] }))
    expect(failed(r)).toContain("d")
    expect(problems(r, "d")).toContain("the listing is empty")
  })

  test("with an empty listing and no Copilot IDs anywhere (d) passes", () => {
    const t = clone(tiers)
    for (const id of Object.keys(t.models)) if (id.startsWith(COPILOT)) delete t.models[id]
    for (const k of Object.keys(t.order)) t.order[k] = t.order[k].filter((id) => !id.startsWith(COPILOT))
    const r = validate({ tiers: t, agents: goodAgents(t), opencodeModels: opencodeIds(t), copilotModels: [] })
    expect(failed(r)).toEqual([])
  })

  test("Copilot IDs of tiers.json are checked against the listing as well (d)", () => {
    const used = new Set(Object.values(goodAgents()).flatMap((a) => a.model))
    const gone = Object.keys(tiers.models).find((id) => id.startsWith(COPILOT) && !used.has(id))!
    const r = validate(input({ copilotModels: listing.filter((l) => l !== gone) }))
    expect(problems(r, "d")).toContain(`tiers.json: ${gone} is not in the Copilot listing`)
  })

  test("the cheapest Copilot candidate may precede Fuse and Siemens (e)", () => {
    const agents = goodAgents()
    expect(agents.manager.model[0]).toBe("github-copilot/gpt-6-luna")
    expect(failed(validate(input({ agents })))).toEqual([])
  })

  test("a dearer known price before a cheaper one fails across providers (e)", () => {
    const t = clone(tiers)
    const priced = t.order.mid.filter((id) => t.prices[id])
    expect(priced.length).toBeGreaterThanOrEqual(2)
    const [x, y] = [priced[0], priced[1]]
    t.prices[x].in = t.prices[y].in + 1 // x now costs more than y, but is still listed first
    const r = validate({ tiers: t, agents: goodAgents(t), opencodeModels: opencodeIds(t), copilotModels: listing })
    expect(problems(r, "e")).toContain("cheapest first")
  })

  test("an unknown price before a known one fails (e)", () => {
    const t = clone(tiers)
    const known = t.order.mid.find((id) => id.startsWith("fuse-") && t.prices[id])!
    const unknown = t.order.mid.find((id) => id.startsWith("fuse-") && !t.prices[id])!
    t.order.mid = [unknown, ...t.order.mid.filter((id) => id !== unknown)]
    const r = validate({ tiers: t, agents: goodAgents(t), opencodeModels: opencodeIds(t), copilotModels: listing })
    expect(problems(r, "e")).toContain("unknown prices go last")
    expect(known).toBeTruthy()
  })

  test("tiers.json that disagrees with itself fails (b)", () => {
    const t = clone(tiers)
    const id = t.order.low[0]
    t.models[id].tier = "high"
    const r = validate({ tiers: t, agents: goodAgents(t), opencodeModels: opencodeIds(t), copilotModels: listing })
    expect(problems(r, "b")).toContain(`order.low: ${id} is a high model`)
  })

  test("the real tiers.json is well formed on its own", () => {
    const r = validate(input())
    for (const id of ["a", "b", "d", "e"]) expect(problems(r, id)).toBe("")
  })
})

describe("validate-routing: command line", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "validate-routing-"))
  const write = (name: string, data: unknown) => {
    const file = path.join(dir, name)
    writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data, null, 2))
    return file
  }
  // opencode.json fixture with the real shape: provider -> models
  const opencodeFixture = () => {
    const provider: Record<string, { models: Record<string, object> }> = {}
    for (const id of opencodeIds()) {
      const i = id.indexOf("/")
      ;(provider[id.slice(0, i)] ??= { models: {} }).models[id.slice(i + 1)] = {}
    }
    return write("opencode-full.json", `// comment\n${JSON.stringify({ provider })}`)
  }
  const args = (config: string) => ["--tiers", path.join(root, "routing", "tiers.json"), "--copilot", path.join(root, "routing", "copilot-models.txt"), "--opencode", opencodeFixture(), "--config", config]

  test("exit 0 for a good config built from tiers.json order, non-zero for a bad one", () => {
    const log = console.log
    const lines: string[] = []
    console.log = (...a: unknown[]) => void lines.push(a.join(" "))
    try {
      expect(main(args(write("good.json", `// bootstrap\n{ "agents": ${JSON.stringify(goodAgents())}, "limits": {}, }`)))).toBe(0)
      const bad = goodAgents()
      bad.developer.model.push(tiers.order.high[0])
      expect(main(args(write("bad.json", { agents: bad })))).toBe(1)
    } finally {
      console.log = log
    }
    expect(lines.join("\n")).toContain("RESULT: PASS")
    expect(lines.join("\n")).toContain("RESULT: FAIL (b")
  })

  test("exit 2 with a message for a missing file or a bad argument", () => {
    const err = console.error
    const lines: string[] = []
    console.error = (...a: unknown[]) => void lines.push(a.join(" "))
    try {
      expect(main(args(path.join(dir, "nope.json")))).toBe(2)
      expect(main(["--bogus", "x"])).toBe(2)
    } finally {
      console.error = err
    }
    expect(lines.join("\n")).toContain("cannot read")
    expect(lines.join("\n")).toContain("unknown argument --bogus")
  })

  test("nothing but ids is read out of opencode.json: the key never reaches the output", () => {
    const log = console.log
    const lines: string[] = []
    console.log = (...a: unknown[]) => void lines.push(a.join(" "))
    try {
      const file = write("opencode-secret.json", { provider: { "fuse-x": { options: { apiKey: "SECRET-VALUE" }, models: { m: {} } } } })
      main(["--tiers", path.join(root, "routing", "tiers.json"), "--copilot", path.join(root, "routing", "copilot-models.txt"), "--opencode", file, "--config", write("c.json", { agents: {} })])
    } finally {
      console.log = log
    }
    expect(lines.join("\n")).not.toContain("SECRET-VALUE")
    expect(lines.join("\n")).toContain("RESULT: FAIL")
  })
})
