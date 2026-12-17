import { existsSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { guardUpdate, reconcileServices, snapshotServices } from "../lifecycle.ts"
import type { Lock, Office, Pins, Seen } from "../update-discovery.ts"
import { discover, github } from "../update-discovery.ts"
import { nixOptions } from "../update-nix.ts"
import { checkout, json, run, write, candidateManifest, sourceLock, sourcePins, observations, generationList } from "../update-source.ts"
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

function admit(m: Office, source: string) {
  const child = Bun.spawnSync([...m.update.admitCommand, source, "--json"], { stderr: "inherit" })
  const verdict: unknown = child.success && JSON.parse(child.stdout.toString())
  if (!verdict || typeof verdict !== "object" || !("ok" in verdict) || verdict.ok !== true) {
    throw new Error("blocked: policy admission refused")
  }
}

const keys = (value: Office["services"] | Office["jobPrograms"]) => Object.keys(value).sort().join("\0")
function preflight(m: Office, next: Office, gen: string, pins: Pins) {
  if (m.name !== next.name || m.dir !== next.dir || m.stateDir !== next.stateDir ||
      m.machine.managing !== next.machine.managing || keys(m.services) !== keys(next.services) ||
      keys(m.jobPrograms) !== keys(next.jobPrograms) || keys(m.lifecycle) !== keys(next.lifecycle) ||
      m.opencode?.url !== next.opencode?.url) { throw new Error("identity, listener or service topology changed; switch manually") }
  for (const [id, tool] of Object.entries(next.tools)) {
    if (pins[id] && pins[id].version !== tool.version) { throw new Error("pin not selected by candidate") }
    for (const bin of Object.values(tool.bins)) { run(["test", "-x", bin]) }
  }
  if (next.opencode && (!next.opencode.executable || run([next.opencode.executable, "--version"]) !== `opencode v${next.opencode.version}`)) {
    throw new Error("unexpected OpenCode version")
  }
  if (m.update.preflightCommand.length) { run([...m.update.preflightCommand, gen]) }
}

function activate(gen: string) {
  const result = Bun.spawnSync([join(gen, "activate")], {
    env: { ...process.env, OFFICE_UPDATE_TRANSACTION: "1" }, stdout: "inherit", stderr: "inherit",
  })
  if (!result.success || realpathSync(active) !== realpathSync(join(gen, "home-files", manifest))) {
    throw new Error("activation failed")
  }
}

async function transaction(m: Office, state: string, action: string, get: typeof github) {
  const u = m.update
  const journal = join(state, "transaction.json")
  if (existsSync(journal)) { throw new Error("intervention required: interrupted update or failed rollback") }
  const history = join(state, "history.json")
  const ledger = join(m.stateDir, "admission", "first-seen.json")
  const seen: Seen = existsSync(ledger) ? json(ledger, observations) : {}
  const result = { phase: "baseline", changes: [] as Array<string>, deferred: [] as Array<string>, pending: [] as Array<string>,
    outside: m.claude ? ["owner-installed Claude"] : [] }
  function report(status: string) {
    const record = { ...result, status, at: new Date().toISOString() }
    write(join(state, "last.json"), record)
    process.stdout.write(JSON.stringify(record) + "\n")
  }
  let dir: string | undefined
  let retain = false
  let restore: (() => Promise<void>) | undefined
  try {
    const owner = checkout(u.directory ?? process.cwd(), state)
    const lock: Lock = json(join(owner.dir, "flake.lock"), sourceLock)
    const file = join(owner.dir, "pins.json")
    const pins: Pins = existsSync(file) ? json(file, sourcePins) : {}
    result.phase = "discovery"
    const plan = await discover(m, lock, pins, seen, Date.now, get)
    if (plan.inputs.length || Object.keys(m.update.inputs).length) {
      mkdirSync(join(m.stateDir, "admission"), { recursive: true, mode: 0o700 })
      // Don't drop observations a policy check wrote during network requests.
      const latest = existsSync(ledger) ? json(ledger, observations) : {}
      write(ledger, { ...seen, ...latest })
    }
    result.changes = plan.changes
    result.deferred = plan.deferred
    if (!plan.changes.length) { return report(plan.deferred.length ? "deferred" : "current") }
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
    const files: Array<string> = []
    if (plan.inputs.length) {
      files.push("flake.lock")
    }
    if (plan.changes.length > plan.inputs.length) {
      files.push("pins.json")
      write(join(stage, "pins.json"), pins)
    }
    result.phase = "admission"
    // Admit the complete base graph before acquiring any newly eligible tree.
    // A revision has no NAR hash until prefetch. Re-admit the finished lock below.
    admit(m, stage)
    const options = nixOptions()
    const nix = (...args: Array<string>) => run(["nix", ...options, ...args], stage)
    if (plan.inputs.length) {
      for (const id of plan.inputs) {
        const input = lock.nodes[id].locked
        const ref = `github:${input.owner}/${input.repo}/${input.rev}`
        const data: unknown = JSON.parse(nix("flake", "prefetch", "--json", ref))
        if (!data || typeof data !== "object" || !("hash" in data) || typeof data.hash !== "string" || !data.hash.startsWith("sha256-")) { throw new Error("missing flake content hash") }
        input.narHash = data.hash
      }
      write(join(stage, "flake.lock"), lock)
      admit(m, stage)
    }
    result.phase = "build"
    const candidate = join(dir, "candidate")
    nix("build", "--no-update-lock-file", "--no-write-lock-file", "--out-link", candidate,
      `path:${stage}#homeConfigurations.${u.profile}.activationPackage`)
    const gen = realpathSync(candidate)
    result.phase = "preflight"
    const next: Office = json(join(gen, "home-files", manifest), candidateManifest)
    preflight(m, next, gen, pins)
    if (next.opencode) { await secret(next.opencode.passwordFile) }
    owner.unchanged()
    const profile = profilePath(m)
    const old = realpathSync(profile)
    function expire(saved: { profileLink: string; gen: string }) {
      const number = /^home-manager-([0-9]+)-link$/.exec(saved.profileLink)?.[1]
      const link = `${profile}-${number}-link`
      if (number && existsSync(link) && realpathSync(link) === saved.gen && readlinkSync(profile) !== saved.profileLink) {
        run(["nix-env", ...options, "--profile", profile, "--delete-generations", number])
      }
    }
    const root = join(dir, "previous")
    run(["nix-store", ...options, "--realise", old, "--add-root", root])
    const backup = join(dir, "approved")
    mkdirSync(backup)
    const snapshot = await snapshotServices(m, backup, options)
    const receipt = { dir, old, gen, snapshot, head: owner.head, baseline: owner.digest, changes: plan.changes }
    write(join(dir, "receipt.json"), receipt)
    const generations: Array<string> = existsSync(history) ? json(history, generationList) : []
    result.phase = "activation"
    const mark = () => write(journal, { ...receipt, phase: result.phase })
    mark()
    restore = async () => {
      const failed = readlinkSync(profile)
      guardUpdate(next)
      activate(old)
      await reconcileServices(m, snapshot, true, options)
      // A partial HM activation can advance the profile before updating its
      // current-home marker. Re-activating the old marker then skips the profile.
      if (realpathSync(profile) === gen && old !== gen) {
        run(["nix-env", ...options, "--profile", profile, "--set", old])
      }
      if (realpathSync(profilePath(m)) !== old) { throw new Error("previous profile not restored") }
      if (gen !== old) { expire({ profileLink: failed, gen }) }
    }
    activate(gen)
    result.phase = "readiness"
    mark()
    result.pending = await reconcileServices(next, snapshot, false, options)
    if (realpathSync(profilePath(next)) !== gen) { throw new Error("candidate profile not active") }
    result.phase = "persistence"
    mark()
    const profileLink = readlinkSync(profile)
    const commit = owner.persist(stage, files, u.commit)
    restore = undefined
    retain = true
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
        expire(saved)
        rmSync(entry, { recursive: true })
      }
      else if (entry !== dir) {
        rmSync(join(entry, "previous"), { force: true })
        rmSync(join(entry, "approved"), { recursive: true, force: true })
      }
    }
    rmSync(journal)
    report("updated")
  } catch (error) {
    const reason = error instanceof Error ? error.message : "unknown failure"
    let status = reason.startsWith("conflict:") ? "conflict" : result.phase === "admission" || reason.startsWith("blocked:")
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
  const [action = "apply"] = args
  if (args.length > 1 || (args.length && !["--timer", "--check"].includes(action))) {
    throw new Error("usage: office update [--check]")
  }
  if (action === "--timer" && m.update.mode === "manual") { throw new Error("manual updates only") }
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
    await transaction(m, state, action, get)
  } finally {
    await lock.stdin.end()
    await lock.exited
  }
}
