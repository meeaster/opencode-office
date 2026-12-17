import {
  lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, symlinkSync,
  unlinkSync, writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { randomUUID } from "node:crypto"

const [file, action] = process.argv.slice(2)
const { dir, stateDir, offers, wanted } = JSON.parse(readFileSync(file, "utf8"))
const stat = path => lstatSync(path, { throwIfNoEntry: false })
const receipt = join(stateDir, "skills.json")
const folder = join(dir, ".agents/skills")
const valid = id => /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id)
const applying = action === "apply"
if (!["list", "check", "apply"].includes(action)) { throw new Error("usage: office-skills list|check") }

function directory(path) {
  if (!stat(path) && applying) {
    directory(dirname(path))
    mkdirSync(path, { mode: 0o700 })
  }
  if (stat(path) && (!stat(path).isDirectory() || realpathSync(path) !== path))
    { throw new Error("Refusing redirected directory " + path) }
}
directory(stateDir)
directory(folder)
if (stat(receipt) && !stat(receipt).isFile()) { throw new Error("Invalid skills receipt") }
const previous = stat(receipt) ? JSON.parse(readFileSync(receipt, "utf8")) : {}
const changes = []
for (const id of new Set([...Object.keys(offers), ...Object.keys(wanted), ...Object.keys(previous)])) {
  if (!valid(id)) { throw new Error("Expected a skill ID") }
  const path = join(folder, id)
  const target = Object.hasOwn(wanted, id) ? wanted[id] : undefined
  const source = target ?? offers[id]?.source
  if (source && !stat(join(source, "SKILL.md"))?.isFile()) { throw new Error("Missing SKILL.md for " + id) }
  const owned = stat(path)?.isSymbolicLink() && readlinkSync(path) === previous[id]
  if (action === "list") {
    process.stdout.write([id, target ? "enabled" : "disabled", source, owned ? "linked" : stat(path) ? "owner" : "absent"].join("\t") + "\n")
    continue
  }
  if (target && stat(path) && !owned) { throw new Error("Owner skill conflicts at " + path) }
  if (owned && previous[id] === target) { continue }
  if (target || owned) { changes.push({ path, owned, target }) }
}
if (action === "check" && changes.length) { throw new Error("Skill drift at " + changes[0].path) }
if (applying) {
  for (const { path, owned, target } of changes) {
    if (owned) { unlinkSync(path) }
    if (target) { symlinkSync(target, path) }
  }
  const temp = receipt + "." + randomUUID()
  writeFileSync(temp, JSON.stringify(wanted), { flag: "wx", mode: 0o600 })
  renameSync(temp, receipt)
}
