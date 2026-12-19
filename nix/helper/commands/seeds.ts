import { createHash, randomUUID } from "node:crypto"
import {
  chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import type { Manifest } from "../runtime.ts"

function say(message: string) { process.stdout.write(`${message}\n`) }

type Seeds = Manifest & {
  seeds: Record<string, string>
  seedOwners: Record<string, string>
  seedDiff: string
}
type Receipt = { package: string } & ({ sha256: string } | { existing: true })
type Seed = { source: string; owner: string; bytes: Buffer; mode: number }

const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex")
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })

function regular(path: string) {
  const entry = stat(path)
  if (entry && !entry.isFile()) { throw new Error(`expected a regular file, not a link or directory: ${path}`) }
  return !!entry
}

function directory(path: string) {
  const entry = stat(path)
  if (entry && !entry.isDirectory()) { throw new Error(`expected a directory, not a link or file: ${path}`) }
}

function validate(path: string) {
  const parts = path.split("/")
  if (/[\\\r\n\0]/.test(path) || parts.some(p => !p || p === "." || p === ".." || p.toLowerCase() === ".git") ||
      parts[0].toLowerCase() === ".office") {
    throw new Error(`unsafe seed destination: ${path}`)
  }
  return parts
}

function declarations(m: Seeds) {
  const files = new Map<string, Seed>()
  const folders = new Set<string>()
  function add(path: string, source: string, owner: string) {
    const parts = validate(path)
    const info = lstatSync(source)
    for (let i = 1; i < parts.length; i++) { folders.add(parts.slice(0, i).join("/")) }
    if (info.isDirectory()) {
      folders.add(path)
      for (const child of readdirSync(source)) { add(`${path}/${child}`, join(source, child), owner) }
      return
    }
    if (!info.isFile()) { throw new Error(`unsafe seed source for ${path}`) }
    if (files.has(path)) { throw new Error(`duplicate seed destination: ${path}`) }
    files.set(path, { source, owner, bytes: readFileSync(source), mode: info.mode & 0o111 ? 0o755 : 0o644 })
  }
  for (const [path, source] of Object.entries(m.seeds)) {
    if (realpathSync(source) !== source) { throw new Error(`unsafe seed source for ${path}`) }
    add(path, source, m.seedOwners[path])
  }
  for (const folder of folders) {
    if (files.has(folder)) { throw new Error(`seed file and directory clash: ${folder}`) }
    directory(join(m.dir, folder))
  }
  for (const path of files.keys()) { regular(join(m.dir, path)) }
  return files
}

function isRecord(value: unknown): value is object {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function readReceipts(file: string, office: string) {
  const receipts = new Map<string, Receipt>()
  if (!regular(file)) { return receipts }
  const data: unknown = JSON.parse(readFileSync(file, "utf8"))
  if (!isRecord(data) || !("receipts" in data) || !isRecord(data.receipts)) { throw new Error(`invalid receipts: ${file}`) }
  if (!("office" in data) || data.office !== office) {
    throw new Error(`another office owns ${file}; use a separate workspace`)
  }
  for (const [path, value] of Object.entries(data.receipts)) {
    const r: unknown = value
    validate(path)
    if (isRecord(r) && "package" in r && typeof r.package === "string" && Object.keys(r).length === 2) {
      if ("existing" in r && r.existing === true) { receipts.set(path, { package: r.package, existing: true }); continue }
      if ("sha256" in r && typeof r.sha256 === "string" && /^[a-f0-9]{64}$/.test(r.sha256)) {
        receipts.set(path, { package: r.package, sha256: r.sha256 })
        continue
      }
    }
    throw new Error(`invalid receipt for ${path}; restore ${file}`)
  }
  return receipts
}

function write(file: string, bytes: Buffer | string, mode = 0o644) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${randomUUID()}`
  try {
    writeFileSync(tmp, bytes, { mode, flag: "wx" })
    chmodSync(tmp, mode)
    renameSync(tmp, file)
  } finally { rmSync(tmp, { force: true }) }
}

function compare(diff: string, before: string, after: string) {
  const result = Bun.spawnSync([diff, "-u", "--", before, after], { stderr: "ignore", stdout: "inherit" })
  if (!result.exitCode) { say("(no differences)") }
  else if (result.exitCode !== 1) { throw new Error("seed diff failed") }
}

export default function seeds(m: Seeds, args: Array<string>) {
  const [verb, ...rest] = args
  if (rest[0] === "--") { rest.shift() }
  const [selected] = rest
  if (rest.length > 1 || !(verb === "diff" || (verb === "apply" && !rest.length) || (verb === "settle" && selected))) {
    throw new Error("usage: ~/.nix-profile/libexec/office-seeds diff [path] | settle <path>")
  }

  const store = join(m.dir, ".office/seeds")
  const file = join(store, "receipts.json")
  const attributes = join(store, ".gitattributes")
  for (const dir of [m.dir, dirname(store), store]) { directory(dir) }
  regular(attributes)
  const receipts = readReceipts(file, m.name)
  const desired = declarations(m)
  const next = new Map<string, Receipt>()
  const actions: Array<() => void> = []
  let pending = 0

  function stored(id: string) {
    const path = join(store, id)
    if (!regular(path)) { return false }
    if (hash(readFileSync(path)) !== id) { throw new Error(`corrupt stored seed; restore ${path}`) }
    return true
  }

  if (selected !== undefined && (!desired.has(selected) || !receipts.has(selected))) {
    throw new Error(`no active seed receipt for ${selected}`)
  }
  for (const [path, seed] of desired) {
    if (selected !== undefined && path !== selected) { continue }
    const previous = receipts.get(path)
    const receipt = previous?.package === seed.owner ? previous : undefined
    const target = join(m.dir, path)
    const present = regular(target)
    const wanted = hash(seed.bytes)
    const base = receipt && "sha256" in receipt ? receipt.sha256 : undefined
    if (base && !stored(base)) { throw new Error(`missing stored seed for ${path}; restore ${join(store, base)}`) }
    const actual = present && base ? hash(readFileSync(target)) : undefined
    const conflict = base && base !== wanted && present && actual !== wanted && actual !== base
    if (conflict) {
      pending++
      say(`pending ${path} (${seed.owner})`)
    }
    if (verb === "diff") {
      if (selected === undefined) { continue }
      if (!base) {
        say("Pre-existing file; manual review: your file → package")
        compare(m.seedDiff, present ? target : "/dev/null", seed.source)
      } else if (conflict) {
        say("What the package changed:")
        compare(m.seedDiff, join(store, base), seed.source)
        say("What you changed:")
        compare(m.seedDiff, join(store, base), target)
        say(`Keep owner deletions. After review use ~/.nix-profile/libexec/office-seeds settle ${path}`)
      } else { say(`${path} is current`) }
      continue
    }
    if (verb === "apply") {
      if (!receipt && present) { next.set(path, { package: seed.owner, existing: true }); continue }
      if (receipt && (!base || base === wanted || conflict)) { next.set(path, receipt); continue }
    }
    if (!stored(wanted)) { actions.push(() => write(join(store, wanted), seed.bytes)) }
    if (verb === "apply" && (!receipt || (base && actual === base))) {
      actions.push(() => write(target, seed.bytes, seed.mode))
    }
    next.set(path, { package: seed.owner, sha256: wanted })
  }
  if (verb === "diff") {
    if (selected === undefined && !pending) { say("No seeds are pending.") }
    return
  }
  if (!next.size && !receipts.size) { return }
  // No writes until every destination and stored base has passed validation.
  for (const action of actions) { action() }
  if (selected !== undefined) {
    for (const [path, receipt] of receipts) {
      if (path !== selected) { next.set(path, receipt) }
    }
  }
  const save = (path: string, value: string) => {
    if (!regular(path) || readFileSync(path, "utf8") !== value) { write(path, value) }
  }
  save(attributes, "* -text -filter -ident -working-tree-encoding\n")
  save(file, JSON.stringify({ office: m.name, receipts: Object.fromEntries([...next].sort(([a], [b]) => a.localeCompare(b))) }, null, 2) + "\n")
  if (selected !== undefined) { say(`settled ${selected}; file unchanged`) }
}
