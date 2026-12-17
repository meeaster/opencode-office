import type { Manifest } from "../runtime.ts"
import { ready } from "../runtime.ts"

export default async function (manifest: Manifest, args: Array<string>) {
  if (!manifest.opencode) { throw new Error("no OpenCode server configured") }
  const seconds = args.length === 0 ? manifest.opencode.readinessTimeout ?? 30 : Number(args[1])
  if (args.length && (args.length !== 2 || args[0] !== "--timeout" || !Number.isSafeInteger(seconds) || seconds < 0)) {
    throw new Error("usage: office ready [--timeout SECONDS]")
  }
  process.stdout.write(JSON.stringify(await ready(manifest.opencode, seconds)) + "\n")
}
