import { workspace } from "../update-workspace.ts"
import { createHash } from "node:crypto"
import { cpSync, readFileSync, writeFileSync, existsSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { guardProjectConfig, guardUpdate, reconcileServices, snapshotServices } from "../lifecycle.ts"
import type { Lock, Office, Seen } from "../update-discovery.ts"
import { discover, github } from "../update-discovery.ts"
import { observationPath, observations } from "../admission-git.ts"
import { runNix, step, summary } from "../ui.ts"
import { nixOptions } from "../admission-nix.ts"
import { checkout, importGraph, json, run, write, candidateManifest, sourceLock, reviewed, generationList } from "../update-source.ts"
import { list, object, parse, string } from "../admission-json.ts"
import type { Pins } from "../update-tools.ts"
import { lockText, readPins, select } from "../update-tools.ts"
import { secret } from "../runtime.ts"

const manifest = ".local/share/office/current.json"
const active = join(homedir(), manifest)
function profilePath(m: Office) {
  for (const path of [m.update.profilePath, `/nix/var/nix/profiles/per-user/${process.env.USER}/home-manager`]) {
    if (!existsSync(path)) { continue }
    const gen = realpathSync(path)
    if (realpathSync(join(gen, "home-files", manifest)) === realpathSync(active)) { return path }
  }
  throw new Error("cannot identify active Home Manager generation")
}

function linkedGeneration(value: unknown): value is { gen: string; profileLink: string } {
  return value !== null && typeof value === "object" && "gen" in value && typeof value.gen === "string" &&
    "profileLink" in value && typeof value.profileLink === "string"
}

function admit(m: Office, stage: string, beforePrefetch?: string, offline = false) {
  const args = beforePrefetch ? [`--before-prefetch=${beforePrefetch}`] : []
  if (offline) { args.push("--offline") }
  const source = `${stage}#${m.update.profile}`
  const child = Bun.spawnSync([...m.update.admitCommand, source, "--json", ...args], { stderr: "inherit" })
  const verdict = parse(child.stdout.toString() || "{}")
  if (beforePrefetch && child.success && verdict.prefetchAllowed === true) { return }
  const reasons = list(verdict.reasons ?? []).map(string)
  const tools = object(verdict.tools ?? {})
  const pending: Array<string> = []
  if (!beforePrefetch) {
    for (const [id, tool] of Object.entries(m.tools)) {
      if (tool.source !== "upstream") { continue }
      if (!Object.hasOwn(tools, id) && reasons.length) { continue }
      const row = object(tools[id] ?? {})
      if (row.status === "admitted" || (row.status === "held" && tool.hold)) { continue }
      const reason = `${id}: ${row.reason ?? "missing admission result"}`
      if (row.status === "pending") {
        // Profile admission repeats the same pending failures in the global list.
        const messages = string(row.reason).split("; ")
        for (const message of messages) {
          const index = reasons.indexOf(message)
          if (index >= 0) { reasons.splice(index, 1) }
        }
        pending.push(reason + (row.eligibleAt ? `; eligible from ${row.eligibleAt}` : ""))
      } else if (!reasons.includes(String(row.reason))) { reasons.push(reason) }
    }
    if (pending.length && !reasons.length) { throw new Error("deferred: " + pending.join("; ")) }
    reasons.push(...pending)
    if (child.success && verdict.ok === true && !reasons.length) {
      const matches = list(verdict.paths ?? []).map(object).filter(row => row.path === `profile ${m.update.profile}`)
      if (matches.length !== 1) { throw new Error("missing unique admitted profile") }
      return string(object(matches[0].evidence).outPath)
    }
  }
  const dates = list(verdict.paths ?? []).map(object).flatMap(path => {
    if (!path.evidence || typeof path.evidence !== "object") { return [] }
    const evidence = object(path.evidence)
    return evidence.kind === "first-seen-pending" ? [string(evidence.eligibleFrom)] : []
  })
  if (dates.length && dates.length === reasons.length) {
    throw new Error(`deferred: eligible from ${dates.sort().at(-1)}; ${reasons.join("; ")}`)
  }
  throw new Error("policy admission refused: " + (reasons.join("; ") || "no verdict"))
}

const keys = (value: Office["services"] | Office["jobPrograms"]) => Object.keys(value).sort().join("\0")
function preflight(m: Office, next: Office, gen: string, pins: Pins) {
  if (m.name !== next.name || m.dir !== next.dir || m.stateDir !== next.stateDir ||
      m.machine.managing !== next.machine.managing || keys(m.services) !== keys(next.services) ||
      keys(m.jobPrograms) !== keys(next.jobPrograms) || keys(m.lifecycle) !== keys(next.lifecycle) ||
      m.opencode?.url !== next.opencode?.url) { throw new Error("identity, listener or service topology changed; switch manually") }
  guardProjectConfig(m, next)
  for (const [id, tool] of Object.entries(next.tools)) {
    if (tool.source === "upstream" && (!tool.recipe || pins[tool.recipe]?.version !== tool.version)) {
      throw new Error(`${id}: lock not selected by candidate`)
    }
    for (const bin of Object.values(tool.bins)) { run(["test", "-x", bin]) }
  }
  for (const [id, tool] of Object.entries(m.tools)) {
    if (tool.source === "upstream" && next.tools[id]?.recipe !== tool.recipe) {
      throw new Error(`${id}: recipe selection changed; switch manually`)
    }
  }
  if (next.opencode && (!next.opencode.executable || run([next.opencode.executable, "--version"]) !== `opencode v${next.opencode.version}`)) {
    throw new Error("unexpected OpenCode version")
  }
  if (m.update.preflightCommand.length) { run([...m.update.preflightCommand, gen]) }
}

function activate(gen: string, rollback = false) {
  const result = Bun.spawnSync([join(gen, "activate")], {
    env: { ...process.env, OFFICE_UPDATE_TRANSACTION: "1", OFFICE_UPDATE_ROLLBACK: rollback ? "1" : "0" }, stdout: 2, stderr: "inherit",
  })
  if (!result.success || realpathSync(active) !== realpathSync(join(gen, "home-files", manifest))) {
    throw new Error("activation failed")
  }
}

type Snapshot = Awaited<ReturnType<typeof snapshotServices>>
type Admitted = { snapshot: string; output: string }

async function admitGeneration(m: Office, stage: string, options: Array<string>, offline = false) {
  const snapshot = await runNix("Stage source", ["nix-store", ...options, "--add", stage])
  if (!/^\/nix\/store\/[a-z0-9]{32}-source$/.test(snapshot)) { throw new Error("invalid staged source") }
  const output = string(admit(m, snapshot, undefined, offline))
  return { snapshot, output }
}

async function buildGeneration(m: Office, admitted: Admitted, dir: string, options: Array<string>, pins: Pins, beforePreflight: () => void) {
  const candidate = join(dir, "candidate")
  await runNix("Build generation", ["nix", ...options, "--offline", "build", "--no-update-lock-file", "--no-write-lock-file", "--out-link", candidate,
    `path:${admitted.snapshot}#homeConfigurations.${m.update.profile}.activationPackage`])
  const gen = realpathSync(candidate)
  if (gen !== admitted.output) { throw new Error("built activation differs from admitted profile") }
  beforePreflight()
  const next: Office = json(join(gen, "home-files", manifest), candidateManifest)
  preflight(m, next, gen, pins)
  if (next.opencode) { await secret(next.opencode.passwordFile) }
  return { gen, next }
}

async function protectGeneration(m: Office, dir: string, old: string, options: Array<string>) {
  const root = join(dir, "previous")
  await runNix("Protect previous generation", ["nix-store", ...options, "--realise", old, "--add-root", root])
  const backup = join(dir, "approved")
  mkdirSync(backup)
  const snapshot = await snapshotServices(m, backup, options)
  return snapshot
}

async function activateGeneration(next: Office, gen: string, snapshot: Snapshot, options: Array<string>,
  restart: ReadonlyArray<string>, afterActivation: () => void) {
  activate(gen)
  afterActivation()
  const pending = await reconcileServices(next, snapshot, false, options, restart)
  if (realpathSync(profilePath(next)) !== gen) { throw new Error("candidate profile not active") }
  return pending
}

async function restoreGeneration(m: Office, next: Office, profile: string, gen: string, old: string,
  snapshot: Snapshot, options: Array<string>, restart: ReadonlyArray<string> = []) {
  guardUpdate(next)
  activate(old, true)
  await reconcileServices(m, snapshot, true, options, restart)
  // A partial HM activation can advance the profile before updating its
  // current-home marker. Re-activating the old marker then skips the profile.
  if (realpathSync(profile) === gen && old !== gen) {
    await runNix("Restore generation", ["nix-env", ...options, "--profile", profile, "--set", old])
  }
  if (realpathSync(profilePath(m)) !== old) { throw new Error("previous profile not restored") }
}

// A reviewed migration supplies its own staging and final health gates under the updater lock.
export async function switchReviewed(m: Office, stage: string, dir: string, restart: ReadonlyArray<string>,
  verify: (gen: string, snapshot: Snapshot) => Promise<void>) {
  const journal = join(m.stateDir, "updates/transaction.json")
  if (existsSync(journal)) { throw new Error("interrupted update; inspect transaction") }
  const profile = profilePath(m)
  const old = realpathSync(profile)
  const options = nixOptions()
  const source = join(dir, "source")
  cpSync(stage, source, { recursive: true, force: false, errorOnExist: true })
  const admitted = await admitGeneration(m, source, options)
  const pins = readPins(join(admitted.snapshot, "tools.lock.json"))
  const { gen, next } = await buildGeneration(m, admitted, dir, options, pins, () => {})
  const snapshot = await protectGeneration(m, dir, old, options)
  if (restart.some(id => !snapshot.active[id])) { throw new Error("requested service is inactive") }
  const receipt = { dir, old, gen, snapshot, phase: "reviewed switch" }
  write(join(dir, "receipt.json"), receipt)
  write(journal, receipt)
  try {
    const pending = await activateGeneration(next, gen, snapshot, options, restart, () => {})
    if (pending.length) { throw new Error("unapproved service changes: " + pending.join(", ")) }
    await verify(gen, snapshot)
  } catch (error) {
    await restoreGeneration(m, next, profile, gen, old, snapshot, options, restart)
    rmSync(journal)
    throw error
  }
  rmSync(journal)
}

export async function transaction(m: Office, state: string, action: string, get = github) {
  const local = action === "local" || action === "preview"
  const u = m.update
  const journal = join(state, "transaction.json")
  if (existsSync(journal)) { throw new Error("intervention required: interrupted update or failed rollback") }
  const history = join(state, "history.json")
  const ledger = observationPath(m.stateDir)
  const seen: Seen = observations(m.stateDir)
  const result = { reason: "", latestEligible: {} as Record<string, string>, outcomes: {} as Record<string, string>, phase: "baseline", changes: [] as Array<string>, deferred: [] as Array<string>, pending: [] as Array<string>,
    outside: m.claude && !m.claude.provision ? ["owner-installed Claude"] : [] }
  function report(status: string) {
    const record = { ...result, status, at: new Date().toISOString() }
    write(join(state, "last.json"), record)
    const count = result.changes.length
    summary(`${status} · ${count} change${count === 1 ? "" : "s"} · ${result.deferred.length} deferred · ${result.pending.length} pending`, record)
  }
  let dir: string | undefined
  let retain = false
  let restore: (() => Promise<void>) | undefined
  try {
    if (local && (!u.workspace || !u.directory)) { throw new Error("office apply requires office.update.workspace and office.update.directory") }
    const source = u.workspace && u.directory ? workspace(u.workspace, u.directory, local) : undefined
    if (source) { Object.assign(result, { workspace: source.report }) }
    const owner = source ?? checkout(u.directory ?? process.cwd(), state)
    const lock: Lock = json(join(owner.dir, "flake.lock"), sourceLock)
    const file = join(owner.dir, "tools.lock.json")
    const pins: Pins = existsSync(file) ? readPins(file) : {}
    result.phase = "discovery"
    const plan: Awaited<ReturnType<typeof discover>> = local
      ? { inputs: [], changes: [], deferred: [], candidates: {}, latestEligible: {}, outcomes: {} }
      : await step("Check releases", () => discover(m, lock, pins, seen, Date.now, get))
    if (!local && (plan.inputs.length || Object.keys(m.update.inputs).length)) {
      mkdirSync(join(m.stateDir, "admission"), { recursive: true, mode: 0o700 })
      // Don't drop observations a policy check wrote during network requests.
      const latest = observations(m.stateDir)
      write(ledger, { ...seen, ...latest })
    }
    result.latestEligible = plan.latestEligible
    result.outcomes = plan.outcomes
    result.changes = plan.changes
    result.deferred = plan.deferred
    if (Object.values(plan.outcomes).some(s => s.startsWith("blocked:"))) { throw new Error("blocked: discovery refused") }
    if (!local && !plan.changes.length) {
      return report(plan.deferred.length ? "deferred" : "current")
    }
    if (action === "--check") { return report("available") }
    if (action === "--timer" && u.mode === "notify") {
      result.phase = "notification"
      run([...u.notifyCommand, `Office updates: ${plan.changes.join(", ")}`])
      return report("notified")
    }
    result.phase = "stage"
    dir = mkdtempSync(join(state, "generation-"))
    const stage = join(dir, "source")
    owner.unchanged(stage)
    if (action === "--timer") { reviewed(stage, u.reviewedSource) }
    result.phase = "admission"
    const options = nixOptions()
    const nix = (label: string, ...args: Array<string>) => runNix(label, ["nix", ...options, ...args], stage)
    const lockPath = join(stage, "flake.lock")
    const pinPath = join(stage, "tools.lock.json")
    // Keep admission, build and persistence on one immutable snapshot even
    // when a later input fails and its staging edits have to be discarded.
    let admitted: Admitted | undefined
    async function approve() {
      admitted = await admitGeneration(m, stage, options, local)
    }
    const files: Array<string> = []
    const accepted: Array<string> = []
    if (local) { await approve() }
    const reject = (label: string, error: unknown) => {
      const message = error instanceof Error ? error.message : "admission failed"
      if (message.startsWith("deferred:")) {
        plan.deferred.push(`${label}: ${message}`)
        plan.outcomes[label] = message
      } else { plan.outcomes[label] = "blocked: " + message }
    }
    if (Object.keys(plan.candidates).length) {
      const original = readFileSync(pinPath)
      const proposed = { ...pins, ...plan.candidates }
      writeFileSync(pinPath, lockText(proposed))
      try {
        await approve()
        files.push("tools.lock.json")
        accepted.push(...plan.changes.slice(0, plan.changes.length - plan.inputs.length))
        Object.assign(pins, plan.candidates)
      } catch (error) {
        for (const [id, tool] of Object.entries(m.tools)) {
          if (tool.recipe && plan.candidates[tool.recipe]) {
            reject("pin " + id, error)
            delete plan.latestEligible[id]
          }
        }
        writeFileSync(pinPath, original)
      }
    }
    for (const id of plan.inputs) {
      const name = Object.keys(m.update.inputs).find(key => lock.nodes[lock.root].inputs?.[key] === id)
      if (!name) { throw new Error("missing staged input name") }
      const input = lock.nodes[id].locked
      const previous = readFileSync(lockPath)
      try {
        const staged = json(lockPath, sourceLock)
        staged.nodes[id].locked = input
        write(lockPath, staged)
        admit(m, stage, id)
        const ref = `github:${input.owner}/${input.repo}/${input.rev}`
        const data: unknown = JSON.parse(await nix("Prefetch input", "flake", "prefetch", "--json", ref))
        if (!data || typeof data !== "object" || !("hash" in data) || typeof data.hash !== "string" ||
            !/^sha256-[A-Za-z0-9+/]{43}=$/.test(data.hash) || !("storePath" in data) || typeof data.storePath !== "string") {
          throw new Error("missing flake content hash or path")
        }
        input.narHash = data.hash
        if (staged.nodes[id].flake !== false) { importGraph(staged, name, data.storePath) }
        write(lockPath, staged)
        if (action === "--timer") {
          const hash = createHash("sha256").update(readFileSync(lockPath)).digest("hex")
          if (!u.reviewedLocks.includes(hash)) { throw new Error(`candidate flake.lock needs review (sha256 ${hash})`) }
        }
        await approve()
        if (!files.includes("flake.lock")) { files.push("flake.lock") }
        accepted.push(`${name} -> ${input.rev}`)
      } catch (error) {
        writeFileSync(lockPath, previous)
        reject("input " + name, error)
      }
    }
    result.changes = accepted
    if (Object.values(plan.outcomes).some(s => s.startsWith("blocked:"))) { throw new Error("blocked: policy admission refused") }
    if (!local && !accepted.length) {
      return report("deferred")
    }
    if (!admitted) { throw new Error("missing admitted snapshot") }
    result.phase = "build"
    const { gen, next } = await buildGeneration(m, admitted, dir, options, pins, () => { result.phase = "preflight" })
    owner.unchanged()
    const profile = profilePath(m)
    const old = realpathSync(profile)
    if (local) {
      if (gen === old) { return report("already current") }
      accepted.push(gen)
      if (action === "preview") { return report("available") }
    }
    async function expire(saved: { profileLink: string; gen: string }) {
      const number = /^home-manager-([0-9]+)-link$/.exec(saved.profileLink)?.[1]
      const link = `${profile}-${number}-link`
      if (number && existsSync(link) && realpathSync(link) === saved.gen && readlinkSync(profile) !== saved.profileLink) {
        await runNix("Expire generation", ["nix-env", ...options, "--profile", profile, "--delete-generations", number])
      }
    }
    const snapshot = await protectGeneration(m, dir, old, options)
    const receipt = { dir, old, gen, snapshot, head: owner.head, baseline: owner.digest, changes: accepted }
    write(join(dir, "receipt.json"), receipt)
    const generations: Array<string> = existsSync(history) ? json(history, generationList) : []
    result.phase = "activation"
    const mark = () => write(journal, { ...receipt, phase: result.phase })
    mark()
    restore = async () => {
      const failed = readlinkSync(profile)
      await restoreGeneration(m, next, profile, gen, old, snapshot, options)
      if (gen !== old) { await expire({ profileLink: failed, gen }) }
    }
    result.pending = await activateGeneration(next, gen, snapshot, options, [], () => {
      result.phase = "readiness"
      mark()
    })
    result.phase = "persistence"
    mark()
    const profileLink = readlinkSync(profile)
    if (local) { owner.unchanged() }
    const commit = local ? owner.head : await owner.persist(admitted.snapshot, files, u.commit)
    restore = undefined
    retain = true
    for (const [id, status] of Object.entries(result.outcomes)) {
      if (status === "available") { result.outcomes[id] = "updated" }
    }
    result.phase = "retention"
    write(join(dir, "receipt.json"), { ...receipt, profileLink, commit, pending: result.pending })
    generations.push(dir)
    const keep = generations.slice(-u.keepGenerations)
    write(history, keep)
    for (const entry of generations) {
      if (!entry.startsWith(state + "/generation-") || entry.slice(state.length + 1).includes("/")) {
        throw new Error("invalid update history")
      }
      if (!keep.includes(entry)) {
        const saved = json(join(entry, "receipt.json"), linkedGeneration)
        await expire(saved)
        rmSync(entry, { recursive: true })
      }
      else if (entry !== dir) {
        rmSync(join(entry, "previous"), { force: true })
        rmSync(join(entry, "approved"), { recursive: true, force: true })
      }
    }
    rmSync(journal)
    if (source && !local) {
      result.phase = "publish"
      source.publish(commit)
    }
    report(local ? "applied" : "updated")
  } catch (error) {
    const reason = error instanceof Error ? error.message : "unknown failure"
    result.reason = reason
    let status = result.phase === "publish" ? "updated, refresh or push failed" : result.phase === "retention" ? "updated, retention failed" : reason.startsWith("conflict:") ? "conflict" : result.phase === "admission" || reason.startsWith("blocked:")
      ? "blocked" : result.phase === "notification" ? "delivery failed" : "failed"
    if (restore) {
      try {
        await restore()
        rmSync(journal)
        status += ", rolled back"
      } catch (error_) {
        retain = true
        report("rollback failed")
        throw new Error(`rollback failed: ${String(error_)}; original: ${reason}`, { cause: error_ })
      }
    }
    report(status)
    throw new Error(`${status} (${result.phase}): ${reason}`, { cause: error })
  } finally {
    if (dir && !retain) { rmSync(dir, { recursive: true, force: true }) }
  }
}

export default async function update(m: Office, args: Array<string>, get = github) {
  args = args.filter(arg => arg !== "--json")
  // Bootstrap from a reviewed, lazily projected profile before any upstream package exists.
  if (args.length === 1 && args[0] === "--lock") {
    const pins: Pins = {}
    const now = Date.now()
    for (const tool of Object.values(m.tools)) {
      if (tool.source !== "upstream") { continue }
      const id = string(tool.recipe)
      pins[id] = await select(m, tool, undefined, now, get, [])
    }
    process.stdout.write(lockText(pins))
    return
  }
  const [action = "apply"] = args
  if (args.length > 1 || (args.length && !["--timer", "--check"].includes(action))) {
    throw new Error("usage: office update [--check | --lock] [--json]")
  }
  if (action === "--timer" && m.update.mode === "manual") { throw new Error("manual updates only") }
  await withUpdateLock(m, state => transaction(m, state, action, get))
}

export async function withUpdateLock(m: Office, work: (state: string) => Promise<void>) {
  if (process.env.OFFICE_MANIFEST) { throw new Error("update requires the activated profile") }
  process.env.PATH = `${m.update.path}:${process.env.PATH}`
  guardUpdate(m)
  const state = join(m.stateDir, "updates")
  mkdirSync(state, { recursive: true, mode: 0o700 })
  const lock = Bun.spawn([m.update.flock, "-n", "-E", "75", join(state, "lock"), "sh", "-c", "echo locked; cat >/dev/null"],
    { stdin: "pipe", stdout: "pipe", stderr: "inherit" })
  try {
    if ((await lock.stdout.getReader().read()).done) {
      throw new Error(await lock.exited === 75 ? "update already running" : "cannot lock updates")
    }
    await work(state)
  } finally {
    await lock.stdin.end()
    await lock.exited
  }
}
