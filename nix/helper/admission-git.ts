import { compareURL, forge, reachable } from "./admission-authority.ts"
import { object, parse, string } from "./admission-json.ts"
import { existsSync, readFileSync } from "node:fs"
import { atomic } from "./commands/secrets.ts"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { age, metadata } from "./admission-packages.ts"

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
  type: string
  owner?: string
  repo?: string
  rev: string
  narHash: string
  host?: string
  url?: string
}
export interface GitPolicy {
  stateDir: string
  policy: { minimumReleaseAgeHours: number; sources: { flakes: Array<string> } }
  verified?: Record<string, { kind: string; time: string; metadata: string; reachable?: string; hash?: string; created?: string }>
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

export function eligible(evidence: GitRecord, hours: number, now: number) {
  if (!Number.isFinite(now)) { throw new Error("invalid admission clock") }
  const start = Date.parse(evidence.time) + Math.max(hours, 72) * 3_600_000
  if (evidence.kind === "first-seen" && Number.isFinite(start) && start > now) {
    age(evidence.time, hours, start)
    throw new Pending(evidence, new Date(start).toISOString(), hours)
  }
  age(evidence.time, hours, now)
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

export async function gitAge(m: GitPolicy, repo: string, rev: string, observe: boolean, verify: boolean, clock: number | (() => number), query = metadata) {
  const now = typeof clock === "number" ? () => clock : clock
  if (!m.policy.sources.flakes.includes(repo)) { throw new Error("unapproved Git source") }
  if (!/^[0-9a-f]{40}$/.test(rev)) { throw new Error("missing locked Git revision") }
  const key = `${repo}/${rev}`
  const local = repo.startsWith("file:///")
  const url = local ? repo + "#HEAD" : compareURL(repo, rev)
  const event = m.gitEvidence[key]
  const receipt = m.verified?.[key]
  if (!local && event?.kind === "forge-event") {
    const checked = verify || !receipt ? await forge(repo, rev, event.metadata, query) : receipt
    if (checked.kind !== "forge-event" || checked.time !== event.time || checked.metadata !== event.metadata ||
        checked.reachable !== url) { throw new Error("forge event mismatch") }
    return eligible({ ...event, reachable: url }, m.policy.minimumReleaseAgeHours, now())
  }
  let evidence = observations(m.stateDir)[key]
  if (verify || (observe && (!local || evidence?.metadata !== url))) {
    if (local) {
      const git = (...args: Array<string>) => Bun.spawnSync(["git", "--no-replace-objects", "--no-lazy-fetch", "-C", fileURLToPath(repo), ...args],
        { env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, stderr: "ignore" })
      const type = git("cat-file", "-t", rev)
      if (!type.success || type.stdout.toString().trim() !== "commit" || !git("merge-base", "--is-ancestor", rev, "HEAD").success) { throw new Error("local Git revision not reachable from HEAD") }
    } else {
      await reachable(repo, rev, query)
    }
    if (observe) { evidence = observeExact(m.stateDir, key, url, now()) }
  }
  if (!evidence || evidence.metadata !== url) { throw new Error("missing independent Git age evidence") }
  return eligible(evidence, m.policy.minimumReleaseAgeHours, now())
}
