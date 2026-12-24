import { check, records } from "../lifecycle.ts"
import type { Office } from "../update-discovery.ts"
import { toolReport } from "../update-report.ts"
import { ready, secret } from "../runtime.ts"

export default async function (manifest: Office, args: Array<string>) {
  if (args[0] === "--wait") {
    if (!manifest.opencode) { throw new Error("no OpenCode server configured") }
    const seconds = args.length === 1 ? manifest.opencode.readinessTimeout ?? 30 : Number(args[2])
    if (args.length !== 1 && (args.length !== 3 || args[1] !== "--timeout" || !Number.isSafeInteger(seconds) || seconds < 0)) {
      throw new Error("usage: office check --wait [--timeout SECONDS]")
    }
    process.stdout.write(JSON.stringify(await ready(manifest.opencode, seconds)) + "\n")
    return
  }
  if (args.length) { throw new Error("usage: office check [--wait [--timeout SECONDS]]") }
  if (manifest.update?.requireToolUpdates) {
    const uncovered = Object.entries(toolReport(manifest, null).tools).filter(([, row]) => !row.configured && row.tracking === "uncovered")
    if (uncovered.length) { throw new Error("missing tool updates: " + uncovered.map(([id, row]) => id + ": " + row.reason).join("; ")) }
  }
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
