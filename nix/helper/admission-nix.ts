import { object, parse } from "./admission-json.ts"
const cache = "https://cache.nixos.org/"
const key = "cache.nixos.org-1:6NCHdD59X431o0gWypbMrAURkbJ16ZPMQFGspcDShjY="

function settings(options: Array<string>) {
  const child = Bun.spawnSync(["nix", ...options, "config", "show", "--json"], { stderr: "ignore" })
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
