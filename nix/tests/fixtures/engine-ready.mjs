import { sleep, spawnSync } from "bun"
import executor from "../../modules/executor/compose.ts"

// Under software emulation, require the image's own HEALTHCHECK to pass
// before the regular Office hook probes the published loopback endpoint.
export default async function ready(phase, context) {
  if (phase === "after") {
    const start = Date.now()
    const id = spawnSync(["docker", "ps", "-q", "--filter", "label=com.docker.compose.service=executor"]).stdout.toString().trim()
    if (!/^[a-f0-9]{12}$/.test(id)) { throw Error("Expected one running Executor") }
    while (true) {
      const result = spawnSync(["docker", "inspect", id,
        "--format", "{{.State.Health.Status}}"], { stdin: "ignore", stdout: "pipe", stderr: "ignore" })
      const state = result.stdout.toString().trim()
      if (!result.success || !["starting", "healthy"].includes(state) || Date.now() - start > 240_000) {
        throw Error("Executor image HEALTHCHECK not ready in the TCG guest")
      }
      if (state === "healthy") { break }
      await sleep(3000)
    }
    process.stdout.write("Docker HEALTHCHECK passed after " + (Date.now() - start) + " ms\n")
  }
  return executor(phase, context)
}
