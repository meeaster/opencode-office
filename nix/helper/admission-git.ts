import { compareURL, forge, reachable } from "./admission-authority.ts"
import { object, parse, string } from "./admission-json.ts"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { atomic } from "./commands/secrets.ts"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { age, metadata, minimumHours } from "./admission-packages.ts"
import type { Age } from "./admission-packages.ts"

export interface GitRecord {
  reachable?: string
  narHash?: string
  kind: "forge-event" | "first-seen"
  time: string
  metadata: string
}
export function observationPath(stateDir: string) {
  return join(stateDir, "admission", "first-seen.json")
}

export function observations(stateDir: string) {
  const path = observationPath(stateDir)
  const seen: Record<string, GitRecord> = {}
  if (existsSync(path)) {
    for (const [id, item] of Object.entries(parse(readFileSync(path, "utf8")))) {
      const record = object(item)
      if (record.kind !== "first-seen") { throw new Error("invalid observation") }
      seen[id] = { kind: record.kind, time: string(record.time), metadata: string(record.metadata) }
    }
  }
  return seen
}

export interface Lock {
  ref?: string
  type: string
  owner?: string
  repo?: string
  rev: string
  narHash: string
  host?: string
  url?: string
  // Set only for an input the applied configuration lets follow another branch.
  branch?: string
}
export interface GitPolicy {
  stateDir: string
  policy: { minimumReleaseAgeHours: number; ownerRepositories?: Array<string>; sources: { flakes: Array<string> } }
  gitEvidence: Record<string, GitRecord>
}

export function source(lock: Lock) {
  if (lock.type === "github" && !lock.host && /^[\w.-]+$/.test(lock.owner ?? "") && /^[\w.-]+$/.test(lock.repo ?? "")) {
    return `github:${lock.owner}/${lock.repo}`
  }
  if (lock.type === "git" && lock.url?.startsWith("file:///")) { return lock.url }
  throw new Error("unapproved flake input type or host")
}

export class Pending extends Error {
  static is(error: unknown): error is Pending {
    return error instanceof Error && error.constructor === Pending
  }

  constructor(readonly evidence: GitRecord, readonly eligibleFrom: string, hours: number) {
    super(`younger than ${hours} hours`)
  }
}

export function eligible(evidence: GitRecord, rule: Age, now: number) {
  const hours = minimumHours(rule)
  if (!Number.isFinite(now)) { throw new Error("invalid admission clock") }
  const start = Date.parse(evidence.time) + hours * 3_600_000
  if (evidence.kind === "first-seen" && Number.isFinite(start) && start > now) {
    age(evidence.time, rule, start)
    throw new Pending(evidence, new Date(start).toISOString(), hours)
  }
  age(evidence.time, rule, now)
  return evidence
}

// The observation is made only after the source confirms the identity.
export function observeExact(state: string, key: string, url: string, now = Date.now()) {
  const seen = observations(state)
  if (seen[key]?.metadata !== url) {
    seen[key] = { kind: "first-seen", time: new Date(now).toISOString(), metadata: url }
    atomic(observationPath(state), JSON.stringify(seen, null, 2) + "\n")
  }
  return seen[key]
}

function localRevision(repo: string, rev: string) {
  const git = (...args: Array<string>) => Bun.spawnSync(["git", "--no-replace-objects", "--no-lazy-fetch", "-C", fileURLToPath(repo), ...args],
    { env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, stderr: "ignore" })
  const type = git("cat-file", "-t", rev)
  if (!type.success || type.stdout.toString().trim() !== "commit" || !git("merge-base", "--is-ancestor", rev, "HEAD").success) { throw new Error("local Git revision not reachable from HEAD") }
}

// The setting comes from the applied controller, never from the candidate.
export function ownerRepository(m: GitPolicy, repo: string, lock: Lock) {
  if (lock.type !== "git" || !m.policy.ownerRepositories?.includes(repo)) { return false }
  if (!m.policy.sources.flakes.includes(repo)) { throw new Error("unapproved Git source") }
  if (!/^file:\/\/\/[\w./-]+$/.test(repo) || !/^[0-9a-f]{40}$/.test(lock.rev)) { throw new Error("invalid owner repository input") }
  const directory = fileURLToPath(repo)
  if (realpathSync(directory) !== directory) { throw new Error("expected a canonical owner repository") }
  localRevision(repo, lock.rev)
  return true
}

export async function gitAge(m: GitPolicy, repo: string, rev: string, observe: boolean, verify: boolean, clock: number | (() => number), query = metadata, branch?: string, offline = false, narHash?: string) {
  const now = typeof clock === "number" ? () => clock : clock
  if (!m.policy.sources.flakes.includes(repo)) { throw new Error("unapproved Git source") }
  if (!/^[0-9a-f]{40}$/.test(rev)) { throw new Error("missing locked Git revision") }
  const key = `${repo}/${rev}`
  const local = repo.startsWith("file:///")
  const url = local ? repo + "#HEAD" : compareURL(repo, rev, branch)
  const event = m.gitEvidence[key]
  if (!local && !branch && event?.kind === "forge-event") {
    if (offline) {
      const api = `https://api.github.com/repos/${repo.slice(7)}/`
      if (!event.metadata.startsWith(api) || !/^(pulls|actions\/runs)\/\d+$/.test(event.metadata.slice(api.length))) {
        throw new Error("unapproved event authority")
      }
      if (narHash !== undefined && event.narHash !== narHash) { throw new Error("changed input narHash") }
      return eligible({ ...event, reachable: url }, m.policy.minimumReleaseAgeHours, now())
    }
    const checked = await forge(repo, rev, event.metadata, query)
    if (checked.kind !== "forge-event" || checked.time !== event.time || checked.metadata !== event.metadata ||
        checked.reachable !== url) { throw new Error("forge event mismatch") }
    return eligible({ ...event, reachable: url }, m.policy.minimumReleaseAgeHours, now())
  }
  let evidence = observations(m.stateDir)[key]
  if (verify || (observe && (!local || evidence?.metadata !== url))) {
    if (local) {
      localRevision(repo, rev)
    } else {
      await reachable(repo, rev, query, branch)
    }
    if (observe) { evidence = observeExact(m.stateDir, key, url, now()) }
  }
  if (!evidence || evidence.metadata !== url) { throw new Error("missing independent Git age evidence") }
  return eligible(evidence, m.policy.minimumReleaseAgeHours, now())
}
