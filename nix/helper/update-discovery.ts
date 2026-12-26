import type { Workspace } from "./update-workspace.ts"
import { fetchMetadata, retryReason } from "./admission-packages.ts"
import { object } from "./admission-json.ts"
import type { Metadata, Pins } from "./update-tools.ts"
import { NewRelease, date, select } from "./update-tools.ts"
import { approvedBranch, automaticBranch, automaticRepo, compareURL } from "./admission-authority.ts"
import type { GitRecord } from "./admission-git.ts"
import type { Manifest } from "./runtime.ts"

export interface Office extends Manifest {
  update: {
    mode: "automatic" | "manual" | "notify"
    requireToolUpdates?: boolean
    schedule?: string
    directory: string | null
    workspace?: Workspace | null
    profile: string
    recipes: string
    system: string
    reviewedSource: string | null
    reviewedLocks: Array<string>
    profilePath: string
    keepGenerations: number
    commit: boolean
    path: string
    flock: string
    inputs: Record<string, string>
    automaticInputs?: Array<string>
    notifyCommand: Array<string>
    admitCommand: Array<string>
    preflightCommand: Array<string>
  }
  policy: { minimumReleaseAgeHours: number; ages: Record<string, number>; sources?: { flakes: Array<string>; releases?: Array<string> } }
  admissionRecipes?: Record<string, { kind: string; systems: Record<string, { asset: string }> }>
  admissionBin?: string
  tools: Record<string, Manifest["tools"][string] & { provenance?: unknown; minAgeHours?: number | null; source: string; recipe: string | null; hold: string | null; floors: Record<string, string>; updateExemption?: string | null }>
  claude?: { provision: boolean }
}

interface Revision {
  type: string
  owner: string
  repo: string
  rev?: string
  ref?: string
  host?: string
  narHash?: string
  lastModified?: number
}
export interface Lock {
  root: string
  version: number
  nodes: Record<string, { flake?: boolean; inputs?: Record<string, string | Array<string>>; original: Revision; locked: Revision }>
}
export type Seen = Record<string, GitRecord>
export type Outcome =
  | { kind: "current" | "available" | "fixed" | "updated" }
  | { kind: "held" | "blocked" | "skipped" | "retry"; detail: string }
  | { kind: "deferred"; detail?: string }

export function outcomeText(outcome: Outcome) {
  switch (outcome.kind) {
    case "held": return `held at ${outcome.detail}`
    case "deferred": return outcome.detail ? `deferred: ${outcome.detail}` : "deferred"
    case "blocked": return outcome.detail.startsWith("blocked:") ? outcome.detail : `blocked: ${outcome.detail}`
    case "skipped": return `skipped: ${outcome.detail}`
    case "retry": return `retry: ${outcome.detail}`
    default: return outcome.kind
  }
}

type Commit = { sha: string; commit: { committer: { date: string } } }
const api = "https://api.github.com/repos/"
function record(value: unknown): value is { sha?: unknown; commit?: unknown; committer?: unknown; date?: unknown } {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
function commit(value: unknown): value is Commit {
  return record(value) && typeof value.sha === "string" && record(value.commit) &&
    record(value.commit.committer) && typeof value.commit.committer.date === "string"
}

export const github: Metadata = async url => {
  const response = await fetchMetadata(url)
  if (!response.ok) { throw new Error(`publisher metadata: HTTP ${response.status}`) }
  if (url.startsWith("https://index.crates.io/")) {
    return (await response.text()).trim().split("\n").map(line => object(JSON.parse(line)))
  }
  const value: unknown = await response.json()
  return Array.isArray(value) ? value.map(object) : object(value)
}

// Only metadata is read here. Even a perfectly valid Git date is NOT an age witness.
export async function discover(m: Office, lock: Lock, pins: Pins, seen: Seen, clock = Date.now, get = github, payloads = true) {
  const now = clock()
  const changes: Array<string> = []
  const deferred: Array<string> = []
  const inputs: Array<string> = []
  const hours = m.policy.minimumReleaseAgeHours
  const outcomes: Record<string, string> = {}
  const verdicts: Record<string, Outcome> = {}
  function recordOutcome(label: string, outcome: Outcome) {
    verdicts[label] = outcome
    outcomes[label] = outcomeText(outcome)
  }
  function blocked(label: string, error: unknown) {
    const reason = error instanceof Error ? error.message : "metadata query failed"
    recordOutcome(label, { kind: "blocked", detail: reason })
  }
  // Automatic inputs and AWS CLI keep their old version without stopping the run.
  function skipped(label: string, error: unknown) {
    const reason = error instanceof Error ? error.message : "metadata query failed"
    recordOutcome(label, { kind: "skipped", detail: reason.replace(/^blocked: /, "") })
  }
  const candidates: Pins = {}
  const latestEligible: Record<string, string> = {}
  for (const [id, tool] of Object.entries(m.tools)) {
    if (tool.source !== "upstream") { continue }
    const label = "pin " + id
    try {
      const key = tool.recipe
      if (!key || !Object.hasOwn(pins, key)) { throw new Error("missing tools.lock.json entry; run office update --lock") }
      const pin = pins[key]
      const start = deferred.length
      const best = await select(m, tool, pin, now, get, deferred, undefined, payloads)
      if (!tool.hold) { latestEligible[id] = best.version }
      if (best !== pin) {
        candidates[key] = best
        changes.push(`${id} ${pin.version} -> ${best.version}`)
        recordOutcome(label, { kind: "available" })
      } else {
        recordOutcome(label, tool.hold ? { kind: "held", detail: tool.hold } : deferred.length > start ? { kind: "deferred" } : { kind: "current" })
      }
    } catch (error) {
      const fresh = NewRelease.is(error)
      const retry = retryReason(fresh ? error.cause : error)
      if (retry) { recordOutcome(label, { kind: "retry", detail: retry }) }
      else if (fresh) { skipped(label, error) }
      else { blocked(label, error) }
    }
  }
  for (const [id, source] of Object.entries(m.update.inputs)) {
    const label = "input " + id
    const automatic = m.update.automaticInputs?.includes(id)
    recordOutcome(label, { kind: "current" })
    try {
      const key = lock.nodes[lock.root].inputs?.[id]
      const node = typeof key === "string" && lock.nodes[key]
      if (!node || !m.policy.sources?.flakes.includes("github:" + source) || !/^[\w.-]+$/.test(id) || !/^[\w.-]+\/[\w.-]+$/.test(source) ||
          ![node.locked, node.original].every(r => r.type === "github" && !r.host && `${r.owner}/${r.repo}` === source) ||
          !/^[0-9a-f]{40}$/.test(node.locked.rev ?? "")) { throw new Error("blocked: unexpected flake source") }
      if (node.original.rev) { recordOutcome(label, { kind: "fixed" }); continue }
      const repository = "github:" + source
      if (automatic && (repository !== automaticRepo || node.original.ref !== automaticBranch)) {
        throw new Error("blocked: automatic input requires NixOS/nixpkgs on nixos-unstable")
      }
      const branch = automatic ? automaticBranch : approvedBranch(repository)
      if (node.original.ref && node.original.ref !== branch) {
        throw new Error("blocked: branch requires owner review")
      }
      // Anchor subsequent pages to the initial tip even if the branch moves.
      const history: Array<Commit> = []
      let current = -1
      for (let page = 1; current < 0; page++) {
        const ref = history[0]?.sha ?? branch
        const suffix = page === 1 ? "" : `&page=${page}`
        const commits = await get(`${api}${source}/commits?per_page=100&sha=${encodeURIComponent(ref)}${suffix}`)
        if (!Array.isArray(commits) || !commits.every(commit) ||
            commits.some(c => !/^[0-9a-f]{40}$/.test(c.sha))) { throw new Error("invalid commits") }
        if (page > 1 && commits[0]?.sha === history[0].sha) { throw new Error("non-advancing history") }
        history.push(...commits)
        current = history.findIndex(c => c.sha === node.locked.rev)
        if (current < 0 && commits.length < 100) { throw new Error("blocked: baseline not in approved history") }
      }
      let selected: Commit | undefined
      let next = Infinity
      for (const c of history.slice(0, current)) {
        const identity = `${repository}/${c.sha}`
        const url = compareURL(repository, c.sha, branch)
        if (seen[identity]?.metadata !== url && c === history[0]) {
          const observed = await get(`${api}${source}/commits/${c.sha}`)
          if (!commit(observed) || observed.sha !== c.sha) { throw new Error("blocked: GitHub revision mismatch") }
          // The branch listing, not the object lookup, establishes membership.
          seen[identity] = { kind: "first-seen", time: new Date(clock()).toISOString(), metadata: url }
        }
        const evidence = seen[identity]
        if (!evidence || evidence.kind !== "first-seen" || evidence.metadata !== url) { continue }
        const first = Date.parse(evidence.time)
        if (!Number.isSafeInteger(first) || first <= 0) { throw new Error("blocked: invalid first-seen ledger") }
        next = Math.min(next, first + hours * 3_600_000)
        if (first <= clock() - hours * 3_600_000) { selected = c; break }
      }
      if (selected) {
        const lastModified = date(selected.commit.committer.date) / 1000
        node.locked.rev = selected.sha
        node.locked.lastModified = lastModified
        delete node.locked.narHash
        inputs.push(key)
        changes.push(`${id} -> ${selected.sha}`)
        recordOutcome(label, { kind: "available" })
      } else if (current) {
        const outcome: Outcome = { kind: "deferred", detail: `eligible from ${new Date(next).toISOString()}` }
        recordOutcome(label, outcome)
        deferred.push(`${id}: ${outcomeText(outcome)}`)
      }
    } catch (error) {
      if (automatic) { skipped(label, error) }
      else { blocked(label, error) }
    }
  }
  return { changes, deferred, inputs, outcomes, verdicts, candidates, latestEligible }
}
