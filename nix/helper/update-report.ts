import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { object, parse } from "./admission-json.ts"
import type { Office } from "./update-discovery.ts"
import { matchesSelection, toolHours } from "./update-tools.ts"
import type { Pins } from "./update-tools.ts"

interface Results {
  at?: unknown
  selections?: unknown
  outcomes?: unknown
  latestEligible?: unknown
  deferred?: unknown
  reason?: unknown
}

const gaps = new Map(Object.entries({
  shadcn: "requires a screened npm dependency graph",
}))

export function selections(m: Office) {
  return Object.fromEntries(Object.entries(m.tools).map(([id, tool]) => {
    const { source, version, recipe, hold, floors, minAgeHours } = tool
    const identity = [source, version, recipe, hold, floors, minAgeHours, tool.provenance,
      m.policy.minimumReleaseAgeHours, toolHours(m, tool), m.update.system, recipe && m.admissionRecipes?.[recipe]]
    return [id, createHash("sha256").update(JSON.stringify(identity)).digest("hex")]
  }))
}

export function lastDiscovery(state: string) {
  const file = join(state, "discovery.json")
  return existsSync(file) ? parse(readFileSync(file, "utf8")) : null
}

export function toolReport(m: Office, result: Results | null, pins?: Pins, problem?: string) {
  const previous = object(result?.selections ?? {})
  const active = result?.selections ? selections(m) : {}
  const outcomes = object(result?.outcomes ?? {})
  const latest = object(result?.latestEligible ?? {})
  const deferred: Array<unknown> = Array.isArray(result?.deferred) ? result.deferred : []
  const coverage = { tracked: 0, held: 0, exempt: 0, uncovered: 0 }
  const tools = Object.fromEntries(Object.entries(m.tools).map(([id, tool]) => {
    const { source, version: selected, recipe } = tool
    const held = tool.hold ?? null
    const upstream = source === "upstream"
    const key = recipe ?? (id === "claude" ? "claude-code" : id)
    const channel = m.admissionRecipes?.[key]
    const supported = channel?.systems[m.update?.system]
    const matches = !result?.selections || previous[id] === active[id]
    const outcome = matches ? outcomes["pin " + id] : undefined
    const confirmed = typeof outcome === "string" && /^(current|available|updated|deferred(:.*)?)$/.test(outcome)
    const drift = pins && upstream && !matchesSelection(m, tool, pins[key])
    const missing = !upstream ? null :
      !recipe || !supported ? "no trusted recipe for this system" :
        (channel?.kind === "npm" || channel?.kind === "cargo") && !m.admissionBin ? "enable office.policy.screening for new registry archives" : null
    const configured = upstream && !missing
    const tracking = held ? "held" : configured && confirmed && !drift && !problem
      ? "tracked" : tool.updateExemption?.trim() ? "exempt" : "uncovered"
    coverage[tracking]++
    const waits = matches ? deferred.filter(row => typeof row === "string" && row.startsWith(`${recipe} `)) : []
    const reasons = [
      held ? `held at ${held}` : null,
      tracking === "exempt" ? tool.updateExemption : null,
      missing,
      ...(upstream ? [
        problem,
        drift ? "working lock differs from active profile; review before updating" : null,
        outcome, ...waits, matches ? result?.reason : null,
      ] : [source === "configured" ? "managed by the configured package" :
        supported ? `review and select upstream recipe ${key}` : gaps.get(id) ?? (source === "nixpkgs" ? "locked nixpkgs input" : "no scheduled recipe")]),
    ].filter(Boolean)
    const reason = [...new Set(reasons)].join("; ") || "run office update --check for release metadata"
    const latestEligible = tracking === "tracked" ? latest[id] : undefined
    return [id, {
      source, selected, held, tracking, configured, checkedAt: upstream && !held && outcome ? result?.at : null,
      mechanism: upstream ? channel?.kind ?? "upstream" : "manual",
      recipe, availableRecipe: supported ? key : null, minAgeHours: tool.minAgeHours ?? null,
      effectiveAgeHours: ["nixpkgs", "configured", "local"].includes(source) ? null : toolHours(m, tool),
      floors: tool.floors, latestEligible, candidate: latestEligible && latestEligible !== selected ? latestEligible : null,
      eligibility: held ? "held" : upstream ? outcome ?? "unchecked" : "manual", reason,
    }] as const
  }))
  return { tools, coverage, schedule: m.update?.mode === "manual" ? null : m.update?.schedule ?? null, mode: m.update?.mode }
}
