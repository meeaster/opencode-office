import { existsSync, rmSync } from "node:fs"
import { join } from "node:path"
import type { HookContext, HookPhase } from "../../helper/commands/compose.ts"

async function healthy(url: string) {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`${url}/health`, { redirect: "error", signal: AbortSignal.timeout(1000) })).ok) {
        return
      }
    } catch {
      /* the listener may not be up yet */
    }
    await Bun.sleep(500)
  }
  throw new Error("Executor health check failed")
}

export default async function (phase: HookPhase, { dir, stateDir, services, environment, atomic }: HookContext) {
  const connection = join(dir, ".office/executor/connection.json")
  if (phase === "removed") {
    rmSync(connection, { force: true })
    return
  }
  const image = services.executor?.image
  const version =
    /^ghcr\.io\/usefulsoftwareco\/executor-selfhost:(\d+\.\d+\.\d+(?:-[\w.-]+)?)@sha256:[a-f0-9]{64}$/.exec(
      image ?? "",
    )?.[1]
  const port = Number(environment.EXECUTOR_PORT)
  if (!version || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("expected pinned Executor image and port")
  }
  const url = `http://localhost:${port}`
  const highest = join(stateDir, "data/executor/highest-version")
  if (phase === "before") {
    if (existsSync(highest)) {
      const previous = (await Bun.file(highest).text()).trim()
      if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(previous) || Bun.semver.order(version, previous) < 0) {
        throw new Error(`refusing Executor downgrade from ${previous} to ${version}`)
      }
    }
    return
  }
  await healthy(url)
  if (phase === "after") {
    atomic(highest, version)
    atomic(connection, JSON.stringify({ url, envFile: join(stateDir, "data/executor/office-executor.env") }))
  }
}
