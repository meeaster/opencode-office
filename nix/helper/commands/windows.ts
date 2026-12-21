import { existsSync } from "node:fs"
import { syncPlugins } from "../desktop-plugins.ts"
import { destination, stat, syncTree } from "../sync-tree.ts"
import { executable, host } from "../windows-host.ts"
import type { Policy } from "../windows-opencode.ts"
import { desktop } from "../windows-opencode.ts"

type Install = {
  source: string
  target: { root: "roaming" | "local"; path: string }
} & ({ kind: "sync"; adapter: "rune" | null; version: null } |
  { kind: "installer" | "executable"; version: string })

interface Office {
  name: string
  policy: Policy
  tools?: Record<string, { minAgeHours?: number | null }>
  windows?: {
    appData: string | null
    localAppData: string | null
    installs: Record<string, Install>
  }
}

interface Result { state: string; reason?: string; observed?: string | null }

async function reconcile(m: Office, item: Install, action: string, windows: typeof host): Promise<Result> {
  const local = item.target.root === "local"
  const override = local ? m.windows?.localAppData : m.windows?.appData
  const unavailable = { state: "unavailable", reason: "Windows profile or WSL interop unavailable" }
  if (!windows.available && (!override || item.kind !== "sync")) { return unavailable }
  const upgrade = action === "upgrade"
  if (item.kind === "installer") {
    const hours = m.tools?.opencode?.minAgeHours
    return desktop(m.policy, item.source, item.version, upgrade, windows.ps, undefined,
      typeof hours === "number" ? { toolHours: hours } : undefined)
  }
  let root = override
  if (!root) {
    try { root = windows.root(local) }
    catch { return unavailable }
  }
  if (!root || !stat(root)?.isDirectory()) { return unavailable }
  const dest = destination(root, item.target.path)
  if (item.kind === "executable") {
    return executable(m.name, item.source, dest, upgrade, windows.locked)
  }
  const sync = item.adapter === "rune" ? syncPlugins : syncTree
  const source = action === "withdraw" ? null : item.source
  return { state: sync(m.name, source, dest, action === "sync" || action === "withdraw") }
}

function previous(value: unknown): value is Office {
  return !!value && typeof value === "object" && "windows" in value &&
    !!value.windows && typeof value.windows === "object" && "installs" in value.windows
}

export default async function run(m: Office, [verb, arg]: Array<string>, windows = host) {
  const action = verb === "up" && arg === "--upgrade" ? "upgrade" : verb
  if (action === "down" || action === "up") { return }
  const installs = m.windows?.installs ?? {}
  if (action === "sync" && arg && existsSync(arg)) {
    const old: unknown = await Bun.file(arg).json()
    if (previous(old) && old.name === m.name && old.windows) {
      for (const item of Object.values(old.windows.installs)) {
        if (item.kind !== "sync") { continue }
        const same = Object.values(installs).some(i => i.kind === "sync" && i.target.root === item.target.root &&
          i.target.path === item.target.path && i.adapter === item.adapter &&
          (i.target.root === "local" ? old.windows?.localAppData === m.windows?.localAppData : old.windows?.appData === m.windows?.appData))
        if (!same) {
          const result = await reconcile(old, item, "withdraw", windows)
          if (result.state === "unavailable") {
            process.stderr.write(`Windows: skipped withdrawal of ${item.target.path}: ${result.reason}\n`)
          }
        }
      }
    }
  }
  const results = new Map<string, Result & { selected: string }>()
  let failed = false
  for (const [name, item] of Object.entries(installs)) {
    if ((action === "sync" || action === "withdraw") && item.kind !== "sync") { continue }
    if (action === "upgrade" && item.kind === "sync") { continue }
    let result: Result
    try { result = await reconcile(m, item, action, windows) }
    catch (error) {
      if (action !== "status" && action !== "check") { throw error }
      result = { state: "drift", reason: error instanceof Error ? error.message : String(error) }
    }
    results.set(name, { selected: item.version ?? item.source, ...result })
    if (action !== "status" && result.state !== "current") {
      process.stderr.write(`Windows ${name}: ${result.state}: ${result.reason ?? (item.kind === "sync" ? "reactivate the profile" : "run office up --upgrade")}\n`)
      if (action === "check" && result.state !== "unavailable") { failed = true }
    }
  }
  if (action === "status") { process.stdout.write(JSON.stringify(Object.fromEntries(results)) + "\n") }
  if (failed) { throw new Error("Windows installations need attention") }
}
