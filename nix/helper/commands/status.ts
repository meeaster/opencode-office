import { existsSync } from "node:fs"
import { json } from "../update-source.ts"
import type { Manifest } from "../runtime.ts"
import { observe } from "../runtime.ts"
import { liveUnits, providers, records } from "../lifecycle.ts"

export default async function (manifest: Manifest) {
  const { name, services, opencode } = manifest
  const approved = records(manifest)
  const state = manifest.stateDir + "/updates/"
  const read = (file: string) => existsSync(state + file) ? json(state + file) : null
  const server = approved.opencode?.server ?? opencode
  const running = server
    ? await observe(server).catch((error: unknown) => ({ unavailable: String(error) }))
    : null
  process.stdout.write(JSON.stringify({
    name,
    updates: { last: read("last.json"), recoveryRequired: existsSync(state + "transaction.json"),
      pending: Object.keys(approved).filter(id => approved[id].unit !== services[id]?.unit) },
    desired: { services: Object.keys(services), units: services, version: opencode?.version, configDir: opencode?.configDir },
    units: liveUnits(manifest),
    providers: providers(manifest, "status"),
    approved: Object.keys(approved).length ? approved : null,
    running,
  }) + "\n")
}
