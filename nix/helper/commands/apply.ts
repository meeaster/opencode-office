import type { Office } from "../update-discovery.ts"
import { transaction, withUpdateLock } from "./update.ts"

export default async function apply(m: Office, args: Array<string>) {
  if (args.some(arg => arg !== "--check" && arg !== "--json") || new Set(args).size !== args.length) {
    throw new Error("usage: office apply [--check] [--json]")
  }
  await withUpdateLock(m, state => transaction(m, state, args.includes("--check") ? "preview" : "local"))
}
