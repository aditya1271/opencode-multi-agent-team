import { DEFAULTS, type RoutingConfig } from "./config.ts"

export interface HealthModel {
  providerID: string
  id: string
}

export interface HealthStatus {
  healthy: boolean
  /** Why the model is skipped (empty when healthy). */
  reason: string
  /** Epoch ms when it is tried again (0 when healthy). */
  until: number
}

interface Entry {
  providerID: string
  id: string
  group: string
  reason: string
  until: number
}

interface GroupDown {
  reason: string
  until: number
}

const keyOf = (m: HealthModel) => `${m.providerID}/${m.id}`

/**
 * Remembers which models and provider groups failed recently, so later calls do not retry them straight away.
 * A failed model is skipped for `cooldownMinutes`. Failures of two DIFFERENT models of one group inside that
 * window bench the whole group until the later cooldown ends. One broken model, or one model failing twice, does not.
 */
export class HealthTracker {
  private routing: RoutingConfig = DEFAULTS.routing
  private models = new Map<string, Entry>()
  private groups = new Map<string, GroupDown>()

  constructor(private now: () => number = Date.now) {}

  /** A missing or malformed routing section keeps the defaults. */
  configure(routing: RoutingConfig | null | undefined) {
    this.routing = routing && typeof routing === "object" ? routing : DEFAULTS.routing
  }

  /** The first group whose patterns match the provider id, else the provider id itself. */
  groupOf(providerID: string): string {
    for (const [name, patterns] of Object.entries(this.routing.groups ?? {}))
      for (const p of Array.isArray(patterns) ? patterns : []) if (typeof p === "string" && (p.endsWith("*") ? providerID.startsWith(p.slice(0, -1)) : providerID === p)) return name
    return providerID
  }

  private get cooldownMs() {
    const m = this.routing.cooldownMinutes
    // A non-numeric value ("10 min", NaN, null) falls back to the default instead of benching a model forever.
    return Math.max(0, typeof m === "number" && Number.isFinite(m) ? m : DEFAULTS.routing.cooldownMinutes) * 60_000
  }

  private prune() {
    const t = this.now()
    for (const [k, e] of this.models) if (e.until <= t) this.models.delete(k)
    for (const [k, g] of this.groups) if (g.until <= t) this.groups.delete(k)
  }

  /** Records a failed call (timeout, connection error, 4xx/5xx, budget or quota error). */
  fail(model: HealthModel, reason: string) {
    if (this.cooldownMs <= 0) return
    this.prune()
    const until = this.now() + this.cooldownMs
    const group = this.groupOf(model.providerID)
    this.models.set(keyOf(model), { providerID: model.providerID, id: model.id, group, reason, until })
    const others = [...this.models.values()].filter((e) => e.group === group && keyOf(e) !== keyOf(model))
    if (!others.length) return
    const names = [...others.map((e) => `${e.providerID}/${e.id}: ${e.reason}`), `${keyOf(model)}: ${reason}`].join("; ")
    this.groups.set(group, { reason: `group ${group} is down (${names})`, until })
  }

  isGroupDown(group: string): boolean {
    if (this.cooldownMs <= 0) return false
    this.prune()
    return this.groups.has(group)
  }

  status(model: HealthModel): HealthStatus {
    if (this.cooldownMs <= 0) return { healthy: true, reason: "", until: 0 }
    this.prune()
    const g = this.groups.get(this.groupOf(model.providerID))
    const e = this.models.get(keyOf(model))
    if (!g && !e) return { healthy: true, reason: "", until: 0 }
    const until = Math.max(g?.until ?? 0, e?.until ?? 0)
    return { healthy: false, reason: e ? e.reason : g!.reason, until }
  }

  isHealthy(model: HealthModel): boolean {
    return this.status(model).healthy
  }

  /** Forgets all failures (tests). */
  reset() {
    this.models.clear()
    this.groups.clear()
  }
}

/** Shared by all parallel workers of the plugin process. */
export const health = new HealthTracker()

export const resetHealth = () => {
  health.reset()
  health.configure(DEFAULTS.routing)
}
