import type { Manifest } from "../runtime.ts"
import { up } from "../lifecycle.ts"

export default async function (manifest: Manifest, args: Array<string>) {
  if (args.length && (args.length !== 1 || !["--upgrade", "--activation"].includes(args[0]))) {
    throw new Error("usage: office up [--upgrade]")
  }
  await up(manifest, args[0])
}
