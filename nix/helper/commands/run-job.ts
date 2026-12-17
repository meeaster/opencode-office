import { existsSync } from "node:fs"
import type { Manifest } from "../runtime.ts"
import { claim } from "../lifecycle.ts"

export default async function (m: Manifest & { jobPrograms: Record<string, string> }, args: Array<string>) {
  const [id, mode, expected] = args
  const timer = args.length === 3 && mode === "--timer"
  if (!timer && args.length !== 1) { throw new Error("usage: office run-job ID") }
  const program = Object.hasOwn(m.jobPrograms, id) && m.jobPrograms[id]
  if (!program || (timer && (expected !== program || !existsSync(`${m.stateDir}/approved/jobs`)))) {
    throw new Error(`stale or disabled job: ${id}`)
  }
  await claim(m)
  const job = Bun.spawn([program], { stdin: "inherit", stdout: "inherit", stderr: "inherit" })
  process.exitCode = await job.exited
}
