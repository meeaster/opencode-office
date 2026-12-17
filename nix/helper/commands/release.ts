import { unlink } from "node:fs/promises"
import type { Manifest } from "../runtime.ts"
import { materialize } from "./secrets.ts"
import { claim, down } from "../lifecycle.ts"

export default async function (manifest: Manifest, args: Array<string>) {
  if (args.length) { throw new Error("usage: office release") }
  await claim(manifest)
  await down(manifest)
  await materialize(manifest, true)
  await unlink(manifest.machine.claim)
}
