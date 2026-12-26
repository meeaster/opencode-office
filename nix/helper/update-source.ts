import type { Lock, Office } from "./update-discovery.ts"
import { createHash } from "node:crypto"
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"

export class Blocked extends Error {
  static is(error: unknown): error is Blocked {
    return error instanceof Error && error.constructor === Blocked
  }

  constructor(detail: string, options?: ErrorOptions) {
    super("blocked: " + detail, options)
  }
}

export function run(cmd: Array<string>, cwd?: string) {
  const result = Bun.spawnSync(cmd, { cwd, env: process.env, stderr: "inherit" })
  if (!result.success) { throw new Error(`failed: ${basename(cmd[0])}`) }
  return result.stdout.toString().trimEnd()
}
export function json<T>(path: string, valid: (value: unknown) => value is T): T {
  const value: unknown = JSON.parse(readFileSync(path, "utf8"))
  if (!valid(value)) { throw new Error("invalid update record: " + basename(path)) }
  return value
}
export function write(path: string, value: unknown) {
  const temp = `${path}.${process.pid}`
  writeFileSync(temp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" })
  renameSync(temp, path)
}

export function checkout(directory: string, state: string) {
  const dir = realpathSync(directory)
  const git = (...args: Array<string>) => run(["git", "--no-optional-locks", ...args], dir)
  const owned = ["flake.lock", "tools.lock.json"]
  if (git("rev-parse", "--show-toplevel") !== dir || realpathSync(state).startsWith(dir + "/")) {
    throw new Error("use a Git configuration root separate from update state")
  }
  function committed(file: string, contents: Buffer) {
    const oid = git("rev-parse", `HEAD:${file}`)
    const algorithm = oid.length === 64 ? "sha256" : "sha1"
    const blob = createHash(algorithm).update(`blob ${contents.length}\0`).update(contents).digest("hex")
    if (oid !== blob) { throw new Error("conflict: edited update file") }
  }
  function baseline(stage?: string) {
    const head = git("rev-parse", "HEAD")
    const index = git("ls-files", "-s", "-z")
    const paths = git("ls-files", "-z").split("\0").filter(Boolean)
    if (!paths.includes("flake.lock") || (existsSync(join(dir, "tools.lock.json")) && !paths.includes("tools.lock.json")) ||
        git("status", "--porcelain", "--", ...owned)) { throw new Error("conflict: dirty or untracked update files") }
    const hash = createHash("sha256")
    for (const file of paths) {
      const path = join(dir, file)
      const stat = lstatSync(path, { throwIfNoEntry: false })
      if (!stat) { continue }
      if (!stat.isFile() || realpathSync(path) !== path || /^(office\.local\.json|\.env.*|.*\.(pem|key))$/.test(basename(file))) {
        throw new Error("refusing private, linked or non-regular source")
      }
      const contents = readFileSync(path)
      if (owned.includes(file)) { committed(file, contents) }
      hash.update(JSON.stringify([file, stat.mode & 0o111, contents.length])).update(contents)
      if (stage) {
        mkdirSync(dirname(join(stage, file)), { recursive: true })
        writeFileSync(join(stage, file), contents, { mode: stat.mode & 0o777, flag: "wx" })
      }
    }
    return { head, index, digest: hash.digest("hex") }
  }
  const initial = baseline()
  function unchanged(stage?: string) {
    if (JSON.stringify(baseline(stage)) !== JSON.stringify(initial)) { throw new Error("conflict: configuration changed") }
  }
  function persist(stage: string, files: Array<string>, commit: boolean) {
    unchanged()
    const backups = new Map<string, string>()
    try {
      for (const file of files) {
        const path = join(dir, file)
        const saved = `${path}.office-${crypto.randomUUID()}`
        const expected = readFileSync(path)
        committed(file, expected)
        renameSync(path, saved)
        backups.set(path, saved)
        if (!readFileSync(saved).equals(expected)) { throw new Error("conflict: concurrent owner edit") }
        writeFileSync(path, readFileSync(join(stage, file)), { mode: lstatSync(saved).mode & 0o777, flag: "wx" })
      }
      if (initial.head !== git("rev-parse", "HEAD") || initial.index !== git("ls-files", "-s", "-z") ||
          files.some(file => !readFileSync(join(dir, file)).equals(readFileSync(join(stage, file))))) {
        throw new Error("conflict: owner changed files or index")
      }
      if (commit) {
        git("commit", "--only", "-m", "Update verified Office inputs", "--", ...files)
      }
    } catch (error) {
      for (const [path, saved] of backups) {
        if (existsSync(path) && readFileSync(path).equals(readFileSync(join(stage, basename(path))))) { rmSync(path) }
        if (!existsSync(path)) { linkSync(saved, path); rmSync(saved) }
      }
      throw error
    }
    for (const saved of backups.values()) { rmSync(saved) }
    return git("rev-parse", "HEAD")
  }
  return { unchanged, persist, dir, head: initial.head, digest: initial.digest }
}

function record(value: unknown): value is {
  root?: unknown; nodes?: unknown; version?: unknown; time?: unknown; metadata?: unknown;
  name?: unknown; stateDir?: unknown; services?: unknown; jobPrograms?: unknown; lifecycle?: unknown;
  update?: unknown; machine?: unknown; tools?: unknown
} {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function sourceLock(value: unknown): value is Lock {
  return record(value) && typeof value.root === "string" && record(value.nodes) &&
    Object.hasOwn(value.nodes, value.root)
}

export function generationList(value: unknown): value is Array<string> {
  return Array.isArray(value) && value.every((dir: unknown) => typeof dir === "string")
}

export function candidateManifest(value: unknown): value is Office {
  return record(value) && typeof value.name === "string" && typeof value.stateDir === "string" &&
    record(value.services) && record(value.jobPrograms) && record(value.lifecycle) && record(value.update) &&
    record(value.machine) && record(value.tools)
}

// Merge the prefetched input's lock as data. Running `nix flake update` here
// could fetch a newly introduced transitive input before we've seen its lock.
export function importGraph(lock: Lock, name: string, path: string) {
  const id = lock.nodes[lock.root].inputs?.[name]
  if (typeof id !== "string") { throw new Error("invalid root input") }
  const parent = lock.nodes[id]
  const file = join(path, "flake.lock")
  if (!existsSync(file)) {
    if (Object.keys(parent.inputs ?? {}).length) { throw new Error("input lost its transitive lock; review manually") }
    return
  }
  if (realpathSync(file) !== file) { throw new Error("linked input lock") }
  const incoming = json(file, sourceLock)
  if (incoming.version !== 7) { throw new Error("unsupported transitive lock") }
  const old = parent.inputs ?? {}
  delete parent.inputs
  // Keep nodes shared with other roots. Unshared names can be reused.
  const keep = new Set<string>()
  function visit(key: string) {
    if (keep.has(key)) { return }
    keep.add(key)
    for (const edge of Object.values(lock.nodes[key].inputs ?? {})) {
      if (typeof edge === "string") { visit(edge) }
    }
  }
  visit(lock.root)
  for (const key of Object.keys(lock.nodes)) {
    if (!keep.has(key)) { delete lock.nodes[key] }
  }
  const ids = new Map([[incoming.root, id]])
  for (const key of Object.keys(incoming.nodes)) {
    if (key === incoming.root) { continue }
    let unique = key
    for (let n = 2; keep.has(unique); n++) { unique = `${key}_${n}` }
    keep.add(unique)
    ids.set(key, unique)
  }
  for (const [key, node] of Object.entries(incoming.nodes)) {
    const root = key === incoming.root
    const target = root ? parent : structuredClone(node)
    if (node.inputs) {
      target.inputs = Object.fromEntries(Object.entries(node.inputs).map(([input, edge]) => {
        if (root && Array.isArray(old[input]) && old[input][0] !== name) {
          throw new Error("consumer follows override requires owner review")
        }
        const mapped = Array.isArray(edge) ? [name, ...edge] : ids.get(edge)
        if (!mapped) { throw new Error("missing transitive lock edge") }
        return [input, mapped]
      }))
    }
    const targetId = ids.get(key)
    if (!targetId) { throw new Error("invalid transitive key") }
    if (!root) { Object.defineProperty(lock.nodes, targetId, { value: target, configurable: true, writable: true, enumerable: true }) }
  }
}

// Git-tracked checkout bytes must match the source retained by the reviewed generation.
// Compare in both directions, including the executable bit that Nix preserves in the NAR.
function same(a: string, b: string): boolean {
  const names = readdirSync(a)
  return names.length === readdirSync(b).length && names.every(name => {
    const x = join(a, name)
    const y = join(b, name)
    const left = lstatSync(x)
    const right = lstatSync(y, { throwIfNoEntry: false })
    if (left.isDirectory()) { return !!right?.isDirectory() && same(x, y) }
    return left.isFile() && !!right?.isFile() && (left.mode & 0o100) === (right.mode & 0o100) &&
      readFileSync(x).equals(readFileSync(y))
  })
}

export function reviewed(stage: string, source: string | null) {
  if (!source || !same(stage, source)) {
    throw new Blocked("local configuration needs review; switch the reviewed profile before automatic updates")
  }
}
