import type { Plugin } from "@opencode/plugin"
type Context = Plugin.Context
import { agentId } from "./agents.ts"
import { modelLabel, modelsFor, type Config, type WorkerRole } from "./config.ts"
import { health, type HealthTracker } from "./health.ts"
import { allDownMessage, candidates, errorText } from "./routing.ts"
import { beginRun, runs, type Report, type SessionRun } from "./runtime.ts"
import type { Mode, TaskState } from "./state.ts"
import type { UsageDelta } from "./usage.ts"

export type RunEnd = "report" | "no_report" | "timeout" | "stall" | "aborted" | "model" | "config"

export interface RunInput {
  role: WorkerRole
  mode: Mode
  task?: TaskState
  sessionID?: string
  parentID: string
  title: string
  prompt: string
  signal: AbortSignal
  /** Teamwork: see SessionRun. */
  extra?: Pick<SessionRun, "owned" | "root" | "scratch" | "board" | "taskId" | "group" | "waitSeconds" | "waitsLeft" | "ownerOf" | "known" | "maxTasks" | "issueIds">
}

export interface RunResult {
  end: RunEnd
  sessionID?: string
  report?: Report
  failure?: string
  usage: UsageDelta
  run?: SessionRun
}

const CHECK_MS = 5000
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

type Tokens = { input: number; output: number; reasoning: number; cache: { read: number; write: number } }

/** A session's token counts as the usage table counts them: input incl. cache writes, output incl. reasoning. */
export const tokenCounts = (t: Tokens) => ({
  input: t.input + (t.cache.write ?? 0),
  cacheRead: t.cache.read,
  output: t.output + t.reasoning,
})

export async function runAgent(
  ctx: Context,
  config: Config,
  input: RunInput,
  log: (msg: string) => void,
  tracker: HealthTracker = health,
  pause: (ms: number) => Promise<unknown> = sleep,
  checkMs: number = CHECK_MS,
): Promise<RunResult> {
  const zero: UsageDelta = { prompts: 0, tools: {}, input: 0, cacheRead: 0, output: 0 }
  const models = modelsFor(config, input.role)
  if (!models.length)
    return { end: "config", failure: `No model configured for the "${input.role}" role. Set agents.${input.role}.model in opencode-multi-agent-team.json.`, usage: zero }

  let sessionID = input.sessionID
  let startedOn: { providerID: string; id: string } | undefined
  if (!sessionID) {
    // A new session starts on the first model that is not benched, never on a provider that is down.
    const first = candidates(config, input.role, tracker)[0]
    if (!first) return { end: "model", failure: allDownMessage(config, input.role, tracker), usage: zero }
    const created = await ctx.session.create({
      parentID: input.parentID,
      title: input.title,
      agent: agentId(config, input.role),
      model: first,
    })
    sessionID = created.id
    startedOn = first
  }
  const sid = sessionID
  const before = await ctx.session.get({ sessionID: sid })
  let modelIndex = models.findIndex((m) => m.providerID === before.model?.providerID && m.id === before.model?.id)
  if (input.sessionID && (modelIndex < 0 || !tracker.isHealthy(models[modelIndex]))) {
    // A resumed session whose model is down, or is not in the role's list at all (for example stored by a run
    // from before the config changed), moves to a healthy listed model before it is prompted.
    const healthy = candidates(config, input.role, tracker)[0]
    if (!healthy) return { end: "model", sessionID: sid, failure: allDownMessage(config, input.role, tracker), usage: zero }
    const was = before.model ? `${before.model.providerID}/${before.model.id}` : "no model"
    log(`${input.role}: ${modelIndex < 0 ? `${was} is not in the role's model list` : `${modelLabel(models[modelIndex])} is down`}, resuming on ${modelLabel(healthy)}`)
    await ctx.session.switchModel({ sessionID: sid, model: healthy })
    modelIndex = models.findIndex((m) => m.providerID === healthy.providerID && m.id === healthy.id)
  }
  // A new session was created on a listed model; this only guards a session whose model cannot be read back.
  if (modelIndex < 0 && startedOn) modelIndex = models.findIndex((m) => m.providerID === startedOn!.providerID && m.id === startedOn!.id)
  if (modelIndex < 0) modelIndex = 0
  // Models this run has prompted: a failure moves on to a healthy one not tried yet (later in the list first, then earlier ones).
  const keyOf = (m: { providerID: string; id: string }) => `${m.providerID}/${m.id}`
  const idx = (m: { providerID: string; id: string }) => models.findIndex((x) => keyOf(x) === keyOf(m))
  const tried = new Set<string>([keyOf(models[modelIndex])])
  const run = beginRun(sid, {
    role: input.role,
    mode: input.mode,
    task: input.task,
    toolLimit: config.limits.toolCalls[input.role],
    signal: input.signal,
    ...input.extra,
  })
  run.base = tokenCounts(before.tokens as Tokens)
  const start = Date.now()
  const callMs = (input.role === "developer" || input.role === "worker" ? config.limits.callMinutes.developer : config.limits.callMinutes.default) * 60_000
  const stallMs = config.limits.stallMinutes * 60_000

  const watch = async (): Promise<"idle" | "timeout" | "stall" | "aborted"> => {
    let timer: ReturnType<typeof setInterval> | undefined
    let onAbort: (() => void) | undefined
    const watchdog = new Promise<"timeout" | "stall" | "aborted">((resolve) => {
      onAbort = () => resolve("aborted")
      if (input.signal.aborted) return resolve("aborted")
      input.signal.addEventListener("abort", onAbort)
      timer = setInterval(() => {
        const now = Date.now()
        if (now - start > callMs) resolve("timeout")
        else if (run.inFlight === 0 && now - run.lastActivity > stallMs) resolve("stall")
      }, checkMs)
    })
    try {
      return await Promise.race([ctx.session.wait({ sessionID: sid }).then(() => "idle" as const), watchdog])
    } finally {
      clearInterval(timer)
      if (onAbort) input.signal.removeEventListener("abort", onAbort)
    }
  }

  let end: RunEnd = "no_report"
  let failure: string | undefined
  let text = input.prompt
  let reprompted = false
  try {
    for (;;) {
      run.lastActivity = Date.now()
      await ctx.session.prompt({ sessionID: sid, text })
      const result = await watch()
      if (result !== "idle") {
        await ctx.session.interrupt({ sessionID: sid, resume: false }).catch(() => undefined)
        end = result
        failure =
          result === "aborted"
            ? "stopped by the user"
            : result === "timeout"
              ? `no result after ${Math.round(callMs / 60_000)} min (hang protection)`
              : `no activity for ${config.limits.stallMinutes} min (stall protection)`
        // A hung model is a failed request (R3): bench it so the next session does not start on it again.
        // A stop by the user is not a provider failure.
        if (result !== "aborted" && tracker.isHealthy(models[modelIndex])) tracker.fail(models[modelIndex], failure)
        break
      }
      if (run.report) {
        end = "report"
        break
      }
      const info = await ctx.session.get({ sessionID: sid })
      if (info.outcome === "failed") {
        if (input.signal.aborted) {
          // A stop by the user is not a provider failure: nothing is recorded and no model is switched.
          end = "aborted"
          failure = "stopped by the user"
          break
        }
        const current = models[modelIndex]
        // The retry hook (fallback.ts) may have recorded the real error already; keep that reason.
        if (tracker.isHealthy(current)) tracker.fail(current, errorText((info as { error?: unknown }).error))
        const fresh = candidates(config, input.role, tracker).filter((m) => !tried.has(keyOf(m)))
        const next = fresh.find((m) => idx(m) > modelIndex) ?? fresh[0]
        if (next) {
          modelIndex = idx(next)
          tried.add(keyOf(next))
          log(`${input.role}: model failed, switching to ${modelLabel(next)}`)
          await ctx.session.switchModel({ sessionID: sid, model: next })
          await pause(500)
          text = "The previous model request failed. Continue the task where it stopped, and finish by calling `report`."
          continue
        }
        end = "model"
        failure = allDownMessage(config, input.role, tracker)
        break
      }
      if (!reprompted) {
        reprompted = true
        text = "Finish by calling `report`."
        continue
      }
      end = "no_report"
      failure = `${input.role} ended twice without calling report`
      break
    }
  } finally {
    runs.delete(sid)
  }

  const after = await ctx.session.get({ sessionID: sid }).catch(() => undefined)
  const b = run.base ?? tokenCounts(before.tokens as Tokens)
  const a = tokenCounts((after?.tokens ?? before.tokens) as Tokens)
  const usage: UsageDelta = {
    calls: 1,
    prompts: run.prompts,
    tools: run.tools,
    input: a.input - b.input,
    cacheRead: a.cacheRead - b.cacheRead,
    output: a.output - b.output,
    model: modelLabel(models[modelIndex]),
    ms: Date.now() - start,
  }
  return { end, sessionID: sid, report: run.report, failure, usage, run }
}
