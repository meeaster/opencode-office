const cache = "https://cache.nixos.org/"
const key = "cache.nixos.org-1:6NCHdD59X431o0gWypbMrAURkbJ16ZPMQFGspcDShjY="

function valid(config: unknown): config is Record<string, { value: unknown }> {
  return config !== null && typeof config === "object" && !Array.isArray(config)
}

function settings(options: Array<string>) {
  const child = Bun.spawnSync(["nix", ...options, "config", "show", "--json"], { stderr: "ignore" })
  if (!child.success) { throw new Error("cannot verify effective Nix settings") }
  const config: unknown = JSON.parse(child.stdout.toString())
  if (!valid(config)) { throw new Error("invalid effective Nix settings") }
  const urls = config.substituters?.value
  const keys = config["trusted-public-keys"]?.value
  if (!Array.isArray(urls) || urls.length > 1 || urls.some(url => url !== cache && url !== cache.slice(0, -1))) {
    throw new Error("unapproved Nix substituters")
  }
  if (!Array.isArray(keys) || keys.length !== 1 || keys[0] !== key) { throw new Error("wrong Nix trusted-public-keys") }
  if (config["require-sigs"]?.value !== true) { throw new Error("Nix require-sigs must be true") }
  return urls.length ? cache : ""
}

// Inspect ambient settings before overriding them. Preserve a networkless store.
export function nixOptions() {
  const url = settings([])
  const options = ["--option", "substituters", url, "--option", "trusted-public-keys", key,
    "--option", "require-sigs", "true", "--option", "accept-flake-config", "false"]
  if (settings(options) !== url) { throw new Error("Nix settings mismatch") }
  return options
}
