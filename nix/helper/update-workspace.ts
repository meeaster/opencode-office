import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { run, write } from "./update-source.ts"

export interface Workspace {
  repository: string
  ref: string
  paths: Array<string>
  push?: string | null
}

function nar(path: string) {
  return run(["nix", "--extra-experimental-features", "nix-command", "hash", "path", path])
}

function checkPaths(root: string, files: Array<string>) {
  for (const file of files.filter(name => name.endsWith(".nix"))) {
    // Parsing resolves literal Nix paths without evaluating unreviewed code.
    const parsed = run(["nix-instantiate", "--parse", join(root, file)]).replaceAll(/"(?:[^"\\]|\\.)*"/gs, '""')
    for (const match of parsed.matchAll(/(?:^|[ (=[{])(\/(?!\/)[-+\w./]+)(?=[ )\];,]|$)/g)) {
      const path = match[1]
      if (!path.startsWith(root + "/") || !existsSync(path)) {
        throw new Error("blocked: missing workspace path in " + file + ": " + path)
      }
    }
  }
}

export function workspace(config: Workspace, dir: string) {
  const { repository, ref, paths, push } = config
  const branch = "refs/heads/" + ref
  const git = (...args: Array<string>) => run(["git", "--no-replace-objects", "--no-optional-locks", ...args], repository)
  git("check-ref-format", branch)
  if (dir !== resolve(dir) || realpathSync(dirname(dir)) !== dirname(dir) ||
      !paths.includes("flake.nix") || !paths.includes("flake.lock") ||
      paths.some(path => !/^[-+\w.]+(?:\/[-+\w.]+)*$/.test(path) || path.split("/").some(p => p === "." || p === ".."))) {
    throw new Error("invalid workspace export configuration")
  }
  const current = () => git("rev-parse", "--verify", branch + "^{commit}")
  const head = current()
  const temp = mkdtempSync(dir + ".export-")
  const marker = dir + ".nar"
  let digest: string
  try {
    const files: Array<string> = []
    const tree = git("ls-tree", "-rz", head, "--", ...paths)
    for (const row of tree.split("\0").filter(Boolean)) {
      const match = /^(100644|100755) blob ([a-f0-9]+)\t([^\n]+)$/.exec(row)
      if (!match || /^(office\.local\.json|\.env.*|.*\.(pem|key))$/.test(basename(match[3]))) {
        throw new Error("refusing private, linked or non-regular workspace source")
      }
      const [, mode, oid, file] = match
      const dest = join(temp, file)
      mkdirSync(dirname(dest), { recursive: true })
      const blob = Bun.spawnSync(["git", "--no-replace-objects", "cat-file", "blob", oid], { cwd: repository })
      if (!blob.success) { throw new Error("missing workspace blob") }
      writeFileSync(dest, blob.stdout, { flag: "wx", mode: mode === "100755" ? 0o755 : 0o644 })
      files.push(file)
    }
    for (const path of paths) {
      if (!existsSync(join(temp, path))) { throw new Error("blocked: missing workspace path: " + path) }
    }
    checkPaths(temp, files)
    digest = nar(temp)
    if (lstatSync(dir, { throwIfNoEntry: false })) {
      if (!lstatSync(dir).isDirectory() || !existsSync(marker) || JSON.stringify(nar(dir)) !== readFileSync(marker, "utf8").trim()) {
        throw new Error("conflict: unmanaged or edited workspace candidate")
      }
      const old = dir + ".previous-" + crypto.randomUUID()
      renameSync(dir, old)
      try { renameSync(temp, dir) } catch (error) { renameSync(old, dir); throw error }
      rmSync(old, { recursive: true })
    } else { renameSync(temp, dir) }
    write(marker, digest)
  } finally { rmSync(temp, { recursive: true, force: true }) }

  function unchanged(stage?: string) {
    if (current() !== head) { throw new Error("blocked: workspace diverged") }
    if (nar(dir) !== digest) { throw new Error("conflict: workspace candidate changed") }
    if (stage) {
      cpSync(dir, stage, { recursive: true, errorOnExist: true, force: false })
      if (nar(stage) !== digest) { throw new Error("conflict: workspace snapshot changed") }
    }
  }

  function persist(snapshot: string, files: Array<string>, commit: boolean) {
    unchanged()
    if (!commit || !files.length || files.some(f => !["flake.lock", "tools.lock.json"].includes(f) || !lstatSync(join(snapshot, f)).isFile())) {
      throw new Error("invalid workspace lock update")
    }
    const scratch = mkdtempSync(dir + ".index-")
    try {
      const index = (...args: Array<string>) => run(["env", "GIT_INDEX_FILE=" + join(scratch, "index"), "git", "--no-replace-objects", ...args], repository)
      index("read-tree", head)
      for (const file of files) {
        const oid = index("hash-object", "-w", "--no-filters", resolve(snapshot, file))
        index("update-index", "--add", "--cacheinfo", "100644," + oid + "," + file)
      }
      const next = index("commit-tree", index("write-tree"), "-p", head, "-m", "Update verified Office locks: " + files.join(", "))
      const checkedOut = () => git("branch", "--show-current") === ref
      const changed = index("diff", "--name-only", head, next, "--", ...files).split("\n").filter(Boolean)
      function requireCleanLocks() {
        if (git("diff", "--cached", "--name-only", head, "--", ...changed) ||
            git("diff", "--name-only", "--", ...changed) ||
            git("ls-files", "--others", "--", ...changed)) {
          throw new Error("blocked: lock files locally modified")
        }
      }
      const advance = changed.length > 0 && checkedOut()
      if (advance) { requireCleanLocks() }
      try { index("update-ref", "--no-deref", branch, next, head) }
      catch (error) {
        if (current() !== head) { throw new Error("blocked: workspace diverged", { cause: error }) }
        throw error
      }
      if (advance && checkedOut()) {
        try {
          requireCleanLocks()
          git("restore", "--source=" + next, "--staged", "--worktree", "--", ...changed)
        } catch (error) {
          index("update-ref", "--no-deref", branch, head, next)
          throw error
        }
      }
      return next
    } finally { rmSync(scratch, { recursive: true, force: true }) }
  }
  function publish(commit: string) {
    workspace(config, dir)
    if (push) { git("push", "--", push, commit + ":" + branch) }
  }
  return { dir, head, digest, unchanged, persist, publish, report: { commit: head, paths, narHash: digest } }
}
