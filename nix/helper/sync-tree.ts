import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

export const stat = (file: string) => lstatSync(file, { throwIfNoEntry: false })

export function destination(root: string, relative: string) {
  let path = root
  for (const part of relative.split("/")) {
    if (!part || part === "." || part === "..") { throw new Error(`Invalid target: ${relative}`) }
    path = join(path, part)
    if (stat(path)?.isSymbolicLink()) { throw new Error(`Refusing to replace unmanaged link: ${path}`) }
  }
  return path
}

export function managed(dir: string, owner: string) {
  if (!stat(dir)?.isDirectory()) { return false }
  const marker = join(dir, ".office-owner")
  return stat(marker)?.isFile() && readFileSync(marker, "utf8") === owner
}

// Copy store contents into writable folders. Never follow a link on either side.
function tree(source: string, target: string, copy: boolean, top = true): boolean {
  const entries = readdirSync(source, { withFileTypes: true })
  if (!copy && readdirSync(target).length !== entries.length + Number(top)) { return false }
  for (const entry of entries) {
    const from = join(source, entry.name)
    const to = join(target, entry.name)
    if (entry.name.toLowerCase() === ".office-owner") { throw new Error(`Reserved marker: ${from}`) }
    if (entry.isDirectory()) {
      if (copy) { mkdirSync(to) }
      if (!stat(to)?.isDirectory() || !tree(from, to, copy, false)) { return false }
    } else if (entry.isFile()) {
      if (copy) { writeFileSync(to, readFileSync(from), { flag: "wx" }) }
      else if (!stat(to)?.isFile() || !readFileSync(from).equals(readFileSync(to))) { return false }
    } else { throw new Error(`Expected ordinary files: ${from}`) }
  }
  return true
}

export function syncTree(owner: string, source: string | null, dest: string, apply: boolean) {
  const exists = !!stat(dest)
  if (exists && !managed(dest, owner)) { throw new Error(`Refusing to replace unmanaged directory: ${dest}`) }
  if (!source) {
    if (exists && apply) { rmSync(dest, { recursive: true }) }
    return exists && !apply ? "drift" : "current"
  }
  if (!stat(source)?.isDirectory()) { throw new Error(`Expected a directory: ${source}`) }
  if (exists && tree(source, dest, false)) { return "current" }
  if (!apply) { return exists ? "drift" : "missing" }
  mkdirSync(dirname(dest), { recursive: true })
  const stage = mkdtempSync(join(dirname(dest), ".office-"))
  const old = join(stage, "old")
  const next = join(stage, "next")
  try {
    mkdirSync(next)
    tree(source, next, true)
    writeFileSync(join(next, ".office-owner"), owner, { flag: "wx" })
    if (exists) { renameSync(dest, old) }
    try { renameSync(next, dest) }
    catch (error) {
      if (exists) { renameSync(old, dest) }
      throw error
    }
    if (exists) { rmSync(old, { recursive: true }) }
  } finally {
    if (!stat(old)) { rmSync(stage, { recursive: true, force: true }) }
  }
  return "current"
}
