import { approvedBranch, compareURL } from "./admission-authority.ts"
import type { GitRecord } from "./admission-git.ts"
import type { Manifest } from "./runtime.ts"

export interface Office extends Manifest {
  update: {
    mode: "automatic" | "manual" | "notify"
    directory: string | null
    profile: string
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
  tools: Record<string, Manifest["tools"][string] & { hold?: string; floors: Record<string, string> }>
  claude?: { provision: boolean }
}

interface Pin {
  recipe: string
  source: string
  version: string
  releaseDate: string
  metadata: string
  url: string
  hash: string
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
export type Pins = Record<string, Pin>
export type Seen = Record<string, GitRecord>
type Release = {
  draft: boolean
  prerelease: boolean
  tag_name: string
  published_at: string
  assets: Array<{ name: string; created_at: string; digest: string; browser_download_url: string }>
}
type Commit = { sha: string; commit: { committer: { date: string } } }
const api = "https://api.github.com/repos/"
const repo = "anomalyco/opencode"
const asset = "opencode-linux-x64.tar.gz"
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const releaseUrl = (version: string) => `https://github.com/${repo}/releases/download/v${version}/${asset}`
const metadata = (version: string) => `${api}${repo}/releases/tags/v${version}`
function date(value: string) {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new Error("blocked: missing or invalid metadata date")
  }
  return Date.parse(value)
}

function record(value: unknown): value is { tag_name?: unknown; draft?: unknown; prerelease?: unknown; assets?: unknown; name?: unknown; sha?: unknown; commit?: unknown; committer?: unknown; date?: unknown } {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
function release(value: unknown): value is Release {
  return record(value) && typeof value.tag_name === "string" && typeof value.draft === "boolean" &&
    typeof value.prerelease === "boolean" && Array.isArray(value.assets) &&
    value.assets.every((file: unknown) => record(file) && typeof file.name === "string")
}
function commit(value: unknown): value is Commit {
  return record(value) && typeof value.sha === "string" && record(value.commit) &&
    record(value.commit.committer) && typeof value.commit.committer.date === "string"
}

export async function github(url: string): Promise<Array<Release> | Array<Commit> | Commit> {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(30_000) })
  if (!response.ok) { throw new Error(`GitHub metadata: HTTP ${response.status}`) }
  const data: unknown = await response.json()
  if (Array.isArray(data) && data.every(release)) { return data }
  if (Array.isArray(data) && data.every(commit)) { return data }
  if (commit(data)) { return data }
  throw new Error("invalid GitHub metadata")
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
  for (const [id, pin] of Object.entries(pins)) {
    const label = "pin " + id
    outcomes[label] = "current"
    try {
      if (id !== "opencode" || pin.recipe !== "github-release" || pin.source !== "upstream-release" ||
          !stable.test(pin.version) || pin.url !== releaseUrl(pin.version) || pin.metadata !== metadata(pin.version) ||
          !/^[0-9a-f]{64}$/.test(pin.hash) || !date(pin.releaseDate)) {
        throw new Error("blocked: invalid pins.json release provenance")
      }
      const tool = m.tools[id]
      if (!tool || tool.hold) { outcomes[label] = tool ? "held" : "disabled"; continue }
      if (tool.version !== pin.version) { throw new Error("conflict: applied OpenCode differs from pins.json") }
      const minimum = Math.max(hours, ...Object.keys(tool.floors).map(key => m.policy.ages[key] ?? 0))
      const releases = await get(`${api}${repo}/releases?per_page=100`)
      if (!Array.isArray(releases) || !releases.every(release)) { throw new Error("invalid releases") }
      let best = pin
      for (const release of releases) {
        const tag = release.tag_name
        const version = tag.slice(1)
        if (release.draft !== false || release.prerelease !== false || !tag.startsWith("v") || !stable.test(version) ||
            Bun.semver.order(version, best.version) <= 0) { continue }
        if (date(release.published_at) > now - minimum * 3_600_000) {
          deferred.push(`${id} ${version}: younger than ${minimum}h`)
          continue
        }
        if (Object.values(tool.floors).some(floor => Bun.semver.order(version, floor) < 0)) { continue }
        const file = release.assets.find(a => a.name === asset)
        if (!file || file.browser_download_url !== releaseUrl(version) || !/^sha256:[0-9a-f]{64}$/.test(file.digest)) {
          throw new Error("blocked: invalid OpenCode release asset")
        }
        if (date(file.created_at) > now - minimum * 3_600_000) {
          deferred.push(`${id} ${version}: asset younger than ${minimum}h`)
          continue
        }
        best = { ...pin, version, releaseDate: release.published_at, url: file.browser_download_url,
          metadata: metadata(version), hash: file.digest.slice(7) }
      }
      if (best !== pin) {
        changes.push(`${id} ${pin.version} -> ${best.version}`)
        pins[id] = best
        outcomes[label] = "available"
      } else if (deferred.some(d => d.startsWith(id + " "))) { outcomes[label] = "deferred" }
    } catch (error) { blocked(label, error) }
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
          if (Array.isArray(observed) || observed.sha !== c.sha) { throw new Error("blocked: GitHub revision mismatch") }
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
  return { changes, deferred, inputs, outcomes }
}
