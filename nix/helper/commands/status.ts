import { existsSync } from "node:fs"
import { readFileSync } from "node:fs"
import type { Manifest } from "../runtime.ts"
import { observe } from "../runtime.ts"
import { liveUnits, providers, records } from "../lifecycle.ts"

export default async function (manifest: Manifest) {
  const { name, services, opencode } = manifest
  const approved = records(manifest)
  const state = manifest.stateDir + "/updates/"
  const last: unknown = existsSync(state + "last.json") ? JSON.parse(readFileSync(state + "last.json", "utf8")) : null
  const server = approved.opencode?.server ?? opencode
  const running = server
    ? await observe(server).catch((error: unknown) => ({ unavailable: String(error) }))
    : null
  process.stdout.write(JSON.stringify({
    name,
    updates: { last, recoveryRequired: existsSync(state + "transaction.json"),
      pending: Object.keys(approved).filter(id => approved[id].unit !== services[id]?.unit) },
    desired: { services: Object.keys(services), units: services, version: opencode?.version, configDir: opencode?.configDir },
    units: liveUnits(manifest),
    providers: providers(manifest, "status"),
    approved: Object.keys(approved).length ? approved : null,
    running,
  }) + "\n")
}
