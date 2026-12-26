import type { Manifest } from "../runtime.ts"
import { detachUpgrade, up } from "../lifecycle.ts"

export default async function (manifest: Manifest, args: Array<string>) {
  const upgrade = args[0] === "--upgrade"
  const activation = args[0] === "--activation"
  const detach = upgrade && args.length === 2 && args[1] === "--detach"
  if (!(args.length === 0 || (args.length === 1 && (upgrade || activation)) || detach)) {
    throw new Error("usage: office up [--upgrade [--detach]]")
  }
  if (detach) {
    await detachUpgrade(manifest)
    return
  }
  if (upgrade && process.env.OFFICE_DETACHED_UPGRADE === "1") { await Bun.sleep(2000) }
  await up(manifest, args[0])
}
