import type { WorkerRole } from "./config.ts"
import type { Block, FillMap } from "./blocks.ts"
import type { SectionEdit } from "./sections.ts"
import type { Board, Post } from "./board.ts"
import type { Mode, TaskState } from "./state.ts"

export interface Report {
  status: string
  summary: string
  content: string
  questions?: string[]
  risk?: "yes" | "no"
  steps?: number
  checkCommand?: string
  depth?: "quick" | "breadth" | "depth"
  /** tw_plan GRAPH: the task graph as an object (tasks, milestones). */
  graph?: unknown
  /** Code task, Lead's ESCALATE: is the behaviour already fixed by the request? */
  what?: "settled" | "open"
  /** ADVICE in an advice mode: one instruction per item. */
  items?: string[]
  /** A revision after advice: how each advice item (by id) was handled. */
  addressed?: string
  /** A scoped revision: only the sections that change. */
  sections?: SectionEdit[]
  /** Source data for a document rendered from checked blocks. */
  blocks?: { title: string; layout: Block[]; fill: FillMap }
}

/** Input to report; block documents are collected over two calls before becoming a Report. */
export interface ReportInput extends Omit<Report, "content" | "blocks"> {
  content?: string
  title?: string
  layout?: Block[]
  fill?: FillMap
}

export interface BlockDraft {
  title: string
  layout: Block[]
  fill: FillMap
}

export interface ShellRun {
  command: string
  exit: number | undefined
  log?: string
}

export type ToolKind = "read" | "search" | "index" | "edit" | "shell" | "build" | "other"

/** Per worker session; reset for each agent call. */
export interface SessionRun {
  role: WorkerRole
  mode: Mode
  task?: TaskState
  toolLimit: number
  toolCalls: number
  /** Lead's reads the plugin refused (they don't count toward toolLimit). */
  refused?: number
  tools: Partial<Record<ToolKind, number>>
  prompts: number
  report?: Report
  /** In-progress two-call block document; valid fills survive a refusal. */
  blockDraft?: BlockDraft
  lastActivity: number
  /** Tool calls started and not finished, including ones waiting for a permission reply. */
  inFlight: number
  shells: ShellRun[]
  edited: Set<string>
  /** Each edited file's content before this call's first edit (undefined: it didn't exist). */
  before: Map<string, string | undefined>
  /** Teamwork workers: the files they own (project-relative patterns), the project root, their scratch folder, the shared board and their place in it. */
  owned?: string[]
  root?: string
  scratch?: string
  board?: Board
  taskId?: string
  group?: string
  /** Seconds a worker may sleep on the board per call, and how many sleeps it has left. */
  waitSeconds?: number
  waitsLeft?: number
  /** Who owns a project-relative file (task id), to tell a worker whom to ask. */
  ownerOf?: (file: string) => string | undefined
  /** tw_plan: task id -> milestone of the tasks that stay (re-plan), and the task limit. */
  known?: Record<string, string>
  maxTasks?: number
  /** Gates: the task ids an ISSUES item may start with. */
  issueIds?: string[]
  /** Board posts delivered to this member so far: the context hook shows them on every step, as a post is delivered only once. */
  inbox?: Post[]
  /** Aborts the run's board waits. */
  signal?: AbortSignal
  /** Session token counts when the call started, for live usage. */
  base?: { input: number; cacheRead: number; output: number }
}

/** Prompt and tool counts for sessions outside a worker call (the manager). */
export interface Counter {
  prompts: number
  tools: Partial<Record<ToolKind, number>>
}

export const runs = new Map<string, SessionRun>()
export const counters = new Map<string, Counter>()

export function counter(sessionID: string): Counter {
  let c = counters.get(sessionID)
  if (!c) counters.set(sessionID, (c = { prompts: 0, tools: {} }))
  return c
}

export function beginRun(sessionID: string, run: Omit<SessionRun, "toolCalls" | "tools" | "prompts" | "lastActivity" | "inFlight" | "shells" | "edited" | "before">): SessionRun {
  const r: SessionRun = {
    ...run,
    toolCalls: 0,
    tools: {},
    prompts: 0,
    lastActivity: Date.now(),
    inFlight: 0,
    shells: [],
    edited: new Set(),
    before: new Map(),
  }
  runs.set(sessionID, r)
  return r
}

export const touch = (sessionID: string) => {
  const r = runs.get(sessionID)
  if (r) r.lastActivity = Date.now()
}
