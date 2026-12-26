import { list, parse, string } from "./admission-json.ts"
import { copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { run, write } from "./update-source.ts"

const allowed = new Set(["flake.lock", "tools.lock.json"])
function paths(repository: string) {
  const git = (...args: Array<string>) => run(["git", "--no-replace-objects", "--no-optional-locks", ...args], repository)
  const index = git("rev-parse", "--path-format=absolute", "--git-path", "index")
  const dir = join(dirname(index), "office-publication")
  return { git, dir, index, lock: index + ".lock", token: join(dir, "token"), journal: join(dir, "receipt.json") }
}

function same(a: string, b: string) {
  const x = lstatSync(a, { throwIfNoEntry: false })
  const y = lstatSync(b, { throwIfNoEntry: false })
  return x && y && x.dev === y.dev && x.ino === y.ino
}

function conflict(): never { throw new Error("blocked: lock files locally modified") }

// Only recover a publication holding our own index lock. The ref decides
// whether to finish installing the prepared index or restore the old files.
export function recoverPublication(repository: string) {
  const { git, dir, index, lock, token, journal } = paths(repository)
  if (!existsSync(dir)) { return }
  if (!same(token, lock)) {
    if (existsSync(lock)) { throw new Error("blocked: foreign index lock") }
    if (existsSync(journal) && !same(join(dir, "prepared"), index)) {
      throw new Error("blocked: inspect interrupted publication")
    }
  } else {
    if (existsSync(journal)) {
      const record = parse(readFileSync(journal, "utf8"))
      const branch = string(record.branch), head = string(record.head), next = string(record.next)
      const files = list(record.files).map(string)
      if (!files.every((f: string) => allowed.has(f)) || git("symbolic-ref", "HEAD") !== branch) {
        throw new Error("blocked: checkout changed during publication")
      }
      const tip = git("rev-parse", branch)
      if (tip === next) {
        if (!same(index, join(dir, "prepared"))) {
          if (!same(join(dir, "prepared"), join(dir, "install"))) {
            linkSync(join(dir, "prepared"), join(dir, "install"))
          }
          renameSync(join(dir, "install"), index)
        }
      } else if (tip === head) {
        for (const file of files) {
          const path = join(repository, file)
          const backup = join(dir, file)
          if (!existsSync(backup)) { continue }
          if (same(path, join(dir, file + ".new"))) {
            renameSync(path, join(dir, file + ".withdrawn"))
            const saved = join(dir, file + ".withdrawn")
            if (git("hash-object", "--no-filters", saved) !== git("rev-parse", next + ":" + file)) {
              linkSync(saved, path)
              conflict()
            }
          }
          if (!same(path, backup)) { linkSync(backup, path) }
        }
        rmSync(journal)
      } else { throw new Error("blocked: publication ref diverged") }
    }
    rmSync(lock)
  }
  rmSync(dir, { recursive: true })
}

export async function publishLocks(repository: string, branch: string, head: string, next: string, files: Array<string>) {
  const { git, dir, index, lock, token, journal } = paths(repository)
  mkdirSync(dir, { mode: 0o700 })
  writeFileSync(token, "", { flag: "wx" })
  try { linkSync(token, lock) } catch (error) {
    rmSync(dir, { recursive: true })
    throw new Error("blocked: checkout or index busy", { cause: error })
  }
  const child = Bun.spawn(["git", "--no-replace-objects", "update-ref", "--no-deref", "--stdin"],
    { cwd: repository, env: process.env, stdin: "pipe", stdout: "pipe", stderr: "inherit" })
  try {
    // Preparing the branch update also locks HEAD when it points at the branch.
    await child.stdin.write("start\nupdate " + branch + " " + next + " " + head + "\nprepare\n")
    await child.stdin.flush()
    const reader = child.stdout.getReader()
    let reply = ""
    while (!reply.includes("prepare: ok\n")) {
      const chunk = await reader.read()
      if (chunk.done) { throw new Error("blocked: workspace diverged") }
      reply += new TextDecoder().decode(chunk.value)
    }
    if (git("symbolic-ref", "HEAD") !== branch || git("rev-parse", "HEAD") !== head) {
      throw new Error("blocked: workspace checkout changed")
    }
    const prepared = join(dir, "prepared")
    copyFileSync(index, prepared)
    for (const file of files) {
      if (!allowed.has(file) || git("ls-files", "-s", "--", file) !== "100644 " + git("rev-parse", head + ":" + file) + " 0\t" + file) { conflict() }
      const oid = git("rev-parse", next + ":" + file)
      run(["env", "GIT_INDEX_FILE=" + prepared, "git", "update-index", "--cacheinfo", "100644," + oid + "," + file], repository)
      const blob = Bun.spawnSync(["git", "--no-replace-objects", "cat-file", "blob", oid], { cwd: repository, env: process.env })
      if (!blob.success) { throw new Error("missing lock blob") }
      writeFileSync(join(dir, file + ".new"), blob.stdout, { flag: "wx" })
    }
    write(journal, { branch, head, next, files })
    for (const file of files) {
      const path = join(repository, file)
      const backup = join(dir, file)
      if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) { conflict() }
      // Capture even an edit racing the last check; never replace an editor's new file.
      renameSync(path, backup)
      if ((lstatSync(backup).mode & 0o111) || git("hash-object", "--no-filters", backup) !== git("rev-parse", head + ":" + file)) { conflict() }
      linkSync(join(dir, file + ".new"), path)
    }
    for (const file of files) {
      if (git("hash-object", "--no-filters", join(dir, file)) !== git("rev-parse", head + ":" + file) ||
          !same(join(repository, file), join(dir, file + ".new")) ||
          git("hash-object", "--no-filters", file) !== git("rev-parse", next + ":" + file)) { conflict() }
    }
    await child.stdin.write("commit\n")
    await child.stdin.end()
    if (await child.exited !== 0) { throw new Error("blocked: publication failed") }
  } finally {
    if (child.exitCode === null) {
      await child.stdin.end()
      await child.exited
    }
    recoverPublication(repository)
  }
}
