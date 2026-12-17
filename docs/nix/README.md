# Office with Nix

For x86-64 Linux (including WSL), with Git, Nix flakes and a Home Manager user profile. The flake is the configuration project. Keep it **separate from the mutable workspace**. Nix copies source to a readable store, including tracked files you never import. Keep credentials, private data and working repositories outside it. Put only public settings and **runtime path strings** in Nix.

## Start with no agents

First review the collection and its `flake.lock` as files. Even `nix eval` can run untrusted expressions and fetch inputs. Review new modules, build scripts, caches and signing keys before running Nix; never auto-accept a project's Nix settings. A lock verifies content, not publisher trust, release eligibility or Socket Firewall coverage. Nix substitutes, flake downloads, fixed-output fetches and transitive npm/Cargo fetches are **not screened by Office's existing wrappers**. This blocks a policy-equivalent migration.

Use a trusted, committed local checkout while this edition is unpublished. The template names the public repository. Before publication the explicit override below locks its input to your local Git repository; keep that repo available. For sharing, use a reachable, reviewed Git URL in the consumer and regenerate the lock.

```sh
collection="git+file://$(pwd -P)"  # from the collection checkout
mkdir ../my-office-config && cd ../my-office-config
git init
nix flake init -t "$collection"
# Set username, homeDirectory and workspace paths in office.nix and work.nix.
git add flake.nix office.nix work.nix .gitignore
nix flake lock --override-input office "$collection"
git add flake.lock
git diff --cached
git commit -m 'Select office inputs'
nix flake check --no-update-lock-file
nix build --no-update-lock-file .#homeConfigurations.personal.activationPackage
```

`personal` starts empty; `work` adds `notes` (ripgrep, no agent). Choose **one profile per user**. An empty office installs the helper and manifest but takes no Office machine claim. Switching a Home Manager configuration still manages the user's Home Manager profile. Integrate into an existing configuration by importing `office.homeModules.default` rather than replacing unrelated Home Manager settings. On a clean user, after reviewing the generation:

```sh
nix run --no-update-lock-file "$collection#home-manager" -- switch --flake .#personal --no-update-lock-file
office status
office check
```

For serverless OpenCode, add `imports = [ inputs.office.homeModules.ai-dev ];` to `office.nix`, accepting `inputs` alongside `lib` in its arguments. Override `office.claude.enable = false;` if desired. `opencode` uses the generation's config directory and disables auto-update. The pinned x64 [2.5.1 release](https://github.com/anomalyco/opencode/releases/tag/v2.5.1) was published 2026-12-09 20:39:51 UTC; the derivation pins its release-asset SHA-256. `office-claude` passes a plugin directory, MCP config and instructions to an owner-supplied `claude` with a separate writable config directory. Its argument contract is tested with a fixture; real Claude consumption remains unverified.

A server additionally needs `office.opencode.server = { enable = true; passwordSecret = "server"; };` and e.g. `office.secrets.server.path = "/run/user/1000/office-password";` pointing to a private, nonempty file. Its unit is **data**, not a Home Manager service. Switching alone does not start or upgrade it. The `cloud-bot` preset is for isolated container networks only. It sets a network listener, `/work` and `/state`; supply the secret mount at runtime. `office.lib.ociImage pkgs home` returns a Docker image stream script for a `home` produced by `office.lib.mkOffice`.

The machine claim at `~/.local/state/office/machine.json` identifies the office by name. Keep that name unique and unchanged when moving the workspace or state directory. Activation records the new paths; move the data yourself. To hand over to a different office, stop the old services and activate the owning office with all machine contributions withdrawn (including `office.machine.manage`). That removes its claim.

The held server pins the OpenCode launcher, its configuration, coreutils, Bash and Git. Its PATH then searches the stable Home Manager profile bin directory. Other tools **are not held**: a profile switch changes the tools available to new subprocesses without requiring a server upgrade. Plugins should resolve executables through the activated manifest's generation-bound `tools.<id>.bins.<bin>` paths.

## Extend the collection

An author writes an ordinary Home Manager module. Add `./search.nix` to the `modules` array of the chosen profile, track it, and set `office.search.enable = true;` there:

```nix
{ config, lib, pkgs, ... }: {
  options.office.search.enable = lib.mkEnableOption "document search";
  config = lib.mkIf config.office.search.enable {
    office.tools.jq = { bins = [ "jq" ]; floors.search = "1.7"; };
    office.agent.instructions.search = "Use jq to read the index.";
    office.checks.search = "${pkgs.jq}/bin/jq --version";
  };
}
```

To distribute it, export `outputs = _: { homeModules.default = ./search.nix; };` in a separate flake. Add `inputs.search.url` in the consumer, import `inputs.search.homeModules.default` instead of `./search.nix`, then run `nix flake lock` and review the diff. See the [independent fixture](../../nix/tests/fixtures/third-party/module.nix) and [provider selection example](../../nix/tests/fixtures/providers.nix). Remove overrides along with a withdrawn module. Use `lib.mkDefault` for preset choices. Multiple tools consumers contribute distinct `floors` keys. Missing executables fail at build time. Skills use `office.agent.skills.<id>.source` directories with `SKILL.md`; MCP uses `command` (argv), `environment` (public), `secretEnv` (variable → declared name). Plugin keys must match actual runtime IDs. An optional agent contribution warns without a consumer; a required consumer needs an explicit module assertion.

### Contributor entry points

- `nix/modules/<name>/default.nix` registers options automatically. Guard every contribution with `mkIf`. Use `office.machine.manage = true` for machine-wide resources beyond tools, jobs, services and agent runtimes. Add package-specific runtime data under `office.manifest.<name>`. Use `office.manifestFile` to refer to the immutable result outside the manifest.
- `nix/pkgs/<name>.nix` is a `callPackage` function, available as `pkgs.officePackages.<name>` through `overlays.default` and as `packages.x86_64-linux.<name>`. Give non-nixpkgs tools `provenance` with `source`, `version`, `releaseDate` and `url`. The executable map is `tools.<id>.bins.<bin>` in the manifest.
- `nix/helper/commands/<verb>.ts` exports a default function `(manifest, args)`; `args` excludes the verb. Throw on failure. No npm dependencies. `runtime.ts` exports `Manifest`, `secret(path)`, `observe(server)` and `ready(server, seconds)`. The helper reads `~/.local/share/office/current.json`, or `OFFICE_MANIFEST` for a trusted, explicit record. Service entries contain a `unit` store filename and `afterUpgrade`. Use `<stateDir>/approved/receipt.json` for the approved record.
- Add a Bash scenario at `nix/tests/scenarios/<name>.sh` and area docs in `docs/nix/`. From the repository root run `NIX_OFFICE_STORE=nix-office-dev NIX_OFFICE_OUT=/tmp/office-test-output nix/tests/run.sh foundation` (or `all`). Choose a dedicated output directory and warm volume per worker. With no output directory, logs go to the terminal and temporary exports are discarded. The explicit `lock` operation exports `flake.lock` for review; normal runs require an existing lock. The test runner stages Git-visible sources including untracked files: review `git ls-files -co --exclude-standard` first. The disposable container, not Nix sandboxing, isolates these tests. No host user manager is used.

## Command map

Only helper commands with files in [commands](../../nix/helper/commands/) are available. Entries marked *integration* describe the intended separate runtime modules, not capabilities implied by evaluation.

| Previous operation | Nix edition |
|---|---|
| `init`, `install`, `install --resolve` | `nix flake init -t`, frozen `nix build --no-update-lock-file`, explicit `nix flake lock` for new inputs |
| `update`, `packages update`, `skills update` | Until publication repeat the local override: `nix flake update office --override-input office "$collection"`. For published inputs use `nix flake update <input>`. Change explicit source revisions in the flake first. Review and commit the lock. |
| `pin`, `bump`, `upgrade-tools`, `tools postinstall` | Review derivations, hashes, versions, holds and lock changes; rebuild. No mutable installer step. `office policy check` (*integration*) |
| `typecheck`, `plan` | `nix flake check --no-update-lock-file` **and** build the chosen activation package. Inspect `result` before switching. Check plugin code with its own tools. |
| `setup`, `refresh`, `sync`, `sync --packages` | Review prerequisites, build, Home Manager `switch`, separately start services and check. Mutable refresh is explicit: `office workspace sync`, `office references update` (*integration*). |
| `status`, `settings get`, `env host-service` | `office status` reports last activated desired service state, approval and live probe, not source edits. Read public applied records from `current.json`. Private settings and service environment require their owning integrations. |
| `check`, server readiness | `office check` checks private files, module scripts and configured server. `office ready [--timeout SECONDS]` checks authenticated version, configuration and loaded contributions. Neither proves systemd ownership by itself. |
| `up`, `up --upgrade`, `down`, `sync --release-machine` | `office up`, `office up --upgrade`, `office down`, `office release` (*integration*). Stop and release before switching managing offices. |
| Jobs, seeds, secrets, apps | `office run-job`, `office seeds diff` / `settle`, `office secrets`, `office apps deploy` (*integration*) |
| `opencode withdraw`, `instructions`, `opencode inspect` | Disable and switch; inspect the active `opencodeConfig` path and `office ready`. No equivalent here for context probes, stored session instructions, pairing or GUI development. |
| Rollback | `home-manager generations`, then run the desired generation's `activate`. Revert the consumer lock commit to reproduce it. This changes desired configuration, not approved/running services, mutable data or external accounts. |
