import type { Manifest } from "../runtime.ts"
import { observe } from "../runtime.ts"
import { liveUnits, providers, records } from "../lifecycle.ts"

export default async function (manifest: Manifest) {
  const { name, services, opencode } = manifest
  const approved = records(manifest)
  const server = approved.opencode?.server ?? opencode
  const running = server
    ? await observe(server).catch((error: unknown) => ({ unavailable: String(error) }))
    : null
  process.stdout.write(JSON.stringify({
    name,
    desired: { services: Object.keys(services), units: services, version: opencode?.version, configDir: opencode?.configDir },
    units: liveUnits(manifest),
    providers: providers(manifest, "status"),
    approved: Object.keys(approved).length ? approved : null,
    running,
  }) + "\n")
}
