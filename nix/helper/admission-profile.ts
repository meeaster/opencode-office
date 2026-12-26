import { existsSync } from "node:fs"
import { list, parse, string } from "./admission-json.ts"
import { source } from "./admission-git.ts"
import type { Lock } from "./admission-git.ts"

const offline = ["--offline", "--option", "substitute", "false", "--option", "allow-import-from-derivation", "false",
  "--option", "eval-cache", "false", "--option", "builders", "", "--option", "pure-eval", "true"]

function run(command: Array<string>, stdin?: string) {
  const result = Bun.spawnSync(command, { stdin: stdin === undefined ? "ignore" : Buffer.from(stdin) })
  if (!result.success) { throw new Error(`${command[0]}: ${result.stderr.toString().trim().slice(-1000)}`) }
  return result.stdout.toString().trim()
}

export function evaluate(root: string, profile: string, inputs: Record<string, Lock>, options: Array<string>) {
  const uris = Object.values(inputs).map(lock => {
    const repo = source(lock)
    const hash = encodeURIComponent(lock.narHash).replaceAll("%2F", "/")
    if (lock.type === "github") { return `${repo}/${lock.rev}?narHash=${hash}` }
    // Nix 2.36 checks the shallow Git fetch URI, not the lock serialization.
    if (lock.ref && !/^[\w./-]+$/.test(lock.ref)) { throw new Error("unsupported Git ref") }
    const ref = lock.ref ? `ref=${lock.ref}&` : ""
    return `git+${repo}?${ref}rev=${lock.rev}&shallow=1`
  })
  if (!/^[\w./-]+$/.test(root) || uris.some(uri => /\s/.test(uri))) { throw new Error("unsupported flake path") }
  const scheme = existsSync(root + "/.git") ? "git+file://" : "path:"
  const target = `${scheme}${root}#homeConfigurations.${profile}`
  return parse(run(["nix", ...options, ...offline, "--option", "restrict-eval", "true", "--option", "allowed-uris", uris.join(" "),
    "eval", "--no-update-lock-file", "--json", target, "--apply", `c: let
      a = c.activationPackage;
      m = c.config.office.manifest;
      lock = c.config.office.toolsLock or null;
    in {
      inherit (a) drvPath system; output = a.outPath;
      inherit (m) tools policy;
      toolsLock = if lock == null || !(builtins.any (t: t.source == "upstream") (builtins.attrValues m.tools))
        then null else { path = toString lock; hash = builtins.hashFile "sha256" lock; };
      acquisitions = m.acquisitions or {};
      compose = m ? compose;
    }`]))
}

export interface Leaf {
  path: string
}

export function sri(hash: string) {
  return /^[0-9a-f]{64}$/.test(hash) ? "sha256-" + Buffer.from(hash, "hex").toString("base64") : hash
}

// The only packages an automatic input may supply as stock.
export const automaticPackages = ["ffmpeg", "sqlite", "git-filter-repo", "nix-direnv"]

export interface Request {
  url: string
  hash: string
  name?: string
  recipe?: object
  pin?: object
  dependencies?: Array<Request>
  unchanged?: boolean
  warmOnly?: boolean
}

// Compute the exact fixed output paths for the upstream recipes staged below.
export function stagePaths(requests: Array<Request>, library: string, nixpkgs: string, system: string, options: Array<string>) {
  const paths = new Map<Request, Leaf>()
  if (!requests.length) { return paths }
  if (!/^\/nix\/store\/[a-z0-9]{32}-lib$/.test(library)) { throw new Error("missing trusted recipe library") }
  if (!/^\/nix\/store\/[a-z0-9]{32}-source$/.test(nixpkgs) || !/^(x86_64|aarch64)-linux$/.test(system)) {
    throw new Error("unsupported stock input or system")
  }
  if (requests.some(request => !request.recipe)) { throw new Error("missing publisher recipe") }
  const json = JSON.stringify(JSON.stringify(requests)).replaceAll("${", "\\${")
  const expression = `let
    pkgs = import ${nixpkgs} { system = "${system}"; config = {}; overlays = []; };
    leaf = r: (import ${library}/tool.nix { inherit pkgs; inherit (r) recipe pin; sourceOnly = true; }).src.outPath;
  in map leaf (builtins.fromJSON ${json})`
  const list_ = list(JSON.parse(run(["nix", ...options, ...offline, "eval", "--impure", "--json", "--file", "-"], expression)))
  requests.forEach((request, i) => {
    const path = string(list_[i])
    if (!/^\/nix\/store\/[a-z0-9]{32}-[^/]+$/.test(path)) { throw new Error("invalid fixed output path") }
    paths.set(request, { path })
  })
  return paths
}
