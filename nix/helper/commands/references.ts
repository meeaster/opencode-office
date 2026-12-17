import type { Workspace } from "./workspace.ts"
import { checkouts } from "./workspace.ts"

export default async function references(m: Workspace, args: Array<string>) {
  if (args.length !== 1 || !["list", "update"].includes(args[0])) {
    throw new Error("usage: office references list | update")
  }
  if (args[0] === "update") { return checkouts(m, ["references"]) }
  for (const [name, { url, ref, owner }] of Object.entries(m.workspace?.references ?? {})) {
    const publicUrl = url?.replace(/(:\/\/)[^/]*@/, "$1").replace(/[?#].*$/, "")
    process.stdout.write(`${name}\t${publicUrl}${ref ? ` @ ${ref}` : ""}\t${owner}\n`)
  }
}
