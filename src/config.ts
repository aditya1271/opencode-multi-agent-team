import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { migrateNames } from "./state.ts"

export const ROLES = ["manager", "lead", "architect", "intern", "developer", "reviewer", "principal", "sentinel", "orchestrator", "worker", "critic", "challenger", "auditor"] as const
export type Role = (typeof ROLES)[number]
export const TEAMWORK_ROLES: readonly Role[] = ["sentinel", "orchestrator", "worker", "critic", "challenger", "auditor"]
export type WorkerRole = Exclude<Role, "manager" | "sentinel">

export interface ModelRef {
  providerID: string
  id: string
  variant?: string
}

export interface AgentConfig {
  model?: string | string[]
  variant?: string
  /** Skills the agent loads first. */
  skills?: string[]
  /** MCP servers, used through Code Mode (`execute`). */
  mcps?: string[]
  /** Tool ids from other plugins (e.g. a docs search). */
  tools?: string[]
  /** Extra shell command patterns the agent may run (e.g. "graphify *"). */
  commands?: string[]
  /** Replaces the role's default instructions: inline text or a file path. */
  instructions?: string
  /** Added at the end of the prompt: inline text or a file path. */
  append?: string
}

/** The three front agents share agents.manager (model, permissions); each can have its own polishing instructions. */
export type FrontAgent = "build-manager" | "plan-manager" | "research-manager"

export type Tier = "high" | "mid" | "low"

/** Model health and tiers (see ROUTING.md). A config without `routing` keeps the defaults below. */
export interface RoutingConfig {
  /** How long a failed model (or provider group) is skipped. 0 turns health tracking off. */
  cooldownMinutes: number
  /** Provider groups: name -> provider id patterns (a trailing `*` matches any ending). Two failing models of one group bench the group. */
  groups: Record<string, string[]>
  /** Reasoning tier per role: a role never falls to a lower tier. */
  tiers: Partial<Record<Role, Tier>>
}

export interface Config {
  agents: Partial<Record<Role, AgentConfig>> & Partial<Record<FrontAgent, Pick<AgentConfig, "instructions" | "append">>>
  polish: "on" | "off"
  /** Mode for new tasks unless the user asks otherwise: off (interactive), polished, safe or full auto. */
  auto: "off" | "polished" | "safe" | "full"
  /** How the user reviews briefs, documents and plans: asked at every stop, all at once, or one section at a time. */
  reviewStyle: "ask" | "all" | "sections"
  agentPrefix: string
  defaultAgent: boolean
  limits: {
    /** Failed tries per task before the team stops and asks: a failed Developer step, a review sending work back, Principal requesting changes, an agent call that broke. */
    taskAttempts: number
    /** Agent calls per task, failed or not: a runaway guard. */
    taskAgentCalls: number
    developerRounds: number
    planFailures: number
    principalAdvice: number
    /** The user's comment rounds on one brief or document after which the next adviser up is consulted (Architect, then Principal). */
    escalateAfterComments: number[]
    /** Principal reviews of a plan or document the user can ask for per task. */
    principalReviews: number
    needInfoPerTask: number
    /** Rounds of search queries Lead may hand to the Intern before each report. */
    leadSearchRounds: number
    questionsPerTask: number
    /** Questions Developer may ask the Architect per plan step, and Lead per brief (status CONSULT). */
    consultsPerStep: number
    consultsPerBrief: number
    /** Questions one pair session with the Architect takes before the next starts fresh. */
    consultsPerSession: number
    toolCalls: Record<WorkerRole, number>
    callMinutes: { default: number; developer: number }
    stallMinutes: number
    modelRetryWaits: number
  }
  review: { minFiles: number }
  routing: RoutingConfig
  /** Teamwork: parallel workers with exclusive file ownership, a shared board and verification gates. */
  teamwork: {
    /** Workers running at the same time. */
    maxParallel: number
    /** Most tasks the Orchestrator may split a goal into. */
    maxTasks: number
    /** Tries for one task before it is marked failed. */
    workerAttempts: number
    /** Fix rounds per milestone: each sends the Critic's and Challenger's issues back to the workers that wrote the code. */
    verifyRounds: number
    /** Times the Orchestrator may re-plan the rest of the work after workers got blocked or failed. */
    replans: number
    /** Rounds of the final Success Auditor. */
    auditRounds: number
    /** Challenger (adversarial tests) at each milestone gate. */
    challenger: "milestone" | "off"
    /** How long one `run` call waits before it reports progress (the team keeps working in the background). */
    waitMinutes: number
    /** Stop starting new work after this many tokens (0: no limit). */
    maxTokens: number
    /** Longest a worker sleeps on the board for an answer, in one call. */
    boardWaitSeconds: number
    /** Where the run folders go (default: `teamwork` inside taskDir). */
    dir: string
  }
  /**
   * `output` is relative to the project ({task} = the task name). `instructions` / `howInstructions` replace the built-in
   * standards (inline text or a file): the what-document and how-document standards apply to code tasks too.
   * `confirmBrief`: the user sees Lead's brief before the Architect writes.
   */
  workflows: {
    code: { confirmBrief: boolean }
    plan: { output: string; instructions: string; howInstructions: string; confirmBrief: boolean; blocks?: boolean }
    research: { output: string; instructions: string; confirmBrief: boolean; internRounds: { quick: number; breadth: number; depth: number } }
  }
  /** The project's build and test commands. When both are empty, whenMissing decides. */
  checks: { build: string; test: string; whenMissing: "ask" | "skip" }
  buildCommands: { patterns: string[]; timeoutMin: number }
  askCommands: string[]
  readOnlyCommands: string[]
  taskDir: string
}

export const DEFAULTS: Config = {
  agents: {},
  polish: "on",
  auto: "off",
  reviewStyle: "ask",
  agentPrefix: "team-",
  defaultAgent: false,
  limits: {
    taskAttempts: 10,
    taskAgentCalls: 100,
    developerRounds: 2,
    planFailures: 2,
    principalAdvice: 1,
    escalateAfterComments: [3, 5],
    principalReviews: 2,
    needInfoPerTask: 6,
    leadSearchRounds: 3,
    questionsPerTask: 4,
    consultsPerStep: 2,
    consultsPerBrief: 3,
    consultsPerSession: 6,
    toolCalls: { lead: 15, architect: 25, intern: 100, developer: 150, reviewer: 30, principal: 20, orchestrator: 60, worker: 150, critic: 60, challenger: 100, auditor: 80 },
    callMinutes: { default: 30, developer: 240 },
    stallMinutes: 15,
    modelRetryWaits: 2,
  },
  review: { minFiles: 4 },
  routing: {
    cooldownMinutes: 10,
    groups: { fuse: ["fuse-*"], siemens: ["siemens"], "siemens-llm": ["siemens-llm"], "github-copilot": ["github-copilot"] },
    tiers: {
      architect: "high", principal: "high", auditor: "high",
      manager: "mid", sentinel: "mid", lead: "mid", developer: "mid", orchestrator: "mid", reviewer: "mid", critic: "mid", challenger: "mid",
      worker: "low", intern: "low",
    },
  },
  teamwork: { maxParallel: 4, maxTasks: 12, workerAttempts: 2, verifyRounds: 2, replans: 2, auditRounds: 2, challenger: "milestone", waitMinutes: 10, maxTokens: 0, boardWaitSeconds: 120, dir: "" },
  workflows: {
    code: { confirmBrief: false },
    plan: { output: "docs/{task}.md", instructions: "", howInstructions: "", confirmBrief: true },
    research: { output: "docs/{task}.md", instructions: "", confirmBrief: true, internRounds: { quick: 1, breadth: 2, depth: 3 } },
  },
  checks: { build: "", test: "", whenMissing: "ask" },
  buildCommands: { patterns: ["make *", "ninja *", "cmake *"], timeoutMin: 120 },
  askCommands: [],
  readOnlyCommands: [
    "grep *", "rg *", "find *", "ls *", "cat *", "head *", "tail *", "wc *", "nm *", "readelf *",
    "ldd *", "objdump *", "file *", "p4 diff *", "p4 opened *", "p4 have *", "git diff *",
    "git log *", "git status *", "git show *", "pwd",
  ],
  taskDir: "~/.cache/opencode-multi-agent-team",
}

export const ASK_COMMANDS = [
  "git reset *", "git clean *", "git checkout *", "git push *", "git rebase *", "rm -rf *", "rm -fr *",
  "p4 revert *", "p4 submit *", "p4 delete *", "p4 obliterate *", "sudo *",
]

/** Build patterns plus the configured build and test commands (long timeout, output to logs/). */
export const buildPatterns = (config: Config) =>
  [...config.buildCommands.patterns, ...[config.checks.build, config.checks.test].filter((c) => c.trim()).map((c) => `${c.trim()} *`)]

export const expandHome = (p: string) => (p.startsWith("~") ? path.join(homedir(), p.slice(1)) : p)

/** Removes // and /* *\/ comments and trailing commas outside strings. */
export function stripJsonc(text: string): string {
  let out = ""
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inString) {
      out += c
      if (c === "\\") out += text[++i] ?? ""
      else if (c === '"') inString = false
      continue
    }
    if (c === '"') {
      inString = true
      out += c
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++
      out += "\n"
    } else if (c === "/" && text[i + 1] === "*") {
      i += 2
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++
      i++
    } else out += c
  }
  return out.replace(/,(\s*[}\]])/g, "$1")
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/** Objects merge by key (so a user's `routing.groups` adds to the default groups); arrays and scalars are replaced. */
export function merge<T>(base: T, over: unknown): T {
  if (isObject(base) && over === null) return base // null never wipes a whole section
  if (!isObject(base) || !isObject(over)) return (over === undefined ? base : over) as T
  const out: Record<string, unknown> = { ...base }
  for (const [k, v] of Object.entries(over)) out[k] = k in out ? merge(out[k], v) : v
  return out as T
}

function readConfigFile(file: string): unknown {
  if (!existsSync(file)) return undefined
  try {
    return JSON.parse(migrateNames(stripJsonc(readFileSync(file, "utf8"))))
  } catch (e) {
    throw new Error(`opencode-multi-agent-team: cannot parse ${file}: ${(e as Error).message}`)
  }
}

export function loadConfig(directory: string, options: unknown): Config {
  const name = "opencode-multi-agent-team"
  const files = [
    path.join(homedir(), ".config", "opencode", `${name}.json`),
    path.join(homedir(), ".config", "opencode", `${name}.jsonc`),
    path.join(directory, ".opencode", `${name}.json`),
    path.join(directory, ".opencode", `${name}.jsonc`),
  ]
  let config = DEFAULTS
  for (const file of files) config = merge(config, readConfigFile(file))
  if (isObject(options)) config = merge(config, options)
  return config
}

export function parseModel(spec: string, variant?: string): ModelRef {
  const [main, hashVariant] = spec.split("#")
  const slash = main.indexOf("/")
  if (slash < 1) throw new Error(`invalid model "${spec}": use provider/model or provider/model#variant`)
  const ref: ModelRef = { providerID: main.slice(0, slash), id: main.slice(slash + 1) }
  const v = hashVariant ?? variant
  if (v) ref.variant = v
  return ref
}

/** Teamwork roles use the models of the role they resemble until they get their own. */
export const MODEL_FALLBACK: Partial<Record<Role, Role>> = {
  sentinel: "manager",
  orchestrator: "manager",
  worker: "intern",
  critic: "reviewer",
  challenger: "developer",
  auditor: "reviewer",
}

/** The reasoning tier of a role (mid when the config names none). */
export const tierOf = (config: Config, role: Role): Tier => config.routing?.tiers?.[role] ?? DEFAULTS.routing.tiers[role] ?? "mid"

/** Models for a role, main first. Empty when the user configured none. */
export function modelsFor(config: Config, role: Role): ModelRef[] {
  const entry = config.agents[role]?.model ? config.agents[role] : config.agents[MODEL_FALLBACK[role] ?? role]
  if (!entry?.model) return []
  const list = Array.isArray(entry.model) ? entry.model : [entry.model]
  return list.map((m) => parseModel(m, entry.variant))
}

export const modelLabel = (m?: ModelRef) => (m ? `${m.providerID}/${m.id}${m.variant ? "#" + m.variant : ""}` : "?")
