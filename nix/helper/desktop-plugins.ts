import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export interface DesktopPlugins {
  source: string
  dataHome: string
  windowsAppData: string | null
}

function roaming(ps: (script: string) => string) {
  if (!existsSync("/mnt/c/Windows/System32")) { return }
  try {
    const encoded = ps("[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($env:APPDATA))")
    const path = Buffer.from(encoded, "base64").toString().replaceAll("\\", "/")
    const drive = /^([a-z]):(\/.+)$/i.exec(path)
    if (drive) { return `/mnt/${drive[1].toLowerCase()}${drive[2]}` }
  } catch {
    // WSL interop can be unavailable during unattended activation.
  }
  process.stderr.write("Skipping Windows desktop plugins: set office.opencode.windowsAppData to the mounted Roaming path\n")
}

// Store directories are read-only. Create writable directories for later replacement.
function copyPlugin(source: string, target: string) {
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, entry.name)
    const to = join(target, entry.name)
    if (entry.isDirectory()) {
      mkdirSync(to)
      copyPlugin(from, to)
    } else if (entry.isFile()) {
      writeFileSync(to, readFileSync(from))
    } else {
      throw new Error(`Expected ordinary desktop plugin files: ${from}`)
    }
  }
}

function managed(dir: string, owner: string) {
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) { return false }
  const marker = join(dir, ".office-owner")
  return lstatSync(marker, { throwIfNoEntry: false })?.isFile() && readFileSync(marker, "utf8") === owner
}

export function syncPlugins(owner: string, config: DesktopPlugins, ps: (script: string) => string) {
  const { source, dataHome, windowsAppData } = config
  const ids = readdirSync(source)
  for (const id of ids) {
    const spec = Bun.TOML.parse(readFileSync(join(source, id, "plugin.toml"), "utf8"))
    if (!/^office-[a-z0-9][a-z0-9_-]*$/i.test(id) || !("id" in spec) || spec.id !== id) {
      throw new Error(`Expected desktop plugin ID ${id}`)
    }
  }
  const windows = windowsAppData ?? roaming(ps)
  const roots = [dataHome]
  if (windows && existsSync(windows)) { roots.push(windows) }
  for (const root of roots) {
    const plugins = join(root, "rune-opencode.stable", "plugins")
    if (!ids.length && !existsSync(plugins)) { continue }
    mkdirSync(plugins, { recursive: true })
    if (!lstatSync(plugins).isDirectory()) { throw new Error(`Expected a plugin directory: ${plugins}`) }
    const owned = new Set(readdirSync(plugins).filter(id => id.startsWith("office-") && managed(join(plugins, id), owner)))
    for (const id of ids) {
      const dest = join(plugins, id)
      if (!owned.has(id) && lstatSync(dest, { throwIfNoEntry: false })) {
        throw new Error(`Refusing to replace unmanaged desktop plugin: ${dest}`)
      }
    }
    for (const id of ids) {
      const dest = join(plugins, id)
      const stage = mkdtempSync(join(root, "rune-opencode.stable", ".office-"))
      try {
        copyPlugin(join(source, id), stage)
        writeFileSync(join(stage, ".office-owner"), owner)
        if (owned.delete(id)) { rmSync(dest, { recursive: true }) }
        renameSync(stage, dest)
      } finally {
        rmSync(stage, { recursive: true, force: true })
      }
    }
    for (const id of owned) { rmSync(join(plugins, id), { recursive: true }) }
  }
}
