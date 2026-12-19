import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { destination, managed, stat, syncTree } from "./sync-tree.ts"

export function syncPlugins(owner: string, source: string | null, plugins: string, apply: boolean) {
  const ids = source ? readdirSync(source) : []
  const directory = source ?? ""
  const owned = new Set(stat(plugins) ? readdirSync(plugins).filter(id =>
    id.startsWith("office-") && managed(join(plugins, id), owner)) : [])
  for (const id of ids) {
    const spec = Bun.TOML.parse(readFileSync(join(directory, id, "plugin.toml"), "utf8"))
    if (!/^office-[a-z0-9][a-z0-9_-]*$/i.test(id) || !("id" in spec) || spec.id !== id) {
      throw new Error(`Expected desktop plugin ID ${id}`)
    }
    const dest = join(plugins, id)
    if (!owned.delete(id) && stat(dest)) { throw new Error(`Refusing to replace unmanaged desktop plugin: ${dest}`) }
  }
  const states = ids.map(id => syncTree(owner, join(directory, id), join(plugins, id), apply))
  for (const id of owned) { states.push(syncTree(owner, null, join(plugins, id), apply)) }
  return states.includes("drift") ? "drift" : states.includes("missing") ? "missing" : "current"
}

if (import.meta.main) {
  const [owner, source, root] = Bun.argv.slice(2)
  syncPlugins(owner, source, destination(root, "rune-opencode.stable/plugins"), true)
}
