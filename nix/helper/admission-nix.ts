import { runNix } from "./ui.ts"
import { object, parse } from "./admission-json.ts"
const cache = "https://cache.nixos.org/"
const key = "cache.nixos.org-1:6NCHdD59X431o0gWypbMrAURkbJ16ZPMQFGspcDShjY="

function settings(options: Array<string>) {
  const child = Bun.spawnSync(["nix", ...options, "config", "show", "--json"], { env: process.env, stderr: "ignore" })
  if (!child.success) { throw new Error("cannot verify effective Nix settings") }
  const config = parse(child.stdout.toString())
  const paths = object(config["nix-path"]).value
  if (options.length && (object(config["flake-registry"]).value !== "" || !Array.isArray(paths) || paths.length)) {
    throw new Error("Nix registry or channel lookup enabled")
  }
  const urls = object(config.substituters).value
  const keys = object(config["trusted-public-keys"]).value
  if (!Array.isArray(urls) || urls.length > 1 || urls.some(url => url !== cache && url !== cache.slice(0, -1))) {
    throw new Error("unapproved Nix substituters")
  }
  if (!Array.isArray(keys) || keys.length !== 1 || keys[0] !== key) { throw new Error("wrong Nix trusted-public-keys") }
  if (object(config["require-sigs"]).value !== true) { throw new Error("Nix require-sigs must be true") }
  return urls.length ? cache : ""
}

// Inspect ambient settings before overriding them. Preserve a networkless store.
export function nixOptions() {
  const url = settings([])
  const options = ["--option", "substituters", url, "--option", "trusted-public-keys", key,
    "--option", "require-sigs", "true", "--option", "accept-flake-config", "false",
    "--option", "flake-registry", "", "--option", "nix-path", "", "--option", "use-registries", "false"]
  if (settings(options) !== url) { throw new Error("Nix settings mismatch") }
  return options
}

// Nix names flake trees by the recursive SHA256 of their NAR and "source".
// A pending input may already be present (e.g. a local lock just created).
// Never ask Nix to acquire it while the revision is ineligible.
export async function inputTree(options: Array<string>, repo: string, rev: string, hash: string, pending: boolean) {
  const path = Bun.spawnSync(["nix-store", ...options, "--print-fixed-path", "--recursive", "sha256", hash, "source"])
  const root = path.stdout.toString().trim()
  if (!path.success || !/^\/nix\/store\/[a-z0-9]{32}-source$/.test(root)) { throw new Error("cannot compute locked input path") }
  const local = Bun.spawnSync(["nix-store", ...options, "--check-validity", root], { stderr: "ignore" })
  if (local.success) { return root }
  if (pending) { return }
  const ref = repo.startsWith("github:") ? `${repo}/${rev}` : `git+${repo}?rev=${rev}`
  const result = await runNix("Prefetch locked input", ["nix", ...options, "flake", "prefetch", "--json", ref],
    undefined, "cannot prefetch locked input")
  const tree = parse(result)
  if (tree.hash !== hash || tree.storePath !== root) { throw new Error("changed input narHash or store path") }
  return root
}

// An automatic input has no reviewed tree hash. Bind its lock to the revision.
export function revisionTree(options: Array<string>, repo: string, rev: string, hash: string, offline: boolean) {
  const result = Bun.spawnSync(["nix", ...options, ...offline ? ["--offline"] : [], "flake", "prefetch", "--json", `${repo}/${rev}`])
  if (!result.success || parse(result.stdout.toString()).hash !== hash) {
    throw new Error("input contents differ from the locked revision")
  }
}

// Resolve by revision without supplying the expected hash. A warm path for
// some other input is not evidence that the locked revision contains it.
export function ownerTree(options: Array<string>, repo: string, rev: string, hash: string) {
  const result = Bun.spawnSync(["nix", ...options, "--offline", "flake", "prefetch", "--json", `git+${repo}?rev=${rev}`])
  if (!result.success) { throw new Error("cannot inspect the locked Git revision") }
  const tree = parse(result.stdout.toString())
  if (tree.hash !== hash || typeof tree.storePath !== "string" || !/^\/nix\/store\/[a-z0-9]{32}-source$/.test(tree.storePath)) {
    throw new Error("locked Git revision has different contents")
  }
  const actual = Bun.spawnSync(["nix", ...options, "--offline", "hash", "path", tree.storePath])
  if (!actual.success || actual.stdout.toString().trim() !== hash) { throw new Error("locked store contents changed") }
  return tree.storePath
}
