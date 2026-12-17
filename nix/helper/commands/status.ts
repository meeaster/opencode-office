import type { Manifest } from "../runtime.ts"
import { observe } from "../runtime.ts"
import { liveUnits } from "../lifecycle.ts"

export default async function (manifest: Manifest) {
  const { name, stateDir, services, opencode } = manifest
  const approved = Bun.file(`${stateDir}/approved/receipt.json`)
  const receipt: unknown = await approved.exists() ? await approved.json() : null
  const running = opencode
    ? await observe(opencode).catch((error: unknown) => ({ unavailable: String(error) }))
    : null
  process.stdout.write(JSON.stringify({
    name,
    desired: { services: Object.keys(services), units: services, version: opencode?.version, configDir: opencode?.configDir },
    units: receipt ? liveUnits(manifest) : {},
    approved: receipt,
    running,
  }) + "\n")
}
