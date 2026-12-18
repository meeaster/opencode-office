import { fetchMetadata } from "./admission-packages.ts"
import { object } from "./admission-json.ts"
import type { Metadata, Pins } from "./update-tools.ts"
import { date, select } from "./update-tools.ts"
import { approvedBranch, compareURL } from "./admission-authority.ts"
import type { GitRecord } from "./admission-git.ts"
import type { Manifest } from "./runtime.ts"

export interface Office extends Manifest {
  update: {
    mode: "automatic" | "manual" | "notify"
    directory: string | null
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
    notifyCommand: Array<string>
    admitCommand: Array<string>
    preflightCommand: Array<string>
  }
  policy: { minimumReleaseAgeHours: number; ages: Record<string, number>; sources?: { flakes: Array<string> } }
  tools: Record<string, Manifest["tools"][string] & { minAgeHours?: number | null; source: string; recipe: string | null; hold: string | null; floors: Record<string, string> }>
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
type Commit = { sha: string; commit: { committer: { date: string } } }
const api = "https://api.github.com/repos/"
function record(value: unknown): value is { sha?: unknown; commit?: unknown; committer?: unknown; date?: unknown } {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
function commit(value: unknown): value is Commit {
  return record(value) && typeof value.sha === "string" && record(value.commit) &&
    record(value.commit.committer) && typeof value.commit.committer.date === "string"
}

const unavailable = Symbol("publisher unavailable")
function publisherError(reason: string) {
  return Object.assign(new Error("publisher metadata: " + reason), { [unavailable]: true })
}

export const github: Metadata = async url => {
  const response = await fetchMetadata(url)
  if (response.status === 429 || response.status >= 500) {
    throw publisherError(`HTTP ${response.status}`)
  }
  if (!response.ok) { throw new Error(`publisher metadata: HTTP ${response.status}`) }
  const value: unknown = await response.json()
  return Array.isArray(value) ? value.map(object) : object(value)
}

const networkErrors = new Set([
  "ETIMEDOUT", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "EAI_FAIL",
  "TimeoutError", "ConnectionClosed", "ConnectionReset", "DNSLookupFailed",
])

function publisher(get: Metadata): Metadata {
  return async url => {
    try {
      return await get(url)
    } catch (error) {
      const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error
      if (cause instanceof Error) {
        const code = "code" in cause && typeof cause.code === "string" ? cause.code : cause.name
        if (networkErrors.has(code)) { throw publisherError(code) }
      }
      throw error
    }
  }
}

// Only metadata is read here. Even a perfectly valid Git date is NOT an age witness.
export async function discover(m: Office, lock: Lock, pins: Pins, seen: Seen, clock = Date.now, get = github) {
  const now = clock()
  const changes: Array<string> = []
  const deferred: Array<string> = []
  const inputs: Array<string> = []
  const hours = Math.max(72, m.policy.minimumReleaseAgeHours)
  const outcomes: Record<string, string> = {}
  function blocked(label: string, error: unknown) {
    const reason = error instanceof Error ? error.message : "metadata query failed"
    outcomes[label] = reason.startsWith("blocked:") ? reason : "blocked: " + reason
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
      const best = await select(m, tool, pin, now, publisher(get), deferred)
      if (!tool.hold) { latestEligible[id] = best.version }
      if (best !== pin) {
        candidates[key] = best
        changes.push(`${id} ${pin.version} -> ${best.version}`)
        outcomes[label] = "available"
      } else {
        outcomes[label] = tool.hold ? `held at ${tool.hold}` : deferred.length > start ? "deferred" : "current"
      }
    } catch (error) {
      if (error instanceof Error && unavailable in error) { outcomes[label] = "retry: " + error.message }
      else { blocked(label, error) }
    }
  }
  for (const [id, source] of Object.entries(m.update.inputs)) {
    const label = "input " + id
    outcomes[label] = "current"
    try {
      const key = lock.nodes[lock.root].inputs?.[id]
      const node = typeof key === "string" && lock.nodes[key]
      if (!node || !m.policy.sources?.flakes.includes("github:" + source) || !/^[\w.-]+$/.test(id) || !/^[\w.-]+\/[\w.-]+$/.test(source) ||
          ![node.locked, node.original].every(r => r.type === "github" && !r.host && `${r.owner}/${r.repo}` === source) ||
          !/^[0-9a-f]{40}$/.test(node.locked.rev ?? "")) { throw new Error("blocked: unexpected flake source") }
      if (node.original.rev) { outcomes[label] = "fixed"; continue }
      const repository = "github:" + source
      const branch = approvedBranch(repository)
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
        const url = compareURL(repository, c.sha)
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
        if (first <= now - hours * 3_600_000) { selected = c; break }
      }
      if (selected) {
        const lastModified = date(selected.commit.committer.date) / 1000
        node.locked.rev = selected.sha
        node.locked.lastModified = lastModified
        delete node.locked.narHash
        inputs.push(key)
        changes.push(`${id} -> ${selected.sha}`)
        outcomes[label] = "available"
      } else if (current) {
        outcomes[label] = `deferred: eligible from ${new Date(next).toISOString()}`
        deferred.push(`${id}: ${outcomes[label]}`)
      }
    } catch (error) { blocked(label, error) }
  }
  return { changes, deferred, inputs, outcomes, candidates, latestEligible }
}
