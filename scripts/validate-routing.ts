/**
 * Checks the tier-based routing setup (R1, R2) without calling any model.
 *
 *   cd <plugin dir>; bun run scripts/validate-routing.ts [--config <file>] [--copilot <file>] [--tiers <file>] [--opencode <file>]
 *
 * Inputs: routing/tiers.json, the active opencode-multi-agent-team.json (agents.<role>.model),
 * opencode.json (only provider ids and model ids are read; no option, key or secret is kept or printed)
 * and the Copilot listing (`opencode models` lines for github-copilot).
 *
 * Checks:
 *   (a) every model ID of the config and of tiers.json `order` exists in opencode.json (github-copilot IDs: see (d))
 *   (b) every candidate of a role belongs to the tier of that role (no cross-tier candidates); tiers.json is consistent
 *   (c) every role has candidates from at least 2 provider groups
 *   (d) every github-copilot ID of the config and tiers.json is in the Copilot listing (an empty listing allows none)
 *   (e) inside each tier: cheapest known input price across providers first; unknown prices last
 */
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { MODEL_FALLBACK, ROLES, stripJsonc } from "../src/config.ts"

export type Tier = "high" | "mid" | "low"
export const TIER_NAMES: readonly Tier[] = ["high", "mid", "low"]

export interface TiersFile {
  prices: Record<string, { in: number; out: number }>
  groups: Record<string, string>
  models: Record<string, { tier: Tier; group: string; reason?: string }>
  roles: Record<string, Tier>
  order: Record<string, string[]>
}

export interface ValidateInput {
  tiers: TiersFile
  /** `agents` of the active config. */
  agents: Record<string, { model?: string | string[] } | undefined>
  /** `provider/model` ids found in opencode.json. */
  opencodeModels: Iterable<string>
  /** `github-copilot/<id>` lines of the Copilot listing. */
  copilotModels: Iterable<string>
}

export interface CheckResult {
  id: "a" | "b" | "c" | "d" | "e"
  name: string
  ok: boolean
  problems: string[]
}

export interface ValidateResult {
  ok: boolean
  checks: CheckResult[]
}

const COPILOT = "github-copilot"
/** `provider/model` or `provider/model#variant` -> `provider/model`. */
const baseId = (spec: string) => spec.split("#")[0]
const providerOf = (id: string) => id.slice(0, Math.max(id.indexOf("/"), 0))

/** The role's own model list, else the list of the role it resembles (what the plugin does at run time). */
function candidatesOf(agents: ValidateInput["agents"], role: string): { ids: string[]; inherited?: string } {
  const own = agents[role]?.model
  const fallback = MODEL_FALLBACK[role as keyof typeof MODEL_FALLBACK]
  const [source, entry] = own ? [role, agents[role]] : fallback ? [fallback, agents[fallback]] : [role, undefined]
  const raw = entry?.model
  const ids = (raw === undefined ? [] : Array.isArray(raw) ? raw : [raw]).map(baseId)
  return { ids, inherited: source === role ? undefined : source }
}

function groupOf(tiers: TiersFile, id: string): string {
  const provider = providerOf(id)
  return tiers.groups[provider] ?? tiers.models[id]?.group ?? (provider.startsWith("fuse-") ? "fuse" : provider)
}

const price = (tiers: TiersFile, id: string): number | undefined => tiers.prices[id]?.in

/** Problems in one ordered list: known input prices ascending across providers, then unknown prices. */
function orderProblems(tiers: TiersFile, ids: string[], label: string): string[] {
  const out: string[] = []
  for (let i = 1; i < ids.length; i++) {
    const [p, q] = [ids[i - 1], ids[i]]
    const [pp, pq] = [price(tiers, p), price(tiers, q)]
    if (pp === undefined && pq !== undefined) out.push(`${label}: ${q} (input price ${pq}) is listed after ${p} (unknown price); unknown prices go last`)
    else if (pp !== undefined && pq !== undefined && pp > pq) out.push(`${label}: ${q} (input price ${pq}) is listed after ${p} (input price ${pp}); cheapest first across providers`)
  }
  return out
}

/** Pure: no file or network access. */
export function validate(input: ValidateInput): ValidateResult {
  const { tiers, agents } = input
  const opencode = new Set(input.opencodeModels)
  const copilot = new Set([...input.copilotModels].map((m) => (m.includes("/") ? m : `${COPILOT}/${m}`)))
  const orderIds = TIER_NAMES.flatMap((t) => tiers.order?.[t] ?? [])
  const resolved = ROLES.map((role) => ({ role, ...candidatesOf(agents, role) }))

  // (a) every ID exists in opencode.json
  const a: string[] = []
  const known = (id: string) => providerOf(id) === COPILOT || opencode.has(id)
  for (const { role, ids } of resolved) for (const id of ids) if (!known(id)) a.push(`agents.${role}.model: ${id || "(empty)"} is not a provider/model of opencode.json`)
  for (const id of orderIds) if (!known(id)) a.push(`tiers.json order: ${id} is not a provider/model of opencode.json`)
  for (const id of Object.keys(tiers.models)) if (!known(id)) a.push(`tiers.json models: ${id} is not a provider/model of opencode.json`)

  // (b) candidates belong to the tier of the role; tiers.json hangs together
  const b: string[] = []
  for (const role of ROLES) if (!TIER_NAMES.includes(tiers.roles?.[role])) b.push(`tiers.json roles: role "${role}" has no tier (high, mid or low)`)
  for (const t of TIER_NAMES) {
    const seen = new Set<string>()
    for (const id of tiers.order?.[t] ?? []) {
      if (seen.has(id)) b.push(`tiers.json order.${t}: ${id} is listed twice`)
      seen.add(id)
      if (!tiers.models[id]) b.push(`tiers.json order.${t}: ${id} is missing from models`)
      else if (tiers.models[id].tier !== t) b.push(`tiers.json order.${t}: ${id} is a ${tiers.models[id].tier} model in models`)
    }
  }
  for (const [id, m] of Object.entries(tiers.models)) if (!(tiers.order?.[m.tier] ?? []).includes(id)) b.push(`tiers.json models: ${id} (${m.tier}) is missing from order.${m.tier}`)
  for (const { role, ids } of resolved) {
    const tier = tiers.roles?.[role]
    for (const id of ids) {
      const m = tiers.models[id]
      if (!m) b.push(`agents.${role}.model: ${id} has no tier in tiers.json`)
      else if (m.tier !== tier) b.push(`agents.${role}.model: ${id} is a ${m.tier} model but ${role} is a ${tier} role`)
    }
  }

  // (c) at least 2 provider groups per role
  const c: string[] = []
  for (const { role, ids, inherited } of resolved) {
    const groups = [...new Set(ids.map((id) => groupOf(tiers, id)))]
    if (groups.length < 2) c.push(`${role}${inherited ? ` (models inherited from ${inherited})` : ""}: ${ids.length ? `only provider group ${groups.join(", ")}` : "no candidates"}; at least 2 groups needed`)
  }

  // (d) Copilot IDs are in the listing
  const d: string[] = []
  const copilotUsed = new Map<string, string>()
  for (const { role, ids } of resolved) for (const id of ids) if (providerOf(id) === COPILOT && !copilotUsed.has(id)) copilotUsed.set(id, `agents.${role}.model`)
  for (const id of [...orderIds, ...Object.keys(tiers.models)]) if (providerOf(id) === COPILOT && !copilotUsed.has(id)) copilotUsed.set(id, "tiers.json")
  for (const [id, where] of copilotUsed) {
    if (!copilot.has(id)) d.push(`${where}: ${id} is not in the Copilot listing${copilot.size === 0 ? " (the listing is empty, so no Copilot ID may be used)" : ""}`)
  }

  // (e) order by known input price across providers; unknown prices follow
  const e: string[] = []
  for (const t of TIER_NAMES) e.push(...orderProblems(tiers, tiers.order?.[t] ?? [], `tiers.json order.${t}`))
  for (const { role, ids } of resolved) e.push(...orderProblems(tiers, ids, `agents.${role}.model`))

  const checks: CheckResult[] = [
    { id: "a", name: "every model ID exists in opencode.json", ok: a.length === 0, problems: a },
    { id: "b", name: "every role's candidates belong to the role's tier", ok: b.length === 0, problems: b },
    { id: "c", name: "every role has candidates from at least 2 provider groups", ok: c.length === 0, problems: c },
    { id: "d", name: "every github-copilot ID is in the Copilot listing", ok: d.length === 0, problems: d },
    { id: "e", name: "order inside a tier: cheapest known input price across providers; unknown last", ok: e.length === 0, problems: e },
  ]
  return { ok: checks.every((x) => x.ok), checks }
}

// ---------------------------------------------------------------- file loading and CLI

const readJsonc = (file: string): any => {
  try {
    return JSON.parse(stripJsonc(readFileSync(file, "utf8")))
  } catch (e) {
    throw new Error(`cannot read ${file}: ${(e as Error).message}`)
  }
}

/** Provider and model ids only: nothing else of opencode.json leaves this function. */
export function opencodeModelIds(file: string): string[] {
  const provider = readJsonc(file)?.provider ?? {}
  return Object.entries<any>(provider).flatMap(([p, v]) => Object.keys(v?.models ?? {}).map((m) => `${p}/${m}`))
}

export function readListing(file: string): string[] {
  if (!existsSync(file)) throw new Error(`cannot read ${file}: no such file`)
  return readFileSync(file, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
}

export function formatReport(result: ValidateResult): string {
  const lines: string[] = []
  for (const c of result.checks) {
    lines.push(`${c.ok ? "PASS" : "FAIL"} (${c.id}) ${c.name}`)
    for (const p of c.problems) lines.push(`       - ${p}`)
  }
  lines.push(result.ok ? "RESULT: PASS" : `RESULT: FAIL (${result.checks.filter((c) => !c.ok).map((c) => c.id).join(", ")})`)
  return lines.join("\n")
}

function parseArgs(argv: string[], root: string) {
  const opts = {
    config: path.join(homedir(), ".config", "opencode", "opencode-multi-agent-team.json"),
    copilot: path.join(root, "routing", "copilot-models.txt"),
    tiers: path.join(root, "routing", "tiers.json"),
    opencode: path.join(homedir(), ".config", "opencode", "opencode.json"),
  }
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i].replace(/^--/, "")
    if (!argv[i].startsWith("--") || !(key in opts)) throw new Error(`unknown argument ${argv[i]}; use --config, --copilot, --tiers or --opencode, each with a path`)
    const value = argv[++i]
    if (!value) throw new Error(`${argv[i - 1]} needs a path`)
    opts[key as keyof typeof opts] = path.resolve(value)
  }
  return opts
}

export function main(argv: string[]): number {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
  try {
    const opts = parseArgs(argv, root)
    const result = validate({
      tiers: readJsonc(opts.tiers),
      agents: readJsonc(opts.config)?.agents ?? {},
      opencodeModels: opencodeModelIds(opts.opencode),
      copilotModels: readListing(opts.copilot),
    })
    console.log(`config: ${opts.config}\ntiers: ${opts.tiers}\ncopilot listing: ${opts.copilot}`)
    console.log(formatReport(result))
    return result.ok ? 0 : 1
  } catch (e) {
    console.error(`validate-routing: ${(e as Error).message}`)
    return 2
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)))
