import { existsSync } from "node:fs"
import { list, object, parse, string } from "./admission-json.ts"
import { source } from "./admission-git.ts"
import type { Lock } from "./admission-git.ts"

const store = "/nix/store/"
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
  drv: string
  url?: string
  hash: string
  path: string
}

export function sri(hash: string) {
  return /^[0-9a-f]{64}$/.test(hash) ? "sha256-" + Buffer.from(hash, "hex").toString("base64") : hash
}

// The only packages an automatic input may supply as stock.
export const automaticPackages = ["ffmpeg", "sqlite", "git-filter-repo", "nix-direnv"]

// Candidate overlays and package labels never establish origin. Hints only
// broaden the set of stock derivations we can recognize by exact identity.
function stock(nixpkgs: string, system: string, hints: Array<string>, library: string, options: Array<string>, automatic: Array<string>) {
  if (![nixpkgs, ...automatic].every(tree => /^\/nix\/store\/[a-z0-9]{32}-source$/.test(tree)) || !/^(x86_64|aarch64)-linux$/.test(system)) {
    throw new Error("unsupported stock input or system")
  }
  const names = hints.flatMap(name => /^[a-zA-Z0-9_-]+$/.test(name) ? [JSON.stringify(name)] : []).join(" ")
  const reference = `let
    p = import ${nixpkgs} { system = "${system}"; config.allowUnfreePredicate = pkg: pkg.pname or "" == "terraform"; overlays = []; };
    maybe = name: let r = builtins.tryEval (p.\${name}.drvPath or null); in if r.success then r.value else null;
  in {
    empty = p.emptyDirectory.drvPath;
    versions = { shell-font = p.nerd-fonts.jetbrains-mono.version; chromium = p.chromium.version; };
    roots = [
      p.nerd-fonts.jetbrains-mono.drvPath
      (import ${library}/bot-locales.nix p).drvPath
      (import ${library}/zsh-theme.nix p).drvPath
      ((p.formats.toml {}).generate "reference.toml" {}).drvPath
    ] ++ map maybe ([
      "git" "chromium" "tree" "nix-direnv" "zsh" "zsh-autosuggestions" "zsh-fast-syntax-highlighting" "zsh-powerlevel10k" "oh-my-zsh"
      "clang" "lld" "llvm" "typescript" "esbuild"
      "systemd" "shared-mime-info" "jq" "sd-switch" "desktop-file-utils" "nixos-render-docs"
      "util-linux" "bun" "ripgrep" "gnupg" "mandoc" "less" "gh" "libxkbcommon" "numactl" "libxi" "vulkan-loader"
      "libxxf86vm" "dpkg" "autoPatchelfHook" "unzip" "nodejs_26" "python315" "gitMinimal"
      "alsa-lib" "procps" "bubblewrap" "socat" "libxcrypt-legacy" "kubernetes-helm" "fluxcd" "stdenvNoCC"
    ] ++ [ ${names} ]);
    # Only these exact derivations count from an automatic tree, not their build closures.
    automatic = builtins.concatMap (tree:
      let q = import tree { system = "${system}"; config = {}; overlays = []; };
      in map (name: q.\${name}.drvPath) [ ${automaticPackages.map(name => JSON.stringify(name)).join(" ")} ]
    ) [ ${automatic.join(" ")} ];
  }`
  const ref = parse(run(["nix", ...options, ...offline, "eval", "--impure", "--json", "--expr", reference]))
  const roots = list(ref.roots).flatMap(value => value ? [string(value)] : [])
  return { versions: object(ref.versions), empty: string(ref.empty), paths: new Set([
    ...run(["nix-store", ...options, "--query", "--requisites", ...roots]).split("\n"), ...list(ref.automatic).map(string)]) }
}

// A direct fixed output is still an acquisition when its output path also
// occurs in a stock recipe. Never skip an edge just because it's warm.
export function frontier(result: ReturnType<typeof evaluate>, nixpkgs: string, library: string, options: Array<string>,
  automatic: Array<string> = []) {
  if (!/^\/nix\/store\/[a-z0-9]{32}-lib$/.test(library)) { throw new Error("missing trusted recipe library") }
  const system = string(result.system)
  const reference = stock(nixpkgs, system, Object.keys(object(result.tools)), library, options, automatic)
  for (const [id, raw] of Object.entries(object(result.acquisitions))) {
    const pin = object(raw)
    if (pin.source === "nixpkgs" && (!Object.hasOwn(reference.versions, id) || reference.versions[id] !== pin.version)) {
      throw new Error(`false stock claim: ${id}`)
    }
  }
  const root = string(result.drvPath)
  const leaves: Array<Leaf> = []
  const seen = new Set<string>()
  let pending = new Set([root])
  while (pending.size) {
    const batch = [...pending]
    for (const path of batch) { seen.add(path) }
    pending = new Set()
    if (batch.some(path => !/^\/nix\/store\/[a-z0-9]{32}-[^/]+\.drv$/.test(path))) { throw new Error("invalid derivation path") }
    const graph = parse(run(["nix", ...options, ...offline, "derivation", "show", ...batch]))
    if (graph.version !== 4) { throw new Error("unsupported Nix derivation format") }
    const derivations = object(graph.derivations)
    for (const path of batch) {
      const drv = object(derivations[path.slice(store.length)])
      if (drv.version !== 4 || drv.system !== system) { throw new Error(`unsupported derivation: ${path}`) }
      const outputs = object(drv.outputs)
      if (path === root && store + object(outputs.out).path !== result.output) { throw new Error("activation output mismatch") }
      if (path === reference.empty) { continue }
      if (Object.values(outputs).some(value => object(value).hash)) {
        const out = object(outputs.out)
        const urls = list(object(drv.structuredAttrs ?? {}).urls ?? [])
        if (Object.keys(outputs).length !== 1 || out.method !== "flat" || urls.length > 1) {
          throw new Error(`unsupported fixed output: ${path}`)
        }
        leaves.push({ drv: path, url: urls.length ? string(urls[0]) : undefined, hash: string(out.hash), path: string(object(drv.env).out) })
        continue
      }
      if (Object.values(outputs).some(value => !object(value).path)) { throw new Error(`non-static derivation: ${path}`) }
      if (reference.paths.has(path)) { continue }
      for (const [key, edge] of Object.entries(object(object(drv.inputs).drvs))) {
        if (Object.keys(object(object(edge).dynamicOutputs)).length) { throw new Error("dynamic derivation") }
        if (!seen.has(store + key)) { pending.add(store + key) }
      }
    }
  }
  return leaves
}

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

// A list, not a URL map: two packages may fetch one download through different derivations.
export function matchLeaves(leaves: Array<Leaf>, declared: Array<Request>, library: string, nixpkgs: string,
  system: string, options: Array<string>) {
  const matched = new Map<Request, Leaf>()
  if (!declared.length && !leaves.length) { return matched }
  const json = JSON.stringify(JSON.stringify(declared)).replaceAll("${", "\\${")
  const expression = `let
    pkgs = import ${nixpkgs} { system = "${system}"; config = {}; overlays = []; };
    leaf = r: let
      f = if r ? recipe then (import ${library}/tool.nix { inherit pkgs; inherit (r) recipe pin; sourceOnly = true; }).src
          else pkgs.fetchurl ({ inherit (r) url; } // pkgs.lib.optionalAttrs (r ? name) { inherit (r) name; } // (if pkgs.lib.hasPrefix "sha" r.hash
            then { inherit (r) hash; } else { sha256 = r.hash; }));
    in { inherit (f) drvPath; output = f.outPath; };
  in map leaf (builtins.fromJSON ${json})`
  // Combined profiles with a complete npm graph can exceed Linux's single argument limit.
  const expected = new Map<string, { output: unknown; requests: Array<Request> }>()
  list(JSON.parse(run(["nix", ...options, ...offline, "eval", "--impure", "--json", "--file", "-"], expression)))
    .forEach((value, i) => {
      const item = object(value)
      const drv = string(item.drvPath)
      const entry = expected.get(drv) ?? { output: item.output, requests: [] }
      entry.requests.push(declared[i])
      expected.set(drv, entry)
    })
  for (const leaf of leaves) {
    const entry = expected.get(leaf.drv)
    if (!entry || entry.output !== leaf.path || entry.requests.some(pin => sri(pin.hash) !== leaf.hash ||
        (pin.recipe ? leaf.url !== undefined : leaf.url !== pin.url))) {
      throw new Error(`undeclared or changed fixed output: ${leaf.drv} ${leaf.url ?? ""}`)
    }
    for (const request of entry.requests) { matched.set(request, leaf) }
  }
  for (const request of declared) {
    if (request.recipe && !matched.has(request)) { throw new Error(`selected recipe has no matching fixed output: ${request.url}`) }
  }
  return matched
}
