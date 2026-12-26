import { parse } from "./admission-json.ts"
import { runNix } from "./ui.ts"
import { nixOptions } from "./admission-nix.ts"
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, join, resolve } from "node:path"
import type { Manifest, Server } from "./runtime.ts"
import { ready } from "./runtime.ts"
import { takeover, protectCaller } from "./takeover.ts"

type Approval = {
  unit: string
  retained?: Array<string>
  server?: Server
  verified?: { pid: number; invocation: string }
}
type Records = Record<string, Approval>
const base = (m: Manifest) => join(m.stateDir, "approved")
const receipt = (m: Manifest) => join(base(m), "receipt.json")
const directory = join(homedir(), ".config/systemd/user")
const name = (m: Manifest, id: string) => `office-${m.name}-${id}.service`
const root = (m: Manifest, unit: string) => join(base(m), basename(unit))
const marker = (m: Manifest) => join(base(m), "jobs")
const timers = (m: Pick<Manifest, "name"> & { jobPrograms?: Record<string, string> }) =>
  Object.keys(m.jobPrograms ?? {}).map(id => `office-${m.name}-job-${id}.timer`)

async function retain(...args: Array<string>) {
  await runNix("Protect service unit", ["nix-store", ...args], undefined, `failed: nix-store ${args.join(" ")}`)
}

function run(...cmd: Array<string>) {
  const result = Bun.spawnSync(cmd, { env: process.env, stderr: "inherit" })
  if (!result.success) { throw new Error(`failed: ${cmd.join(" ")}`) }
  return result.stdout.toString().trim()
}
const ctl = (...args: Array<string>) => run("systemctl", "--user", ...args)
function show(unit: string) {
  const keys = "FragmentPath,ActiveState,MainPID,InvocationID,DropInPaths,NeedDaemonReload,LoadState"
  const values = ctl("show", `--property=${keys}`, unit)
  const fields: Record<string, string> = {}
  for (const line of values.split("\n")) {
    const i = line.indexOf("=")
    fields[line.slice(0, i)] = line.slice(i + 1)
  }
  return fields
}

export async function claim(m: Manifest) {
  const file = Bun.file(m.machine.claim)
  if (!await file.exists()) { throw new Error("no machine claim; activate the office first") }
  const owner: unknown = await file.json()
  if (!object(owner) || owner.name !== m.name || owner.stateDir !== m.stateDir || owner.dir !== m.dir) {
    throw new Error(`another office owns ${m.machine.claim}`)
  }
}

function object(value: unknown): value is { name?: unknown; stateDir?: unknown; dir?: unknown; unit?: unknown; retained?: unknown; services?: unknown; lifecycle?: unknown; jobPrograms?: unknown } {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function unitPath(path: unknown): path is string {
  return typeof path === "string" && /^\/nix\/store\/[a-z0-9]{32}-[^/]+$/.test(path)
}

function valid(value: unknown): value is Records {
  return object(value) && Object.entries(value).every(([key, a]) =>
    /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(key) && object(a) &&
    unitPath(a.unit) && (a.retained === undefined || (Array.isArray(a.retained) && a.retained.every(unitPath))))
}

export function records(m: Manifest): Records {
  if (!existsSync(receipt(m))) { return {} }
  const saved: unknown = JSON.parse(readFileSync(receipt(m), "utf8"))
  if (!valid(saved)) { throw new Error("invalid service receipt") }
  return saved
}

function write(path: string, text: string) {
  const temp = `${path}.${process.pid}`
  writeFileSync(temp, text, { mode: 0o600, flag: "wx" })
  renameSync(temp, path)
}

function save(m: Manifest, approvals: Records) {
  if (Object.keys(approvals).length) { write(receipt(m), JSON.stringify(approvals)) }
  else { rmSync(receipt(m), { force: true }) }
}

function inspect(m: Manifest, id: string, approved?: Approval) {
  const unit = name(m, id)
  const path = join(directory, unit)
  const state = show(unit)
  const file = lstatSync(path, { throwIfNoEntry: false })
  if (!approved) {
    if (file || state.LoadState !== "not-found" || state.ActiveState !== "inactive" || state.DropInPaths) {
      throw new Error(`${unit}: refusing to replace an unmanaged unit`)
    }
  } else if (!file?.isFile() || state.FragmentPath !== path || state.DropInPaths ||
    state.NeedDaemonReload !== "no" || state.LoadState !== "loaded" ||
    readlinkSync(root(m, approved.unit)) !== approved.unit ||
    !readFileSync(path).equals(readFileSync(approved.unit))) {
    throw new Error(`${unit}: edited, shadowed or stale unit; inspect systemctl --user cat ${unit}`)
  }
  return state
}

export function readinessServer(m: Manifest, id: string, approved: Approval) {
  const server = approved.server
  const next = m.opencode
  // Project config is published on activation, even when the launch unit stays identical.
  if (id !== "opencode" || !server || !next || server.configSource || next.configSource) { return server }
  return { ...server, expect: next.expect, readinessTimeout: next.readinessTimeout }
}

async function verify(m: Manifest, id: string, approved: Approval, previous?: string) {
  const before = inspect(m, id, approved)
  const pid = Number(before.MainPID)
  const invocation = before.InvocationID
  if (before.ActiveState !== "active" || !(pid > 1) || !invocation || invocation === previous) {
    throw new Error(`${id}: no new active invocation`)
  }
  const server = readinessServer(m, id, approved)
  if (server && (await ready(server)).pid !== pid) {
    throw new Error(`${id}: answering PID differs from MainPID`)
  }
  const after = inspect(m, id, approved)
  if (after.ActiveState !== "active" || after.MainPID !== before.MainPID || after.InvocationID !== invocation) {
    throw new Error(`${id}: invocation changed during readiness`)
  }
  return { pid, invocation }
}

// Provider programs receive the same recorded OFFICE_MANIFEST as the caller.
// Status must stay a single JSON document even when a provider is unavailable.
export function providers(m: Manifest, action: "up" | "down" | "status" | "check" | "withdraw", mode?: string, keep?: Manifest["lifecycle"]) {
  const results: Record<string, string | ReturnType<typeof parse>> = {}
  for (const [id, program] of Object.entries(m.lifecycle)) {
    if (keep && Object.hasOwn(keep, id)) { continue }
    const args = mode === "--upgrade" ? [action, mode] : [action]
    const result = Bun.spawnSync([program, ...args], {
      stderr: "inherit", stdout: action === "status" ? "pipe" : "inherit",
    })
    if (!result.success) {
      if (action !== "status") { throw new Error(`${id}: ${action} failed`) }
      results[id] = { unavailable: `${id} status failed` }
    } else if (action === "status") {
      const text = result.stdout?.toString().trim() ?? ""
      results[id] = text
      if (text.startsWith("{")) {
        try {
          results[id] = parse(text)
        } catch { /* Plain text providers may also start with a brace. */ }
      }
    }
  }
  return results
}

function releaseRoots(m: Manifest, approvals: Records, units: Array<string>) {
  for (const unit of units) {
    if (!Object.values(approvals).some(a => a.unit === unit || a.retained?.includes(unit))) {
      rmSync(root(m, unit), { force: true })
    }
  }
}

export async function detachUpgrade(m: Manifest) {
  if (process.env.OFFICE_DETACHED_UPGRADE === "1") {
    throw new Error("refusing recursive detached upgrade")
  }
  if (!m.machine.managing) { return }
  await claim(m)
  const approvals = records(m)
  for (const id of Object.keys(m.services)) { inspect(m, id, approvals[id]) }
  // Let systemd reject overlapping workers before either can race on service receipts.
  const unit = `office-upgrade@${m.name.replaceAll(/[^a-zA-Z0-9-]/g, "-")}.service`
  const manifest = process.env.OFFICE_MANIFEST
  const variables = [
    "PATH", "HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME",
    "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "OFFICE_VERBOSE", "DOCKER_HOST", "DOCKER_CONTEXT", "WSL_INTEROP",
  ].filter(key => process.env[key] !== undefined)
  // The user manager has its own environment. Match the office wrapper and
  // never pick a different manifest or Docker endpoint from that environment.
  const unset = [
    "BUN_OPTIONS", "NODE_OPTIONS", "NODE_PATH", "OFFICE_UPDATE_TRANSACTION", "OFFICE_UPDATE_ROLLBACK",
    ...["OFFICE_MANIFEST", "DOCKER_HOST", "DOCKER_CONTEXT"].filter(key => process.env[key] === undefined),
  ]
  const command = [
    "systemd-run", "--user", "--collect", `--unit=${unit}`,
    // systemd-run 259 drops --working-directory=/, leaving user units in HOME.
    "--service-type=exec", "--property=WorkingDirectory=/", `--property=UnsetEnvironment=${unset.join(" ")}`,
    "--setenv=OFFICE_DETACHED_UPGRADE=1",
    ...(manifest === undefined ? [] : [`--setenv=OFFICE_MANIFEST=${resolve(manifest)}`]),
    ...variables.map(key => `--setenv=${key}`),
    "--",
    process.execPath, "--no-install", "--no-env-file", "--config=/dev/null", Bun.main,
    "up", "--upgrade",
  ]
  let result: ReturnType<typeof Bun.spawnSync>
  try {
    result = Bun.spawnSync(command, { stdout: "pipe", stderr: "pipe" })
  } catch (error) {
    throw new Error(`failed: systemd-run: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
  if (!result.success) {
    const detail = [result.exitCode === null ? "" : `exit ${result.exitCode}`, result.stderr.toString().trim()]
      .filter(Boolean).join(": ")
    throw new Error(`failed: systemd-run${detail ? `: ${detail}` : ""}`)
  }
  process.stdout.write(`scheduled ${unit}; check journalctl --user -u ${unit} and office status\n`)
}

export async function up(m: Manifest, mode?: string) {
  if (!m.machine.managing) { return }
  await claim(m)
  if (mode !== "--activation") { providers(m, "up", mode) }
  const approvals = records(m)
  mkdirSync(base(m), { recursive: true, mode: 0o700 })
  mkdirSync(directory, { recursive: true })
  for (const [id, desired] of Object.entries(m.services)) {
    if (mode === "--activation" && process.env.OFFICE_UPDATE_TRANSACTION === "1") { continue }
    const old = approvals[id]
    if (mode === "--activation" && (!old || desired.afterUpgrade !== "restart" || old.unit === desired.unit)) { continue }
    const before = inspect(m, id, old)
    const active = before.ActiveState === "active"
    if (mode === "--activation" && !active) { continue }
    const replace = !old || (mode && old.unit !== desired.unit)
    const unit = name(m, id)
    if (active && replace) { protectCaller(Number(before.MainPID), unit, before.InvocationID) }
    const target: Approval = replace ? { unit: desired.unit, server: id === "opencode" ? m.opencode : undefined } : old
    if (target.server && (!active || old?.server?.url !== target.server.url)) {
      await takeover(target.server)
    }
    if (replace) {
      await retain(...nixOptions(), "--realise", target.unit, "--add-root", root(m, target.unit))
      write(join(directory, unit), readFileSync(target.unit, "utf8"))
      if (old) { target.retained = [...(old.retained ?? []), old.unit] }
      approvals[id] = target
      save(m, approvals)
      ctl("daemon-reload")
      inspect(m, id, target)
      ctl("enable", unit)
    }
    if (!active || replace) { ctl(active ? "restart" : "start", unit) }
    target.verified = await verify(m, id, target, active && replace ? before.InvocationID : undefined)
    const retained = target.retained ?? []
    delete target.retained
    save(m, approvals)
    releaseRoots(m, approvals, retained)
    process.stdout.write(`${unit}: ${target.unit === desired.unit ? "verified" : "held; run office up --upgrade"}\n`)
  }
  if (timers(m).length && (mode !== "--activation" || existsSync(marker(m)))) {
    ctl("daemon-reload")
    write(marker(m), JSON.stringify(timers(m)))
    ctl("start", ...timers(m))
    checkTimers(m)
  }
}

function checkTimers(m: Manifest) {
  for (const [id, program] of Object.entries(m.jobPrograms)) {
    const timer = `office-${m.name}-job-${id}.timer`
    for (const unit of [timer, timer.replace(/\.timer$/, ".service")]) {
      const state = show(unit)
      if (state.LoadState !== "loaded" || state.NeedDaemonReload !== "no" || state.DropInPaths ||
          realpathSync(state.FragmentPath) !== realpathSync(join(directory, unit)) ||
          (unit === timer && state.ActiveState !== "active")) {
        throw new Error(`${unit}: missing, stale or inactive`)
      }
      const lines = readFileSync(state.FragmentPath, "utf8").split("\n")
      const current = unit === timer
        ? lines.includes("Persistent=true") && lines.includes(`OnCalendar=${m.jobs[id].schedule}`)
        : id === "office-update"
        ? lines.includes("ExecStart=%h/.local/share/office/update-job") &&
          realpathSync(join(homedir(), ".local/share/office/update-job")) === m.updateLauncher
        : lines.some(line => line.startsWith("ExecStart=") && line.endsWith(`/libexec/office-run-job ${id} --timer ${program}`))
      if (!current) { throw new Error(`${unit}: schedule or launch command differs from the activated job`) }
    }
  }
}

export function liveUnits(m: Manifest) {
  const live: Record<string, { state: string; pid: number; invocation: string } | { unavailable: string }> = {}
  for (const [id, approved] of Object.entries(records(m))) {
    try {
      const state = inspect(m, id, approved)
      live[id] = { state: state.ActiveState, pid: Number(state.MainPID), invocation: state.InvocationID }
    } catch (error) {
      live[id] = { unavailable: String(error) }
    }
  }
  return live
}

export async function check(m: Manifest) {
  providers(m, "check")
  const approvals = records(m)
  for (const id of Object.keys(m.services)) {
    if (!approvals[id] && !(id === "opencode" && m.opencode)) {
      throw new Error(`${id}: not approved; run office up`)
    }
  }
  for (const [id, approved] of Object.entries(approvals)) {
    if (approved.unit !== m.services[id]?.unit) { throw new Error(`${id}: pending upgrade`) }
    await verify(m, id, approved)
  }
  if (timers(m).length && !existsSync(marker(m))) { throw new Error("jobs not started; run office up") }
  checkTimers(m)
}

type Withdrawal = Pick<Manifest, "stateDir" | "name" | "services" | "lifecycle" | "opencode"> & { jobPrograms: Record<string, string> }

export function guardProjectConfig(m: Manifest, next: Withdrawal, approved = records(m).opencode) {
  if (!approved?.server || !next.opencode || !!approved.server.configSource === !!next.opencode.configSource) { return }
  const desired = next.services.opencode
  if (desired?.afterUpgrade === "restart" && desired.unit !== approved.unit &&
      inspect(m, "opencode", approved).ActiveState === "active") { return }
  throw new Error("opencode: changing projectConfig requires a restart; run office down before switching, then office up")
}

export function withdrawal(input: unknown): input is Withdrawal {
  return object(input) && typeof input.stateDir === "string" && typeof input.name === "string" &&
    object(input.services) && object(input.lifecycle) && object(input.jobPrograms)
}

export async function down(m: Manifest, next?: Withdrawal) {
  const approvals = records(m)
  const same = next?.stateDir === m.stateDir && next.name === m.name
  if (next && !existsSync(m.machine.claim)) { return }
  if (!Object.keys(approvals).length && !Object.keys(m.lifecycle).length && !existsSync(marker(m))) { return }
  await claim(m)
  if (same && process.env.OFFICE_UPDATE_ROLLBACK !== "1") { guardProjectConfig(m, next, approvals.opencode) }
  const failures: Array<string> = []
  if (existsSync(marker(m))) {
    const previous: unknown = JSON.parse(readFileSync(marker(m), "utf8"))
    if (!Array.isArray(previous) || !previous.every((t: unknown): t is string =>
      typeof t === "string" && timers(m).includes(t))) { throw new Error("invalid timer receipt") }
    const keep = same ? timers(next) : []
    for (const timer of previous) {
      const id = timer.slice(`office-${m.name}-job-`.length, -".timer".length)
      if (keep.includes(timer) && m.jobPrograms[id] === next?.jobPrograms[id]) { continue }
      // A firing between linkGeneration and daemon-reload would run a stale program.
      try {
        ctl("stop", timer)
        if (!keep.includes(timer)) { ctl("stop", timer.replace(/\.timer$/, ".service")) }
      }
      catch (error) { failures.push(String(error)) }
    }
    if (!failures.length) {
      if (keep.length) { write(marker(m), JSON.stringify(keep)) }
      else { rmSync(marker(m)) }
    }
  }
  for (const [id, approved] of Object.entries(approvals)) {
    if (same && Object.hasOwn(next.services, id)) { continue }
    try {
      const unit = name(m, id)
      const state = inspect(m, id, approved)
      protectCaller(Number(state.MainPID), unit, state.InvocationID)
      ctl("disable", "--now", unit)
      rmSync(join(directory, unit))
      ctl("daemon-reload")
      delete approvals[id]
      save(m, approvals)
      releaseRoots(m, approvals, [approved.unit, ...(approved.retained ?? [])])
    } catch (error) { failures.push(String(error)) }
  }
  if (failures.length) { throw new Error(failures.join("; ")) }
  providers(m, next ? "withdraw" : "down", undefined, same ? next.lifecycle : undefined)
}

export function guardServiceChanges(m: Manifest, next: Manifest,
  snapshot: Awaited<ReturnType<typeof snapshotServices>>) {
  for (const [id, old] of Object.entries(snapshot.approvals)) {
    const desired = next.services[id]
    if (!desired || (snapshot.active[id] && desired.afterUpgrade === "restart" && old.unit !== desired.unit)) {
      const state = inspect(m, id, old)
      protectCaller(Number(state.MainPID), name(m, id), state.InvocationID)
    }
  }
}

export async function snapshotServices(m: Manifest, backup: string, options: Array<string>) {
  if (m.machine.managing) { await claim(m) }
  const approvals = records(m)
  const active: Record<string, string> = {}
  for (const [id, approval] of Object.entries(approvals)) {
    const state = inspect(m, id, approval)
    if (state.ActiveState === "active") { active[id] = (await verify(m, id, approval)).invocation }
    else if (state.ActiveState !== "inactive") { throw new Error(`unstable service: ${id}`) }
    for (const path of [approval.unit, ...(approval.retained ?? [])]) {
      await retain(...options, "--realise", path, "--add-root", join(backup, basename(path)))
    }
  }
  return { approvals, active, scheduled: existsSync(marker(m)) }
}

export async function reconcileServices(m: Manifest, snapshot: Awaited<ReturnType<typeof snapshotServices>>,
  rollback: boolean, options: Array<string>) {
  if (m.machine.managing) { await claim(m) }
  const approvals = records(m)
  const pending: Array<string> = []
  for (const [id, old] of Object.entries(snapshot.approvals)) {
    const desired = m.services[id]
    const current = approvals[id]
    if (!desired || !current) { throw new Error(`${id}: service ownership changed`) }
    const unit = name(m, id)
    const state = inspect(m, id, current)
    const active = state.ActiveState === "active"
    const expected = snapshot.active[id]
    const replace = !rollback && expected && desired.afterUpgrade === "restart"
    const target: Approval = replace ? { unit: desired.unit, server: id === "opencode" ? m.opencode : undefined } : { ...old }
    const changed = current.unit !== target.unit
    if (!rollback && (current.unit !== old.unit || !!expected !== active)) { throw new Error(`${id}: service changed during update`) }
    if (changed || active !== !!expected) { protectCaller(Number(state.MainPID), unit, state.InvocationID) }
    if (changed) {
      for (const path of [target.unit, ...(target.retained ?? [])]) {
        await retain(...options, "--realise", path, "--add-root", root(m, path))
      }
      delete target.verified
      approvals[id] = target
      write(join(directory, unit), readFileSync(target.unit, "utf8"))
      save(m, approvals)
      ctl("daemon-reload")
      inspect(m, id, target)
    }
    if (expected) {
      if (changed || !active) { ctl("restart", unit) }
      target.verified = await verify(m, id, target, changed ? state.InvocationID : undefined)
    } else if (active) { ctl("stop", unit) }
    approvals[id] = target
    save(m, approvals)
    releaseRoots(m, approvals, [current.unit, ...(current.retained ?? [])])
    if (target.unit !== desired.unit) { pending.push(id) }
  }
  if (snapshot.scheduled) { checkTimers(m) }
  return pending
}
