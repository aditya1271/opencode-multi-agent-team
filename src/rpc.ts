import { Rpc } from "@opencode/plugin/rpc"
import type { Tier } from "./config.ts"

const row = {
  type: "object",
  properties: {
    role: { type: "string" },
    calls: { type: "number" },
    prompts: { type: "number" },
    tools: { type: "number" },
    input: { type: "number" },
    cacheRead: { type: "number" },
    output: { type: "number" },
    running: { type: "boolean" },
    models: { type: "array", items: { type: "string" } },
  },
  required: ["role", "calls", "prompts", "tools", "input", "cacheRead", "output", "running", "models"],
  additionalProperties: false,
} as const

const total = {
  type: "object",
  properties: { calls: { type: "number" }, prompts: { type: "number" }, tools: { type: "number" }, tokens: { type: "number" } },
  required: ["calls", "prompts", "tools", "tokens"],
  additionalProperties: false,
} as const

const sessionInput = {
  type: "object",
  properties: { sessionID: { type: "string" } },
  required: ["sessionID"],
  additionalProperties: false,
} as const

const notes = {
  type: "array",
  items: {
    type: "object",
    properties: { id: { type: "string" }, text: { type: "string" } },
    required: ["id", "text"],
    additionalProperties: false,
  },
} as const

const replies = {
  type: "array",
  items: {
    type: "object",
    properties: { id: { type: "string" }, verdict: { type: "string", enum: ["ok", "skip"] } },
    required: ["id", "verdict"],
    additionalProperties: false,
  },
} as const

const progress = {
  type: "object",
  properties: { at: { type: "number" }, replies, comments: notes, questions: notes },
  required: ["at", "replies", "comments", "questions"],
  additionalProperties: false,
} as const

const str = { type: "string" } as const
const num = { type: "number" } as const
const strs = { type: "array", items: str } as const

const teamwork = {
  type: "object",
  properties: {
    title: str,
    phase: str,
    integrity: str,
    active: { type: "boolean" },
    note: str,
    tokens: num,
    budget: num,
    replans: num,
    replanLimit: num,
    done: num,
    total: num,
    tasks: {
      type: "array",
      items: {
        type: "object",
        properties: { id: str, state: { type: "string", enum: ["pending", "running", "done", "failed", "blocked"] }, fixing: { type: "boolean" }, after: strs },
        required: ["id", "state", "fixing", "after"],
        additionalProperties: false,
      },
    },
    gates: {
      type: "array",
      items: {
        type: "object",
        properties: { id: str, state: { type: "string", enum: ["waiting", "review", "verified", "failed"] }, round: num },
        required: ["id", "state", "round"],
        additionalProperties: false,
      },
    },
    posts: {
      type: "array",
      items: {
        type: "object",
        properties: { n: num, from: str, to: strs, text: str },
        required: ["n", "from", "to", "text"],
        additionalProperties: false,
      },
    },
  },
  required: ["title", "phase", "integrity", "active", "tokens", "budget", "replans", "replanLimit", "done", "total", "tasks", "gates", "posts"],
  additionalProperties: false,
} as const

/** Sidebar data: per-agent usage of the session's current task, and totals over the whole session. */
export const TeamStats = Rpc.define({
  id: "multi-agent-team",
  methods: {
    stats: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          task: {
            type: "object",
            properties: {
              id: { type: "string" },
              workflow: { type: "string" },
              phase: { type: "string" },
              attempts: { type: "number" },
              attemptLimit: { type: "number" },
              rows: { type: "array", items: row },
            },
            required: ["id", "workflow", "phase", "attempts", "attemptLimit", "rows"],
            additionalProperties: false,
          },
          review: {
            type: "object",
            properties: { title: { type: "string" }, done: { type: "number" }, total: { type: "number" } },
            required: ["title", "done", "total"],
            additionalProperties: false,
          },
          models: {
            type: "array",
            items: {
              type: "object",
              properties: {
                role: { type: "string" },
                models: { type: "array", items: { type: "string" } },
                tier: { type: "string", enum: ["high", "mid", "low"] },
              },
              required: ["role", "models", "tier"],
              additionalProperties: false,
            },
          },
          teamwork,
          session: {
            type: "object",
            properties: { tasks: { type: "number" }, questions: { type: "number" }, total },
            required: ["tasks", "questions", "total"],
            additionalProperties: false,
          },
        },
        required: ["session", "models"],
        additionalProperties: false,
      },
    },
    /** A TUI opens the waiting review; no draft when none waits, or (unless force) another TUI has it open. */
    reviewClaim: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" }, force: { type: "boolean" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          draft: {
            type: "object",
            properties: {
              key: { type: "string" },
              title: { type: "string" },
              intro: { type: "string" },
              ask: { type: "boolean" },
              progress,
              sections: {
                type: "array",
                items: {
                  type: "object",
                  properties: { id: { type: "string" }, title: { type: "string" }, summary: { type: "string" }, body: { type: "string" } },
                  required: ["id", "title", "body"],
                  additionalProperties: false,
                },
              },
            },
            required: ["key", "title", "intro", "ask", "progress", "sections"],
            additionalProperties: false,
          },
        },
        additionalProperties: false,
      },
    },
    /** The user's replies when they leave the review dialog. */
    reviewDone: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          key: { type: "string" },
          end: { type: "string", enum: ["done", "rest", "approve", "stop"] },
          replies,
          comments: notes,
          questions: notes,
        },
        required: ["sessionID", "key", "end", "replies", "comments", "questions"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
        additionalProperties: false,
      },
    },
    /** The user closed the review dialog before the end: their progress is kept for the next open. */
    reviewSave: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" }, key: { type: "string" }, progress },
        required: ["sessionID", "key", "progress"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
        additionalProperties: false,
      },
    },
  },
  events: {
    changed: { schema: sessionInput },
    /** A draft waits for review in this session: a TUI showing it opens the dialog. */
    review: { schema: sessionInput },
  },
})

export interface ReviewDraft {
  key: string
  title: string
  intro: string
  /** Ask the review style first (config reviewStyle "ask"; not once the review has started). */
  ask: boolean
  /** What the user did before closing the dialog last time. */
  progress: ReviewProgress
  /** summary: the user view (Summary and Recommended lines; a step: its purpose); body: the full text. */
  sections: { id: string; title: string; summary?: string; body: string }[]
}

/** Where the user is in the review dialog: the next section, and what they said so far. */
export interface ReviewProgress {
  at: number
  replies: { id: string; verdict: "ok" | "skip" }[]
  comments: { id: string; text: string }[]
  questions: { id: string; text: string }[]
}

export interface ReviewReply extends Omit<ReviewProgress, "at"> {
  sessionID: string
  key: string
  end: "done" | "rest" | "approve" | "stop"
}

export interface ReviewSave {
  sessionID: string
  key: string
  progress: ReviewProgress
}

export interface StatsRow {
  role: string
  calls: number
  prompts: number
  tools: number
  input: number
  cacheRead: number
  output: number
  /** This agent is running a call right now; its numbers include the call so far. */
  running: boolean
  /** Models this agent used in the task, in order (more than one: it switched to a backup). */
  models: string[]
}

/** "main → backup (backup)" when the agent switched models, else the one model. */
export const modelsText = (models: readonly string[]) =>
  models.length > 1 ? `${models.join(" → ")} (backup)` : (models[0] ?? "")

export const compact = (n: number) =>
  n < 1000 ? String(n) : n < 10_000 ? `${(n / 1000).toFixed(1)}k` : n < 1_000_000 ? `${Math.round(n / 1000)}k` : `${(n / 1_000_000).toFixed(1)}M`

/** One fixed-width sidebar line (35 columns): marker, name, calls, prompts, tools, tokens, percent. */
export const line = (mark: string, name: string, calls: number | string, prompts: number | string, tools: number | string, tokens: string, pct: string) =>
  mark + name.padEnd(9).slice(0, 9) + String(calls).padStart(4) + String(prompts).padStart(5) + String(tools).padStart(5) + tokens.padStart(6) + pct.padStart(5)

/** The run of a teamwork session: what the sidebar shows. */
export interface TeamworkView {
  title: string
  phase: string
  integrity: string
  /** Workers are being driven now (false after a restart, until resume). */
  active: boolean
  note?: string
  tokens: number
  /** Token budget; 0 means none. */
  budget: number
  replans: number
  replanLimit: number
  done: number
  total: number
  tasks: { id: string; state: "pending" | "running" | "done" | "failed" | "blocked"; fixing: boolean; /** Unfinished dependencies. */ after: string[] }[]
  gates: { id: string; state: "waiting" | "review" | "verified" | "failed"; round: number }[]
  posts: { n: number; from: string; to: string[]; text: string }[]
}


export interface SidebarStats {
  /** The teamwork run of this session, when it has one. */
  teamwork?: TeamworkView
  task?: { id: string; workflow: string; phase: string; attempts: number; attemptLimit: number; rows: StatsRow[] }
  /** A review waits in the dialog: done of total sections gone through. */
  review?: { title: string; done: number; total: number }
  /** Each role's configured models, main first. */
  models: { role: string; models: string[]; tier: Tier }[]
  session: { tasks: number; questions: number; total: { calls: number; prompts: number; tools: number; tokens: number } }
}

/** Whether this role is making a live model call in the current task. */
export const roleIsRunning = (role: string, rows: readonly Pick<StatsRow, "role" | "running">[]) =>
  rows.some((row) => row.role === role && row.running)

/** The `track` method of the opencode-edited-files plugin, so saved documents show in its sidebar. */
export const EditedFilesTrack = Rpc.define({
  id: "edited-files",
  methods: {
    track: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          files: {
            type: "array",
            items: {
              type: "object",
              properties: { path: { type: "string" }, before: { type: "string" } },
              required: ["path"],
              additionalProperties: false,
            },
          },
        },
        required: ["sessionID", "files"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
        additionalProperties: false,
      },
    },
  },
  events: {},
})
