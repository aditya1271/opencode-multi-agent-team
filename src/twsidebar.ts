import { compact, type TeamworkView } from "./rpc.ts"

/** How a sidebar line is coloured; the TUI maps each tone to a theme colour. */
export type Tone = "head" | "muted" | "run" | "done" | "warn" | "bad" | "accent"

export interface SidebarLine {
  text: string
  tone: Tone
}

/** Sidebar text width (the usage lines are 35 columns). */
export const WIDTH = 35

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]
const BAR = 10
/** More tasks than this: finished ones collapse into one line. */
const FOLD = 8

export const fit = (s: string, width = WIDTH) => (s.length > width ? s.slice(0, width - 1) + "…" : s)

const name = (id: string) => (id.length > 9 ? id.slice(0, 8) + "…" : id.padEnd(9))

const bar = (done: number, total: number) => {
  const filled = total ? Math.round((done / total) * BAR) : 0
  return "▰".repeat(filled) + "▱".repeat(BAR - filled)
}

const row = (mark: string, id: string, detail: string, tone: Tone): SidebarLine => ({ text: fit(` ${mark} ${name(id)} ${detail}`), tone })

const ENDED = ["done", "stuck", "budget", "stopped", "failed"]

/** The teamwork part of the sidebar as plain lines; `tick` moves the spinner. */
export function teamworkLines(view: TeamworkView, tick = 0): SidebarLine[] {
  const out: SidebarLine[] = []
  const spin = SPINNER[tick % SPINNER.length]
  out.push({ text: fit(` ${view.title}`), tone: "head" })
  const pct = view.total ? Math.round((view.done / view.total) * 100) : 0
  out.push({ text: ` ${bar(view.done, view.total)} ${view.done}/${view.total} tasks · ${pct}%`, tone: view.phase === "done" ? "done" : "run" })

  const fold = view.tasks.length > FOLD
  const shown = fold ? view.tasks.filter((t) => t.state !== "done") : view.tasks
  if (fold) {
    const finished = view.tasks.length - shown.length
    if (finished) out.push({ text: ` ✓ ${finished} task${finished === 1 ? "" : "s"} done`, tone: "done" })
  }
  for (const t of shown) {
    switch (t.state) {
      case "running":
        out.push(row(spin, t.id, t.fixing ? "fixing" : "working", "run"))
        break
      case "done":
        out.push(row("✓", t.id, "done", "done"))
        break
      case "failed":
        out.push(row("✗", t.id, "failed", "bad"))
        break
      case "blocked":
        out.push(row("⊘", t.id, "blocked", "warn"))
        break
      default:
        out.push(row("○", t.id, t.after.length ? `after ${t.after.join(", ")}` : "queued", "muted"))
    }
  }

  for (const g of view.gates) {
    if (g.state === "verified") out.push(row("◆", g.id, "verified", "done"))
    else if (g.state === "failed") out.push(row("◆", g.id, "review failed", "bad"))
    else if (g.state === "review") out.push(row(spin, g.id, `review · round ${g.round}`, "accent"))
    else out.push(row("◇", g.id, "gate", "muted"))
  }
  if (view.phase === "auditing") out.push(row(spin, "audit", "checking", "accent"))
  else if (view.phase === "done") out.push(row("◈", "audit", "passed", "done"))

  if (view.posts.length) {
    out.push({ text: "─ board " + "─".repeat(WIDTH - 9), tone: "muted" })
    for (const p of view.posts) {
      if (p.from === "team") out.push({ text: fit(` ▸ ${p.text}`), tone: "muted" })
      else {
        const to = p.to.length ? ` → @${p.to[0]}${p.to.length > 1 ? ` +${p.to.length - 1}` : ""}` : ""
        out.push({ text: fit(` @${p.from}${to}: ${p.text}`), tone: "head" })
      }
    }
  }

  const foot = [`${compact(view.tokens)} tok`]
  if (view.budget) foot.push(`${Math.min(100, Math.round((view.tokens / view.budget) * 100))}% of budget`)
  if (view.replans) foot.push(`replan ${view.replans}/${view.replanLimit}`)
  out.push({ text: fit(` ${foot.join(" · ")}`), tone: "muted" })
  if (ENDED.includes(view.phase) && view.phase !== "done" && view.note) out.push({ text: fit(` ${view.phase}: ${view.note}`), tone: "warn" })
  return out
}

/** Header text after "Team ": what the run is doing. */
export const teamworkHeader = (view: TeamworkView) => `teamwork · ${view.phase}`
