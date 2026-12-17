import { unlink } from "node:fs/promises"
import type { Manifest } from "../runtime.ts"
import { claim, down } from "../lifecycle.ts"

export default async function (manifest: Manifest, args: Array<string>) {
  if (args.length) { throw new Error("usage: office release") }
  await claim(manifest)
  await down(manifest)
  await unlink(manifest.machine.claim)
}
