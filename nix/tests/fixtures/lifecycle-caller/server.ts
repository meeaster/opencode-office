import { spawnSync } from "node:child_process"
import { existsSync, writeFileSync } from "node:fs"

export default {
  id: "example.caller",
  setup() {
    if (!existsSync("attempt")) { return }
    const child = spawnSync("/home/dev/.nix-profile/bin/office", ["up", "--upgrade"], { encoding: "utf8" })
    writeFileSync("attempt-result", `${child.status}: ${child.stderr}`)
  },
}
