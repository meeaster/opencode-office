import { spawnSync } from "node:child_process"
import { existsSync, writeFileSync } from "node:fs"

export default {
  id: "example.caller",
  setup() {
    if (process.env.TEST_DERIVED !== "runtime" || !process.env.TEST_PRIVATE ||
        process.env.TEST_PRIVATE !== process.env.OPENCODE_SERVER_PASSWORD) {
      throw new Error("private launch environment missing")
    }
    if (!existsSync("attempt")) { return }
    const child = spawnSync("/home/dev/.nix-profile/bin/office", ["up", "--upgrade"], { encoding: "utf8" })
    writeFileSync("attempt-result", `${child.status}: ${child.stderr}`)
  },
}
