import { existsSync, readFileSync } from "node:fs"
import { summary } from "../ui.ts"
import { observe } from "../runtime.ts"
import { liveUnits, providers, readinessServer, records } from "../lifecycle.ts"

import { join } from "node:path"
import { object, parse } from "../admission-json.ts"
import type { Pins } from "../update-tools.ts"
import { readPins } from "../update-tools.ts"
import type { Office } from "../update-discovery.ts"

function tools(m: Office, last: ReturnType<typeof parse> | null) {
  const outcomes = object(last?.outcomes ?? {})
  const latest = object(last?.latestEligible ?? {})
  const deferred: Array<unknown> = Array.isArray(last?.deferred) ? last.deferred : []
  let pins: Pins | undefined
  let problem: string | undefined
  if (m.update?.directory && Object.values(m.tools).some(tool => tool.source === "upstream")) {
    try { pins = readPins(join(m.update.directory, "tools.lock.json")) }
    catch { problem = "cannot read tools.lock.json; check the configured directory and lock" }
  }
  return Object.fromEntries(Object.entries(m.tools).map(([id, tool]) => {
    const { source, version: selected, hold, recipe } = tool
    const held = hold ?? null
    if (source !== "upstream") {
      return [id, { source, selected, held, reason: held ? `held at ${held}` :
        source === "nixpkgs" ? "locked nixpkgs input" : "managed by the configured package" }]
    }
    const outcome = outcomes["pin " + id]
    const reasons = [
      problem,
      pins && (!recipe || pins[recipe]?.version !== selected) ? "working lock differs from active profile; review before updating" : null,
      held ? `held at ${held}` : null,
      outcome,
      ...deferred.filter(row => typeof row === "string" && row.startsWith(`${recipe} `)),
      last?.reason,
    ].filter(Boolean)
    const reason = [...new Set(reasons)].join("; ") || "run office update --check for release metadata"
    return [id, { source, selected, held, latestEligible: held ? undefined : latest[id], reason }]
  }))
}

export default async function (manifest: Office) {
  const { name, services, opencode } = manifest
  const approved = records(manifest)
  const state = manifest.stateDir + "/updates/"
  const last = existsSync(state + "last.json") ? parse(readFileSync(state + "last.json", "utf8")) : null
  const server = approved.opencode ? readinessServer(manifest, "opencode", approved.opencode) ?? opencode : opencode
  const running = server
    ? await observe(server).catch((error: unknown) => ({ unavailable: String(error) }))
    : null
  summary(`${name} · ${Object.keys(approved).length}/${Object.keys(services).length} services approved · ${Object.keys(manifest.tools).length} tools`)
  process.stdout.write(JSON.stringify({
    name, tools: tools(manifest, last),
    updates: { last, recoveryRequired: existsSync(state + "transaction.json"),
      pending: Object.keys(approved).filter(id => approved[id].unit !== services[id]?.unit) },
    desired: { services: Object.keys(services), units: services, version: opencode?.version, configDir: opencode?.configDir },
    units: liveUnits(manifest),
    providers: providers(manifest, "status"),
    approved: Object.keys(approved).length ? approved : null,
    running,
  }) + "\n")
}
