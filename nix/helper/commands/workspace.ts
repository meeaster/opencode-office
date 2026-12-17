import { gitAge } from "../admission-git.ts"
import type { GitPolicy } from "../admission-git.ts"
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import type { Manifest } from "../runtime.ts"

function say(message: string) { process.stdout.write(`${message}\n`) }

function warn(message: string) { process.stderr.write(`${message}\n`) }

type Entry = { usage: "workspace" | "executable" | "both"; url: string | null; ref: string | null; owner: string; description: string }
type Group = "repos" | "references"
export type Workspace = Manifest & GitPolicy & {
  workspace?: Record<Group, Record<string, Entry>> & { git: string; hook: string | null; checkWorktrees: boolean }
}
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })

function directory(path: string) {
  const info = stat(path)
  if (info && !info.isDirectory()) { throw new Error("expected a directory, not a link or file") }
  return !!info
}

// An inherited Git environment (e.g. inside a hook) must not redirect writes to another checkout.
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_(DIR|WORK_TREE|OBJECT_DIRECTORY|COMMON_DIR|INDEX_FILE|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|SHALLOW_FILE|QUARANTINE_PATH|PREFIX)$/.test(key))),
  GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0",
}

function git(bin: string, cwd: string, ...args: Array<string>) {
  const result = Bun.spawnSync([bin, ...args], { cwd, env, stdin: "ignore", stderr: "ignore" })
  return result.exitCode === 0 ? result.stdout.toString().replace(/\n$/, "") : undefined
}

// Neither a remote's output nor Git diagnostics are safe to relay: both can contain credentials.
async function run(bin: string, cwd: string, ...args: Array<string>) {
  const child = Bun.spawn([bin, ...args], { cwd, env, stdin: "ignore", stdout: "ignore", stderr: "ignore" })
  if (await child.exited !== 0) { throw new Error(`git ${args[0]} failed; inspect the checkout and authentication`) }
}

function location(bin: string, cwd: string, url: string) {
  if (/^[^/]+:/.test(url)) { return url }
  const path = git(bin, cwd, "-C", url, "rev-parse", "--absolute-git-dir")
  if (!path) { throw new Error("cannot resolve local repository") }
  return realpathSync(path)
}

function origin(bin: string, office: string, dir: string, url: string, group: Group) {
  // Clone resolves relative paths at the office; a reference's remote is added inside its checkout.
  const base = group === "references" ? dir : office
  const urls = git(bin, dir, "config", "--null", "--get-all", "remote.origin.url")?.split("\0")
  if (!urls || urls.length !== 2 || !urls[0] || location(bin, dir, urls[0]) !== location(bin, base, url)) {
    throw new Error("missing, ambiguous or mismatched origin")
  }
  const actual = git(bin, dir, "ls-remote", "--get-url", "--", "origin")
  const declared = git(bin, office, "ls-remote", "--get-url", "--", url)
  if (!actual || !declared || declared !== url || location(bin, dir, actual) !== location(bin, base, declared)) {
    throw new Error("origin redirected by Git insteadOf")
  }
}

function metadata(bin: string, root: string, dir: string) {
  if (git(bin, dir, "rev-parse", "--show-toplevel") !== realpathSync(dir)) {
    throw new Error("not a Git checkout rooted here")
  }
  const paths = git(bin, dir, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir")?.split("\n")
  if (!paths || paths.length !== 2 || paths.some(p => !realpathSync(p).startsWith(`${realpathSync(root)}/`))) {
    throw new Error("Git metadata outside checkout root")
  }
  return realpathSync(paths[1])
}

async function refresh(bin: string, dir: string, ref: string | null) {
  if (git(bin, dir, "status", "--porcelain", "--untracked-files=no", "--ignore-submodules=none") !== "") {
    throw new Error("dirty tracked reference; commit or restore changes before updating")
  }
  if (!git(bin, dir, "rev-parse", "--verify", "HEAD^{commit}") && readdirSync(dir).some(name => name !== ".git")) {
    throw new Error("reference holds files but has no commit")
  }
  await run(bin, dir, "fetch", "--depth=1", "--no-tags", "--no-prune", "--recurse-submodules=no", "--refmap=", "--", "origin", ref ?? "HEAD")
  const commit = git(bin, dir, "rev-parse", "--verify", "FETCH_HEAD^{commit}")
  if (!commit || (ref && /^[a-f0-9]{40}$/.test(ref) && ref !== commit)) { throw new Error("fetch did not resolve a commit") }
  await run(bin, dir, "checkout", "--no-overwrite-ignore", "--no-recurse-submodules", "--detach", commit)
}

async function create(bin: string, office: string, group: Group, dir: string, url: string, ref: string | null) {
  mkdirSync(dirname(dir), { recursive: true })
  if (group === "repos") {
    await run(bin, office, "clone", ...(ref ? ["--branch", ref] : []), "--", url, dir)
    return
  }
  const stage = mkdtempSync(join(dirname(dir), ".office-"))
  try {
    await run(bin, stage, "init", "-q")
    await run(bin, stage, "remote", "add", "--", "origin", url)
    origin(bin, office, stage, url, group)
    await refresh(bin, stage, ref)
    if (stat(dir)) { throw new Error("destination appeared while cloning") }
    renameSync(stage, dir)
  } finally { rmSync(stage, { recursive: true, force: true }) }
}

export async function checkouts(m: Workspace, groups: Array<Group>, check = false) {
  const ws = m.workspace
  if (!ws) { return }
  const bin = ws.git
  const turns = new Map<string, Promise<void>>()
  const failures: Array<string> = []
  async function item(group: Group, name: string, entry: Entry) {
    const root = join(m.dir, group)
    const dir = join(root, name)
    const label = `${group}/${name}`
    const { url, ref } = entry
    try {
      if (entry.usage !== "workspace") {
        const repo = url?.match(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)\.git$/)?.[1]
        if (!repo || !ref || group !== "references") {
          throw new Error("executable Git needs a pinned GitHub reference, not a mutable working repository")
        }
        await gitAge(m, "github:" + repo, ref, !check, false, Date.now())
      }
      if (!url) {
        if (check && (!stat(join(dir, ".git")) || git(bin, dir, "rev-parse", "--show-toplevel") !== realpathSync(dir))) {
          warn(`${label}: missing local-only checkout`)
        }
        return
      }
      directory(m.dir)
      directory(root)
      if (!directory(dir)) {
        if (check) {
          if (group === "references") { throw new Error("missing reference; run office references update") }
          warn(`${label}: missing; run office workspace sync`)
          return
        }
        mkdirSync(m.dir, { recursive: true })
        if (git(bin, m.dir, "ls-remote", "--get-url", "--", url) !== url) {
          throw new Error("origin redirected by Git insteadOf")
        }
        await create(bin, m.dir, group, dir, url, ref)
        say(`${label}: cloned`)
        return
      }
      const common = metadata(bin, root, dir)
      origin(bin, m.dir, dir, url, group)
      if (entry.usage !== "workspace" && ((check && git(bin, dir, "rev-parse", "HEAD") !== ref) ||
          git(bin, dir, "status", "--porcelain", "--ignored") !== "")) {
        throw new Error("executable reference differs from its admitted revision")
      }
      if (check) { return }
      // Shared remote-tracking refs must have a single writer, including linked worktrees.
      const previous = turns.get(common) ?? Promise.resolve()
      const turn = previous.then(async () => {
        if (group === "references") {
          await refresh(bin, dir, ref)
          say(`${label}: updated`)
        } else {
          await run(bin, dir, "fetch", "--no-tags", "--no-prune", "--recurse-submodules=no", "--refmap=", "origin", "+refs/heads/*:refs/remotes/origin/*")
          const behind = git(bin, dir, "rev-list", "--count", "HEAD..@{upstream}")
          say(`${label}: fetched${behind && behind !== "0" ? `; ${behind} upstream commits not merged` : ""}`)
        }
      })
      turns.set(common, turn.catch(() => {}))
      await turn
    } catch (error) {
      failures.push(label)
      warn(`${label}: ${error instanceof Error ? error.message : "checkout failed"}`)
    }
  }
  await Promise.all(groups.flatMap(group => Object.entries(ws[group]).map(([name, entry]) => item(group, name, entry))))
  if (failures.length) { throw new Error(`workspace failures: ${failures.join(", ")}`) }
}

function leftovers(bin: string, office: string) {
  if (stat(join(office, ".git")) && git(bin, office, "check-ignore", "--no-index", "--", "worktrees/example/file") === undefined) {
    warn("worktrees/ is not ignored; add /worktrees/ to .gitignore")
  }
  const root = join(office, "repos")
  if (!directory(root)) { return }
  const seen = new Set<string>()
  const checkouts = new Set(readdirSync(root).map(name => join(root, name)).filter(dir => stat(join(dir, ".git"))).map(dir => realpathSync(dir)))
  for (const dir of checkouts) {
    const common = git(bin, dir, "rev-parse", "--path-format=absolute", "--git-common-dir")
    if (!common || seen.has(common)) { continue }
    seen.add(common)
    const base = git(bin, dir, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD")
    const list = git(bin, dir, "worktree", "list", "--porcelain", "-z")
    for (const row of list?.split("\0\0").slice(1) ?? []) {
      const fields = row.split("\0")
      const path = fields[0].slice("worktree ".length)
      if (!path || checkouts.has(path)) { continue }
      const where = relative(office, path)
      if (fields.some(field => field.startsWith("prunable"))) {
        warn(`${where}: prunable; inspect git worktree list before pruning`)
        continue
      }
      const branch = fields.find(field => field.startsWith("branch refs/heads/"))?.slice(7)
      if (!base || !branch || fields.some(field => field.startsWith("locked"))) { continue }
      if (git(bin, dir, "merge-base", "--is-ancestor", branch, base) === "" &&
          git(bin, path, "status", "--porcelain", "--untracked-files=all") === "") {
        warn(`${where}: ${branch} merged into ${base}; confirm before git worktree remove`)
      }
    }
  }
}

function hooks(m: Workspace, check: boolean) {
  const receipt = join(m.stateDir, "workspace-hook.json")
  const ws = m.workspace
  const target = ws?.hook
  if (!target && (check || !stat(receipt))) { return }
  const path = join(m.dir, ".git/hooks/pre-commit")
  const saved: unknown = stat(receipt)?.isFile() ? JSON.parse(readFileSync(receipt, "utf8")) : null
  if (saved !== null && (typeof saved !== "object" || !("dir" in saved) || typeof saved.dir !== "string" ||
    !("target" in saved) || typeof saved.target !== "string")) { throw new Error("invalid hook receipt") }
  const previous = saved ? saved.target : null
  if (!check && saved && typeof saved.dir === "string" && saved.dir !== m.dir) {
    const old = join(saved.dir, ".git/hooks/pre-commit")
    if (stat(saved.dir)?.isDirectory() && stat(join(saved.dir, ".git"))?.isDirectory() &&
      directory(dirname(old)) && stat(old)?.isSymbolicLink() && readlinkSync(old) === previous) { rmSync(old) }
  }
  const safe = stat(m.dir)?.isDirectory() && stat(join(m.dir, ".git"))?.isDirectory() && directory(dirname(path))
  function conflict(message: string) {
    if (check) { throw new Error(message) }
    warn(message)
  }
  const owned = safe && stat(path)?.isSymbolicLink() && readlinkSync(path) === previous
  let wanted: string | null = null
  if (ws && target && stat(m.dir)?.isDirectory() && stat(join(m.dir, ".pre-commit-config.yaml"))?.isFile() &&
      stat(join(m.dir, ".git"))?.isDirectory() && git(ws.git, m.dir, "rev-parse", "--show-toplevel") === realpathSync(m.dir)) {
    if (git(ws.git, m.dir, "config", "--get", "core.hooksPath") !== undefined) {
      conflict("core.hooksPath set; pre-commit hook not installed")
    } else if (stat(path) && !owned) {
      conflict("pre-commit: keeping owner hook")
    } else { wanted = target }
  }
  if (check) {
    if (wanted && (!owned || wanted !== previous)) { conflict("run office workspace hooks to install pre-commit") }
    return
  }
  if (wanted && stat(receipt) && !stat(receipt)?.isFile()) { throw new Error("unsafe hook receipt") }
  if (owned && previous !== wanted) { rmSync(path) }
  if (wanted && (!owned || previous !== wanted || (saved && saved.dir !== m.dir))) {
    mkdirSync(dirname(path), { recursive: true })
    mkdirSync(m.stateDir, { recursive: true })
    if (!owned || previous !== wanted) { symlinkSync(wanted, path) }
    writeFileSync(receipt, JSON.stringify({ dir: m.dir, target: wanted }), { mode: 0o600 })
  } else if (!wanted && previous) { rmSync(receipt) }
}

export default async function workspace(m: Workspace, args: Array<string>) {
  if (args.length !== 1 || !["sync", "check", "hooks"].includes(args[0])) {
    throw new Error("usage: office workspace sync | check | hooks")
  }
  const check = args[0] === "check"
  if (args[0] === "hooks" || check) { hooks(m, check) }
  if (check && m.workspace?.checkWorktrees) { leftovers(m.workspace.git, m.dir) }
  if (args[0] !== "hooks") { await checkouts(m, ["repos", "references"], check) }
}
