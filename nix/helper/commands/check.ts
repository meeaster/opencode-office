import { check, records } from "../lifecycle.ts"
import type { Manifest } from "../runtime.ts"
import { ready, secret } from "../runtime.ts"

export default async function (manifest: Manifest) {
  for (const path of Object.values(manifest.secrets)) { await secret(path) }
  for (const [name, program] of Object.entries(manifest.checks)) {
    const child = Bun.spawn([program], { stdout: "inherit", stderr: "inherit" })
    if (await child.exited !== 0) { throw new Error(`check failed: ${name}`) }
    process.stdout.write(`ok: ${name}\n`)
  }
  await check(manifest)
  if (manifest.opencode && !records(manifest).opencode) { await ready(manifest.opencode) }
  process.stdout.write(`ok: ${manifest.name}\n`)
}
