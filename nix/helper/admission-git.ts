import { object, parse, string } from "./admission-json.ts"
import { existsSync, readFileSync } from "node:fs"
import { atomic } from "./commands/secrets.ts"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { age, metadata } from "./admission-packages.ts"

export interface GitRecord {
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
  gitEvidence: Record<string, GitRecord>
}

export function source(lock: Lock) {
  if (lock.type === "github" && !lock.host && /^[\w.-]+$/.test(lock.owner ?? "") && /^[\w.-]+$/.test(lock.repo ?? "")) {
    return `github:${lock.owner}/${lock.repo}`
  }
  if (lock.type === "git" && lock.url?.startsWith("file:///")) { return lock.url }
  throw new Error("unapproved flake input type or host")
}

export async function gitAge(m: GitPolicy, repo: string, rev: string, observe: boolean, verify: boolean, now: number, query = metadata) {
  if (!m.policy.sources.flakes.includes(repo)) { throw new Error("unapproved Git source") }
  if (!/^[0-9a-f]{40}$/.test(rev)) { throw new Error("missing locked Git revision") }
  const key = `${repo}/${rev}`
  const api = `https://api.github.com/repos/${repo.slice(7)}`
  const path = observationPath(m.stateDir)
  const seen = observations(m.stateDir)
  let evidence = m.gitEvidence[key] ?? seen[key]
  const local = repo.startsWith("file:///")
  const url = local ? repo : `${api}/commits/${rev}`
  if (!evidence && observe) {
    if (local) {
      const result = Bun.spawnSync(["git", "--no-replace-objects", "--no-lazy-fetch", "-C", fileURLToPath(repo), "cat-file", "-t", rev],
        { env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, stderr: "ignore" })
      if (!result.success || result.stdout.toString().trim() !== "commit") { throw new Error("local Git revision not present") }
    } else {
      const commit = parse(await query(url))
      if (commit.sha !== rev) { throw new Error("forge revision mismatch") }
    }
    evidence = { kind: "first-seen", time: new Date(now).toISOString(), metadata: url }
    // Other references can finish their forge requests while this one is in flight.
    const latest = existsSync(path) ? parse(readFileSync(path, "utf8")) : {}
    if (!Object.hasOwn(latest, key)) {
      atomic(path, JSON.stringify({ ...latest, [key]: evidence }, null, 2) + "\n")
    }
  }
  if (!evidence) { throw new Error("missing independent Git age evidence") }
  if (evidence.kind === "forge-event") {
    const merge = evidence.metadata.startsWith(`${api}/pulls/`)
    if (!merge && !evidence.metadata.startsWith(`${api}/actions/runs/`)) { throw new Error("unapproved event authority") }
    if (verify) {
      const run = parse(await query(evidence.metadata))
      if (merge ? run.merge_commit_sha !== rev || run.merged_at !== evidence.time : run.head_sha !== rev || run.created_at !== evidence.time) { throw new Error("forge event mismatch") }
    }
  } else if (evidence.kind !== "first-seen" || evidence.metadata !== url) {
    throw new Error("invalid Git age evidence")
  }
  age(evidence.time, m.policy.minimumReleaseAgeHours, now)
  return evidence
}
