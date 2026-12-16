import { modelLabel, modelsFor, tierOf, type Config, type ModelRef, type Role } from "./config.ts"
import { health, type HealthTracker } from "./health.ts"

const same = (a: ModelRef | undefined, b: ModelRef | undefined) => !!a && !!b && a.providerID === b.providerID && a.id === b.id

/** The role's models that are not benched, in the configured order. */
export const candidates = (config: Config, role: Role, tracker: HealthTracker = health): ModelRef[] =>
  modelsFor(config, role).filter((m) => tracker.isHealthy(m))

/** The first healthy model after `current` in the role's list (the whole list when `current` is not in it). */
export function nextHealthy(config: Config, role: Role, current: ModelRef | undefined, tracker: HealthTracker = health): ModelRef | undefined {
  const models = modelsFor(config, role)
  const at = models.findIndex((m) => same(m, current))
  return models.slice(at + 1).find((m) => tracker.isHealthy(m))
}

/** Why a call cannot go on: names the tier and every candidate with its failure. Never suggests a lower tier. */
export function allDownMessage(config: Config, role: Role, tracker: HealthTracker = health): string {
  const tier = tierOf(config, role)
  const parts = modelsFor(config, role).map((m) => {
    const s = tracker.status(m)
    return `${modelLabel(m)}: ${s.healthy ? "healthy again, but already tried in this run" : s.reason}`
  })
  return `No healthy ${tier}-tier model is left for the "${role}" role (${parts.join("; ") || "none configured"}). No lower-tier model is used. Wait for a provider to recover (failed models are skipped for the cooldown), or change agents.${role}.model, then resume.`
}

/** A short text for a provider error (a string, an Error, or an object with a message). */
export function errorText(e: unknown): string {
  if (typeof e === "string") return e || "request failed"
  if (e && typeof e === "object") {
    const o = e as { message?: unknown; data?: { message?: unknown }; name?: unknown; _tag?: unknown }
    const msg = typeof o.message === "string" ? o.message : typeof o.data?.message === "string" ? o.data.message : ""
    const name = typeof o._tag === "string" ? o._tag : typeof o.name === "string" ? o.name : ""
    if (msg) return name ? `${name}: ${msg}` : msg
    if (name) return name
    try {
      const json = JSON.stringify(e)
      if (json && json !== "{}") return json.slice(0, 300)
    } catch {}
  }
  return "request failed"
}
