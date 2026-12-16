import type { Plugin } from "@opencode/plugin"
type Context = Plugin.Context
import { roleOf } from "./agents.ts"
import { modelLabel, type Config } from "./config.ts"
import { health, type HealthTracker } from "./health.ts"
import { allDownMessage, candidates, errorText } from "./routing.ts"
import { runs } from "./runtime.ts"

/**
 * Worker sessions: after the allowed short waits the request fails, and the runner
 * switches to the next healthy model (run.ts). The manager switches here, since no runner
 * watches it. Every request that gives up is recorded in the shared health memory.
 */
export async function registerFallback(ctx: Context, config: Config, log: (msg: string) => void, tracker: HealthTracker = health) {
  const switched = new Set<string>()
  tracker.configure(config.routing)
  await ctx.session.hook("retry", async (event) => {
    if (event.attempt <= config.limits.modelRetryWaits) return
    tracker.fail(event.model, errorText(event.error))
    if (runs.has(event.sessionID)) {
      event.decision = { retry: false }
      return
    }
    const role = roleOf(config, event.agent)
    if ((role !== "manager" && role !== "sentinel") || switched.has(event.sessionID)) return
    const backup = candidates(config, role, tracker).find(
      (m) => m.providerID !== event.model.providerID || m.id !== event.model.id,
    )
    if (!backup) {
      log(`manager has no healthy backup model: ${allDownMessage(config, role, tracker)}`)
      return
    }
    switched.add(event.sessionID)
    try {
      await ctx.session.switchModel({ sessionID: event.sessionID, model: backup })
      log(`manager switched to backup model ${modelLabel(backup)}`)
      event.decision = { retry: true, delay: 1000 }
    } catch (e) {
      log(`manager model switch failed: ${String(e)}`)
    }
  })
}
