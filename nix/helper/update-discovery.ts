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
    inputs: Record<string, string>
    notifyCommand: string[]
    admitCommand: string[]
    preflightCommand: string[]
  }
  policy: { minimumReleaseAgeHours: number; ages: Record<string, number> }
  tools: Record<string, Manifest["tools"][string] & { hold?: string; floors: Record<string, string> }>
  claude?: unknown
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
  narHash?: string
  lastModified?: number
}
export interface Lock {
  root: string
  nodes: Record<string, { inputs: Record<string, string>; original: Revision; locked: Revision }>
}
export type Pins = Record<string, Pin>
export type Seen = Record<string, number>
type Release = {
  draft: boolean
  prerelease: boolean
  tag_name: string
  published_at: string
  assets: { name: string; digest: string; browser_download_url: string }[]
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

export async function github(url: string): Promise<unknown> {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(30000) })
  if (!response.ok) { throw new Error(`GitHub metadata: HTTP ${response.status}`) }
  return response.json()
}

// Only metadata is read here. Even a perfectly valid Git date is NOT an age witness.
export async function discover(m: Office, lock: Lock, pins: Pins, seen: Seen, now = Date.now(), get = github) {
  const changes: string[] = []
  const deferred: string[] = []
  const inputs: string[] = []
  const hours = Math.max(72, m.policy.minimumReleaseAgeHours)
  for (const [id, pin] of Object.entries(pins)) {
    if (id !== "opencode" || pin.recipe !== "github-release" || pin.source !== "upstream-release" ||
        !stable.test(pin.version) || pin.url !== releaseUrl(pin.version) || pin.metadata !== metadata(pin.version) ||
        !/^[0-9a-f]{64}$/.test(pin.hash) || !date(pin.releaseDate)) {
      throw new Error("blocked: invalid pins.json release provenance")
    }
    const tool = m.tools[id]
    if (!tool || tool.hold) { continue }
    if (tool.version !== pin.version) { throw new Error("conflict: applied OpenCode differs from pins.json") }
    const minimum = Math.max(hours, ...Object.keys(tool.floors).map(key => m.policy.ages[key] ?? 0))
    const releases = await get(`${api}${repo}/releases?per_page=100`) as Release[]
    let best = pin
    for (const release of releases) {
      const tag = release.tag_name
      const version = tag.slice(1)
      if (release.draft !== false || release.prerelease !== false || !tag.startsWith("v") || !stable.test(version) ||
          Bun.semver.order(version, best.version) <= 0) { continue }
      if (date(release.published_at) > now - minimum * 3600000) {
        deferred.push(`${id} ${version}: younger than ${minimum}h`)
        continue
      }
      if (Object.values(tool.floors).some(floor => Bun.semver.order(version, floor) < 0)) { continue }
      const file = release.assets.find(a => a.name === asset)
      if (!file || file.browser_download_url !== releaseUrl(version) || !/^sha256:[0-9a-f]{64}$/.test(file.digest)) {
        throw new Error("blocked: invalid OpenCode release asset")
      }
      best = { ...pin, version, releaseDate: release.published_at, url: file.browser_download_url,
        metadata: metadata(version), hash: file.digest.slice(7) }
    }
    if (best !== pin) {
      changes.push(`${id} ${pin.version} -> ${best.version}`)
      pins[id] = best
    }
  }
  for (const [id, source] of Object.entries(m.update.inputs)) {
    const key = lock.nodes[lock.root].inputs[id]
    const node = typeof key === "string" && lock.nodes[key]
    if (!node || !/^[\w.-]+$/.test(id) || !/^[\w.-]+\/[\w.-]+$/.test(source) ||
        ![node.locked, node.original].every(r => r.type === "github" && `${r.owner}/${r.repo}` === source) ||
        !/^[0-9a-f]{40}$/.test(node.locked.rev ?? "")) { throw new Error("blocked: unexpected flake source") }
    if (node.original.rev) { continue }
    const ref = node.original.ref ? `&sha=${encodeURIComponent(node.original.ref)}` : ""
    const commits = await get(`${api}${source}/commits?per_page=100${ref}`) as Commit[]
    const current = commits.findIndex(c => c.sha === node.locked.rev)
    if (current < 0) { throw new Error(`blocked: ${id} baseline outside GitHub history window`) }
    let selected: Commit | undefined
    for (const c of commits.slice(0, current)) {
      if (!/^[0-9a-f]{40}$/.test(c.sha)) { throw new Error("blocked: invalid GitHub revision") }
      const identity = `github:${source}/${c.sha}`
      const first = seen[identity] ??= now
      if (!Number.isSafeInteger(first) || first <= 0) { throw new Error("blocked: invalid first-seen ledger") }
      if (first <= now - hours * 3600000) { selected = c; break }
    }
    if (selected) {
      node.locked.rev = selected.sha
      node.locked.lastModified = date(selected.commit.committer.date) / 1000
      delete node.locked.narHash
      inputs.push(key)
      changes.push(`${id} -> ${selected.sha}`)
    } else if (current) { deferred.push(`${id}: first seen less than ${hours}h ago`) }
  }
  return { changes, deferred, inputs }
}
