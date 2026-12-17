import type { Manifest } from "../runtime.ts"
import { down, withdrawal } from "../lifecycle.ts"

export default async function (manifest: Manifest, args: Array<string>) {
  if (args.length && (args.length !== 2 || args[0] !== "--withdraw")) {
    throw new Error("usage: office down")
  }
  if (!args.length) { return down(manifest) }
  const next: unknown = await Bun.file(args[1]).json()
  if (!withdrawal(next)) { throw new Error("invalid withdrawal manifest") }
  await down(manifest, next)
}
