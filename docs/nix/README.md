# Office with Nix

For x86-64 Linux (including WSL), with Git, Nix flakes and a Home Manager user profile. The flake is the configuration project. Keep it **separate from the mutable workspace**. Nix copies source to a readable store, including tracked files you never import. Keep credentials, private data and working repositories outside it. Put only public settings and **runtime path strings** in Nix.

[Bootstrap a dedicated Linux or WSL account](bootstrap.md) if starting without Nix.

Run `office --help` for the complete list in the active generation. **Core**
covers `apply`, `update`, `up`, `down`, `status` and `check`. Each accepts
`--help`. **Maintenance** keeps `policy` and `release` available even in an
empty office. **Modules** lists commands contributed by enabled modules.
Use `office repos` in place of `office workspace` and `office check --wait`
in place of `office ready` in existing scripts. Timer and seed activation
use private `libexec` launchers. With a [shared workspace](updates.md#shared-workspace),
commit local edits, preview with `office apply --check`, then run `office apply`
to switch offline. Use `office update` to discover and advance eligible pins.

## Start with no agents

First review the collection and its `flake.lock` as files. Even `nix eval` can run untrusted expressions and fetch inputs. Review new modules, build scripts, caches and signing keys before running Nix; never auto-accept a project's Nix settings. A lock verifies content, not publisher trust, release eligibility or Socket Firewall coverage. Use a trusted applied helper to [admit the candidate](acquisition.md) before building. The profile gate checks the locked inputs before evaluating the selection. Only reviewed declarations are covered. Nix uses approved sources, independently aged revisions, verified hashes and trusted caches. Office-owned package-manager archives require cold Socket Firewall admission, including transitive packages. The helper cannot bootstrap its own trust: provision a reviewed helper and settings separately.

Use a trusted, committed local checkout while this edition is unpublished. The template names the public repository. Before publication the explicit override below locks its input to your local Git repository; keep that repo available. For sharing, use a reachable, reviewed Git URL in the consumer and regenerate the lock. Start with approved, eligible inputs in a verified store. For a local collection, independently review the exact revision, contents and resulting lock. Bind that lock’s SHA-256 in `office.update.reviewedLocks` of the **trusted controller** unless its applied inputs already bind that tree. A fresh local revision needs 72 hours from genuine observation unless you [explicitly reviewed the exact owner-controlled input](acquisition.md#review-owner-code); that record also binds its tree. A new seed alone does not authorize a consumer.

```sh
collection="git+file://$(pwd -P)"  # from the collection checkout
mkdir ../my-office-config && cd ../my-office-config
git init
nix flake init -t "$collection"
# Set username, homeDirectory and workspace paths in office.nix and work.nix.
# For a local collection add its exact "file:///..." URL to
# office.policy.sources.flakes in both trusted and target profiles.
git add flake.nix office.nix work.nix .gitignore
nix flake lock --override-input office "$collection"
git add flake.lock
git diff --cached
git commit -m 'Select office inputs'
office policy admit .#personal --json >../admission.json || { cat ../admission.json; exit 1; }
nix build --offline --no-update-lock-file .#homeConfigurations.personal.activationPackage || exit 1
test "$(realpath result)" = "$(jq -er '.paths[] | select(.path=="profile personal") | .evidence.outPath' ../admission.json)" || exit 1
```

`personal` starts empty; `work` adds `notes` (ripgrep, no agent). Choose **one profile per user**. An empty office installs the helper and manifest but takes no Office machine claim. Switching a Home Manager configuration still manages the user's Home Manager profile. Integrate into an existing configuration by importing `office.homeModules.default` rather than replacing unrelated Home Manager settings. On a clean user, after reviewing the generation:

```sh
./result/activate
office status
office check
```

For serverless OpenCode, add `imports = [ inputs.office.homeModules.ai-dev ];` to `office.nix`, accepting `inputs` alongside `lib` in its arguments. Override `office.claude.enable = false;` if desired. `opencode` uses the generation's config directory and disables auto-update. Set `office.toolsLock = ./tools.lock.json;` and [generate and admit the lock](updates.md#first-lock-or-changed-selection) before building: stock OpenCode is below the required floor. `office-claude` passes a plugin directory, MCP config and instructions to a [provisioned or owner-installed Claude](agents.md#provision-claude-code) with a separate writable config directory. Its argument contract is tested with a fixture; real Claude consumption remains unverified.

A server additionally needs `office.opencode.server = { enable = true; passwordSecret = "server"; };` and e.g. `office.secrets.server.path = "/run/user/1000/office-password";` pointing to a private, nonempty file. Its unit is **data**, not a Home Manager service. Switching alone does not start or upgrade it. The `cloud-bot` preset is for isolated container networks only. It sets a network listener, `/state/work` and `/state/office` on a writable `/state` volume owned by UID 1000; supply the secret mount at runtime. `office.lib.ociImage pkgs home` returns a Docker image stream script for a `home` produced by `office.lib.mkOffice`. Startup applies seeds, plugin settings and skill links before launching OpenCode, using the host activation steps. Mount `office.secrets` files separately (UID 1000, mode 0400); secretStore, host services, timers, hooks, shell and panels are unsupported. Probe authenticated `/api/info`, `/api/plugin` and `/api/skill` from the isolated network.

### Verify the OCI entrypoint

`nix/tests/run.sh agent-image` builds the image stream and runs the delivery step twice, **without starting the entrypoint**. To prove startup, use a disposable Docker host (Bash, UID 1000, unused `office-bot:office` tag). In a locked `cloud-bot` consumer, keep the preset's state and port defaults. Copy `nix/tests/fixtures/third-party/skill` beside the module, track it and set:

```nix
office = {
  name = "bot";
  toolsLock = ./tools.lock.json;
  catalog = [ "node" ];
  opencode.server.passwordSecret = "password";
  secrets.password.path = "/run/password";
  scratch.enable = true;
  skills.enable = true;
  agent.skills.ticker.source = ./skill;
  seeds."welcome.md".source = ./skill/SKILL.md;
};
```

Export `packages.x86_64-linux.image = office.lib.ociImage bot.pkgs bot;` for that Home Manager configuration. Run from the consumer in a fresh shell:

```bash
set -euo pipefail
pw=$(mktemp)
trap 'rm -f "$pw"' EXIT
cat /proc/sys/kernel/random/uuid >"$pw"
chmod 400 "$pw"
"$(nix build --no-update-lock-file --no-link --print-out-paths .#image)" | docker load
id=$(docker run -d --network none --read-only --cap-drop ALL --security-opt=no-new-privileges \
  --tmpfs /tmp:mode=1777 -v /state --mount "type=bind,src=$pw,dst=/run/password,readonly" office-bot:office)
trap 'docker rm -fv "$id"; rm -f "$pw"' EXIT
docker exec -i "$id" node --input-type=module <<'JS'
import fs from "node:fs"
import {setTimeout as delay} from "node:timers/promises"
const password = fs.readFileSync("/run/password", "utf8").trim()
const headers = {authorization: "Basic " + Buffer.from("opencode:"+password).toString("base64")}
const api = async path => (await fetch("http://127.0.0.1:4096/api/"+path, {headers, signal: AbortSignal.timeout(3000)})).json()
for (let i = 0; i < 60; i++) {
  try {
    if ((await api("info")).version &&
        (await api("plugin")).data.some(p => p.id === "office.core.scratch" && p.state.status === "active") &&
        (await api("skill")).data.some(s => s.id === "ticker") &&
        fs.lstatSync("/state/work/.agents/skills/ticker").isSymbolicLink() &&
        fs.readFileSync("/state/work/welcome.md").equals(fs.readFileSync("/state/work/.agents/skills/ticker/SKILL.md"))) {
      console.log("Startup and delivery verified")
      process.exit(0)
    }
  } catch { /* still starting */ }
  await delay(500)
}
throw Error("Startup or delivery failed")
JS
```

The machine claim at `~/.local/state/office/machine.json` identifies the office by name. Keep that name unique and unchanged when moving the workspace or state directory. Activation records the new paths; move the data yourself. To hand over to a different office, stop the old services and activate the owning office with all machine contributions withdrawn (including `office.machine.manage`). That removes its claim.

The held server pins the OpenCode launcher, its configuration, coreutils, Bash and Git. Its PATH then searches the stable Home Manager profile bin directory. Other tools **are not held**: a profile switch changes the tools available to new subprocesses without requiring a server upgrade. Plugins should resolve executables through the activated manifest's generation-bound `tools.<id>.bins.<bin>` paths.

The [tool inventory](tools.md) requires **35** of the historical 37 machine tools. `terminal-control` and `openwiki` are intentional removals.

## Extend the collection

### Owner example

Start with the [minimal template](../../nix/template). For a personal development office, copy [office.nix](../../nix/examples/personal/office.nix) and its [packages/](../../nix/examples/personal/packages) directory over the template, adjust the account and configuration path, and track both with Git. The template shares `office.nix` with `work`; give `work` its own base module if keeping both. The example:

- Enables the AI development preset but disables Claude; OpenCode is serverless and held at 2.5.1.
- Tracks the latest eligible uv release. Remove its `source` override to use stock; remove both the override and catalog entry to withdraw it.
- Uses a local jq recipe over locked nixpkgs and adds Git through native `home.packages`.
- Selects daily automatic updates with five generations. Choose `manual` before switching if you do not want the timer.

Follow [first lock](updates.md#first-lock-or-changed-selection) before building this profile. Review and commit `tools.lock.json` alongside `flake.lock`. See [Native release tools](tools.md#track-a-publisher-release) for publisher channels, opt-in updates, command names and screening requirements.

### Migrating a configuration

Keep the old checkout and generation rooted. In a separate public-only Git configuration, port selections to Home Manager modules, retain actual holds and consumer floors, and inventory executable names with the [tool map](tools.md). Existing Nix consumers should copy the template’s shared `profiles` mapping, adding `officeSelections` beside `homeConfigurations` with the same inputs, modules and arguments. Remove the former consumer `pins.json`, declare any desired OpenCode hold and regenerate the tool lock; the old file cannot authorize a release. Replace mutable postinstalls with reviewed recipes. Preserve secret **references** and private overlays outside the flake. Rehearse [cutover and restore](bootstrap.md#consumer-cutover-and-restore) separately from the first working profile.

### Local module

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

### Third-party author and consumer

Commit `search.nix` above in a separate Git repo beside this `flake.nix`:

```nix
{ outputs = _: { homeModules.default = ./search.nix; }; }
```

In the consumer add the input next to `inputs.office.url`, then replace just the `personal` definition in `outputs`:

```nix
inputs.search.url = "git+file:///absolute/path/to/search";
```

```nix
personal = office.lib.mkOffice {
  inherit inputs;
  modules = [ ./office.nix inputs.search.homeModules.default { office.search.enable = true; } ];
};
```

Use one copy of the module. `nix flake lock` records the reviewed revision; build, switch, then run `office check`. Remove both the import and the enabling settings to withdraw it.

See the [independent fixture](../../nix/tests/fixtures/third-party/module.nix) and [provider selection example](../../nix/tests/fixtures/providers.nix). Remove overrides along with a withdrawn module. Use `lib.mkDefault` for preset choices. Multiple tool consumers contribute distinct `floors` keys. Missing executables fail at build time. Skills use `office.agent.skills.<id>.source` directories with `SKILL.md`; MCP uses `command` (argv), `environment` (public), `secretEnv` (variable → declared name). Plugin keys must match actual runtime IDs. An optional agent contribution warns without a consumer; a required consumer needs an explicit module assertion.

### Add a module command

Register a store executable alongside the module's other contributions:

```nix
{ config, lib, pkgs, ... }: {
  options.office.greeting.enable = lib.mkEnableOption "workspace greeting";
  config = lib.mkIf config.office.greeting.enable {
    office.cli.commands.hello = {
      description = "Print the workspace directory";
      executable = pkgs.writeShellScript "hello" ''
        printf '%s\n' "$OFFICE_ROOT"
      '';
    };
  };
}
```

After enabling and switching, `office hello` runs the executable recorded in
`current.json` under `cli.commands.hello`. For a package with a `bin/`
directory, use `lib.getExe` or an explicit store executable path. Names start
with a lowercase letter and contain lowercase letters, digits and hyphens.
Core names, maintenance names and `help` are reserved.

The executable inherits the terminal and standard streams, receives all
arguments after the command name, and controls the exit code. `OFFICE_ROOT`
is `office.dir`; `OFFICE_MANIFEST` selects the trusted manifest used for
dispatch. Only use reviewed manifests: they select programs to execute.

### Contributor entry points

- `nix/modules/<name>/default.nix` registers options automatically. Guard every contribution with `mkIf`. Use `office.machine.manage = true` for machine-wide resources beyond tools, jobs, services and agent runtimes. Add package-specific runtime data under `office.manifest.<name>`. Use `office.manifestFile` to refer to the immutable result outside the manifest.
- `nix/pkgs/<name>.nix` is a `callPackage` function, available as `pkgs.officePackages.<name>` through `overlays.default` and as `packages.x86_64-linux.<name>`. Give non-nixpkgs tools `provenance` with `source`, `version`, `releaseDate`, `url` and `hash` (or `sha256`). The executable map is `tools.<id>.bins.<bin>` in the manifest.
- `nix/helper/commands/<verb>.ts` exports a default function `(manifest, args)`; `args` excludes the verb. Throw on failure. No npm dependencies. `runtime.ts` exports `Manifest`, `secret(path)`, `observe(server)` and `ready(server, seconds)`. The helper reads `~/.local/share/office/current.json`, or `OFFICE_MANIFEST` for a trusted, explicit record. Service entries contain a `unit` store filename and `afterUpgrade`. Use `<stateDir>/approved/receipt.json` for the approved record.
- Add a Bash scenario at `nix/tests/scenarios/<name>.sh` and area docs in `docs/nix/`. From the repository root run `NIX_OFFICE_STORE=nix-office-dev NIX_OFFICE_OUT=/tmp/office-test-output nix/tests/run.sh foundation` (or `all`). Choose a dedicated output directory and warm volume per worker. With no output directory, logs go to the terminal and temporary exports are discarded. The explicit `lock` operation exports `flake.lock` for review; normal runs require an existing lock. The test runner stages Git-visible sources including untracked files: review `git ls-files -co --exclude-standard` first. The disposable container, not Nix sandboxing, isolates these tests. `native-releases` and `tools-upstream` also build in the Nix sandbox, as hosts do, so a tool recipe that needs a host path such as `/usr/bin/env` fails there; only those two containers run without Docker's seccomp filter, which the sandbox's user namespaces require. No host user manager is used.

## Manual steps

Classify each selected prerequisite before deployment: **(a) provisioned**
by the generation or [bootstrap](bootstrap.md) (multi-user Nix, Home Manager,
helper; optional rootless Docker: prerequisites provisioned; engine start and connectivity unverified), **(b) automation
missing** (OS mapping helpers, Windows client), **(c) interaction** (license approval, credentials, pairing,
first activation) or **(d) blocked distribution** (unsupported pins, models,
extensions, unreviewed builds). A provisioned tool still needs successful
[admission](acquisition.md). See [agents](agents.md), [tools](tools.md) and
[Windows](windows.md) for selections, prerequisites and unverified steps.

## Area guides

- [Acquisition policy, screening and evidence classes](acquisition.md)
- [Verified updates, retention and rollback](updates.md)
- [Tools, versions, screening, Zsh, hooks and TypeScript lint](tools.md)
- [Held systemd services, server readiness, jobs and rollback](lifecycle.md)
- [Agent launchers, applied plugins, skills, workflows, knowledge and artifacts](agents.md)
- [Repositories, references, worktrees, hooks and editable seeds](workspace.md)
- [Secrets, Compose, Executor, apps, AWS, GitHub, Atlassian and Datadog](services.md)
- [Desktop, Agent Desktop, browser, Hex and Baku](windows.md)
- [Replacement counts, retained code and retirement gates](retirement.md)

## Command map

Run Nix and Home Manager in the configuration checkout. Run `office` from the activated profile. In the table, **build** means `nix build --offline --no-update-lock-file .#homeConfigurations.personal.activationPackage`; **switch** means activating that admitted generation as above. Replace `personal` as needed. `m=$HOME/.local/share/office/current.json` names the active public manifest. Only run a helper with a trusted manifest: `OFFICE_MANIFEST` selects a different record and can authorize running its programs.

| Legacy command (after `office`) | Nix edition |
|---|---|
| `help`, `version`, `--office DIR` | `office` lists helper verbs; consult the area guides for usage. `nix flake metadata .` shows locked inputs. Select a configuration with `--flake DIR#personal`; the helper follows the activated record, not the current directory. |
| `init`, `install`, `install --resolve` | `nix flake init -t "$collection"`, build frozen, or explicitly `nix flake lock` after changing inputs. |
| `update [--check]`, `packages update [name]`, `skills update` | `office update --lock` proposes a first lock; `office update --check` discovers eligible changes. `office update` stages, admits, builds, switches and verifies supported floating GitHub inputs and selected upstream recipes. Other inputs need manual review and admission. See [updates](updates.md). |
| Acquisition | `office policy admit DIR#PROFILE --json` checks selected activation derivations and stages verified upstream bytes. `office policy admit DIR --json` is a conservative author audit: it checks candidate locks and receipts without evaluating it, records first observations and reports pending `eligibleFrom` times. The updater alone uses its preliminary `--before-prefetch=NODE` gate. `office policy check [--json]` audits applied paths; exits zero only with every required protection, listing blocked operations separately. |
| `pin`, `bump`, `upgrade-tools`, `tools postinstall` | Review derivations, hashes, exact holds, floors and lock changes; build and switch. No mutable postinstall. `office policy check` reports the activated acquisitions and **fails** while coverage is missing. |
| `typecheck`, `plan` | `nix flake check --no-update-lock-file`, build, inspect `result` and `result/home-files/.local/share/office/current.json`. Check application code with its own compiler. |
| `setup [--install-deps]`, `refresh` | Supply prerequisites and provider access separately. Build, switch, initialize selected secrets, sync workspace, start services, onboard apps, then check. No automatic host installer. |
| `sync --packages`, `sync` | Switch. For full sync follow with `office repos sync` (explicit Git access). `office repos check` diagnoses checkouts. |
| `status [--json]`, `check` | `office status` prints JSON for desired, approved and live services, including `.providers.compose` when enabled. `office check` runs activated checks, timers and probes; it does not compare source edits. |
| `settings get ID`, `env host-service` | For applied bundles: `jq --arg id ID '.packages[$id]' "$(jq -r .dir "$m")/.office/runtime/settings.json"` in a private terminal. Other public contributions are in `$m`. Use explicit unit environments and private files; no general secret export. |
| `up [--upgrade]`, `down`, `sync --release-machine` | `office up` starts approved units, timers and Compose; `office up --upgrade` adopts held changes. `office down` stops from records and retains volumes. `office release` also drops the claim. Withdraw managed profile files separately by switching to the empty configuration. |
| `cron list`, `cron run ID`, `applied cron run ID`, `applied command …` | `jq -r '.jobs \| keys[]' "$m"`, `systemctl --user list-timers`, `~/.nix-profile/libexec/office-run-job ID`. Use systemd calendar expressions. Timers run the activated programs; no generic project dispatcher. |
| `references list`, `references update`, `seeds diff [path]`, `seeds settle path` | `office references list` / `update`; `~/.nix-profile/libexec/office-seeds diff [path]` / `settle path`. `office repos hooks` reconciles the selected `commit-hooks` after Git initialization. `office-worktrees` reports leftovers. |
| `skills list`, `instructions [folder]` | `office-skills list`, `office-skills check`, `office-instructions [folder]`. `office-workflows-check` checks discovery metadata. |
| `opencode upgrade`, `opencode withdraw` | Change the reviewed derivation, switch, then `office up --upgrade` outside the service. To withdraw, disable dependents and OpenCode, then switch. No native updater. |
| `opencode inspect`, `opencode context [probe]`, `opencode instructions --session`, `opencode pair`, `opencode gui dev` | Inspect `jq -r .opencodeConfig "$m"` and run `office check --wait [--timeout SECONDS]` for the live server. Reactivating the profile repeats [desktop plugin installation](agents.md). No full source inventory, context profiling, stored instruction viewer, pairing or panel watcher yet. |
| Claude and Codex installation/update | `office-claude` uses generation-owned Claude with `provision` and `acceptLicense`, otherwise an installed Claude; `office-codex` uses the selected derivation. Change the package pin and switch to update. |
| `setup --generate-age-key`, `secrets set/get/remove/list/decrypt` | `office secrets init`, then `office secrets set owner.NAME`, `get owner.NAME`, `remove owner.NAME`, `list`, `decrypt relative/file.enc.json`. Use `office secrets apply`, `clear`, `rekey owner.NAME` for scoped delivery and rotation. No `list --env` export. |
| Compose-only operations | `office compose up [--upgrade]`, `office compose status`, `office compose check`, `office compose down`. See backup and removal rules in [Services](services.md). |
| `executor setup`, `executor credentials`, `apps adopt ID`, `apps deploy` | `office apps setup` with `EXECUTOR_OWNER_EMAIL`, `office apps credentials [--password-only]` in the owner's terminal, `office apps rekey`, `office apps adopt ID`, `office apps plan`, `office apps check`, `office apps link`. Deployment and catalog installation are blocked. Finish account consent separately. |
| `desktop build/open/serve/uninstall` | `office-desktop build`, `open`, `serve`, `uninstall`; `office-desktop workspace` prints the Rust workspace and `office-desktop check` probes the API. |
| Browser installation, Deadbolt and Hex onboarding | Switch, `browse pair`, `office-deadbolt register` / `check`, `office-hex apply` / `check` for an already installed model. Agent Desktop uses `agent-desktop mcp` under WSL. |
| Lint and artifact scripts | `typescript-lint PATH…`; `office-artifacts --settings`, `office-artifacts OUTPUT`, `office-artifacts --prepare`. |
| Rollback | `home-manager generations`, then run the chosen generation's `activate`. Restore its lock and private overlay for reproduction. Review `office status` before `office up --upgrade`: held processes, data, migrations and external accounts do not roll back together. |

## Integration harness

Development tests belong in repository scripts and tasks, never in the installed `office` helper.

Use Bash, Docker and jq on Linux. The harness disables registry and channel resolution, uses locked inputs for development shells and fails a run that logs an ambient channel or registry download. Give each worker a dedicated Docker volume and each evidence run an empty output directory outside the checkout. No host Nix installation is needed.

```sh
nix/tests/run.sh --list                    # no Docker or store required
export NIX_OFFICE_STORE=nix-office-review-$(date +%s)
export NIX_OFFICE_OUT=$(mktemp -d)
nix/tests/run.sh --cold eval                # frozen flake check --no-build, no activation
nix/tests/run.sh --jobs 4 fast
nix/tests/run.sh --plan nightly             # live publishers, cold screening, whole catalog
nix/tests/run.sh --plan affected            # working tree vs HEAD
nix/tests/run.sh --plan affected main       # everything on this branch
nix/tests/run.sh --jobs 4 --keep-going affected main
nix/tests/runner-test.sh                    # the runner and affected rules; no Docker
nix/tests/clean-stores.sh                   # list leftover stores; --delete removes them
nix/tests/run.sh --plan lifecycle-manager update-manager
nix/tests/run.sh --plan --tcg update-manager  # force software emulation
nix/tests/run.sh --plan slow               # inspect before scheduling nix/tests/run.sh slow
NIX_OFFICE_OUT=$(mktemp -d) nix/tests/run.sh workspace-hooks workspace-seeds
NIX_OFFICE_OUT=$(mktemp -d) nix/tests/run.sh --jobs 4 'workspace-*'
```

Preflight each command with `--list` (alias `--plan`) before launching any. It validates selectors including `extra:name` against `$NIX_OFFICE_EXTRA/name.sh` and prints tier, step and last recorded duration in `$NIX_OFFICE_OUT/runs.jsonl` (`-` if unknown). Quote a trailing `*` to select a prefix. Unknown and duplicate selections fail.

`affected [BASE]` compares the checkout (including staged changes, deletions and nonignored new files) with a commit. Stderr says why each scenario, or everything, was selected. [The rules](../../nix/tests/affected.sh) map packages, modules, helper commands, bootstrap and fixtures to the scenarios that exercise them, always with `eval`; documentation alone selects only `eval`. Locks, `nix/policy`, `nix/lib`, shared modules, the harness, unmapped paths and an empty diff select everything. Recipes, package locks, staging and screening include the nightly checks. When a full run finds a failure that `affected` missed, add the rule. `runner` fails if a rule names a missing scenario or no rule reaches a scenario. Check external consumers separately. A typo in BASE fails preflight.

Choose `fast`, `slow`, `nightly` or `all` (default) alone, or name individual checks. Every scenario is in one of the first three and `all` runs them together. The exception is `bootstrap-stage`, which only makes an input for `nix/bootstrap/test-container` and runs by name. [Nightly](../../nix/tests/nightly.txt) holds slow live-download and catalog checks; no timer runs it unless you add one. [Fast](../../nix/tests/fast.txt) covers evaluation, refusals, the bootstrap recorder and seed checks, catalog evaluation, the runner's own rules, and local updater logic. It is development feedback, **not release evidence**: no real systemd, engine, reboot, version-to-version upgrade or large catalog. Every other `scenarios/*.sh`, including new ones, defaults to slow. `eval`, `lock` and consumer scripts are separate. `consumer-upgrade` moves a small consumer with owner overrides from the [previous release](../../nix/tests/fixtures/previous-release.json) to this checkout and back; advance that pin after each release. `native-examples` exercises the template, first-lock metadata and local package. `native-releases` uses real discovery and profile admission, including cold Socket Firewall for npm, then builds and replays each selected executable offline; inspect its per-tool JSON and any `REAL REFUSAL` lines. `tools-upstream` uses synthetic payloads.

| Change under `nix/` | First check | Escalate to |
|---|---|---|
| `helper/commands/repos.ts`, `seeds.ts` | `workspace-git` or `workspace-seeds` | `'workspace-*'` for shared behavior |
| `modules/*` options | `eval`, then `foundation-diagnostics` or `workspace-diagnostics` | affected activation scenario; `integration-all` for shared defaults |
| `policy/`, `helper/commands/policy.ts` | `admission-evaluation` | `admission-selected`, `admission-stage`, `native-releases`, `tools-policy`, `update-admission` |
| `helper/update-*.ts`, `modules/update` | `update-discovery`, `update-lock`, `update-input` | `update-transaction`, `update-manager` for switching or recovery |
| Scheduled tool recipes, locks and reporting | `tools-selection`, `update-channels`, `update-combined` (mixed profile evaluation and simulated discovery) | `update-aws`, `update-automatic`, `update-wrangler` for acquisition and offline builds; `update-scheduled-tools` for activation and rollback |
| `modules/systemd`, helper up/down/check | `lifecycle-jobs` for jobs, `foundation-runtime` for readiness | `lifecycle-manager`, `lifecycle-reboot`, `services-engine-guest` for engine changes |
| `bootstrap/` | `bootstrap-recorder`, `bootstrap-seed` | `nix/bootstrap/test-container` for administrator lifecycle; queue `bootstrap-build` for full seed |
| `modules/desktop` API | `windows-desktop-api` | `windows-desktop` for service wiring |
| `tests/run.sh`, `lib.sh`, boot or shared fixtures | valid and invalid plans, `fast` | review all consumers; exercise affected serial and parallel paths |

Choose how much to run from the [test guide](../../nix/tests/AGENTS.md#which-command). The final cold `all` below covers the slow and nightly tiers without a duplicate run. Queue guests, large builds and the legacy suite one at a time across workers. Use a disk-backed `TMPDIR` with room for staging.

The runner builds the test tools once per invocation, then gives each scenario a fresh container, home, source copy and export directory. Group selectors in one invocation. Keep the same store name after a successful run for warm checks (a passing `--cold` run needs `--keep-store` for that). The first prepare initializes store ownership; subsequent prepares rebuild the locked boot target as its owner without recursively changing ownership. `tools-catalog` roots its latest realization in that volume and exports `catalog-cache.json`: activation closure paths present before the build vs newly realized (built or substituted), and build seconds. Admission, activation, executable probes and Rust compilation still run on a complete hit. The runner checks the volume's Office label and reserves the Docker name `$NIX_OFFICE_STORE-run` for the whole run. Never mount or garbage-collect that store elsewhere during a run.

`--jobs 1` is the default. With `--jobs 2` to `4`, reviewed scenarios run first in a shared pool and the rest follow one at a time. Pool workers share Nix builds but have private temporary roots, per-user profiles and automatic GC links. Each gets at most 3 GiB and an equal share of the CPUs, up to four. Another worker starts only with 4 GiB of memory available, so a busy machine runs fewer.

A failure stops new work after the running scenarios finish, lists the rest as `not run` and returns nonzero. `--keep-going` runs everything, lists the failures and still returns nonzero; a failed `prepare` stops either way. Artifacts are beside that run’s logs (`$NIX_OFFICE_OUT` first, then its run ID subdirectory). For a batch of consumer scripts, each `extra:NAME` gets its own log and export subdirectory to avoid collisions.

On local Docker (Unix socket), the four QEMU scenarios below automatically request read/write access to the Docker host’s `/dev/kvm`. Use a trusted disposable setup or pass `--tcg` to keep the device out of the containers. The runner checks Docker device mapping and starts a paused QEMU probe as the test user. Logs report `VM accel: kvm` or `VM accel: tcg` with a reason. Non-local endpoints default to emulation. Pass `--kvm` to require KVM and fail if unavailable. Both manager guests use fresh VMs, private writable overlays, loopback only, and the same admission and systemd checks. Logs separate setup, generation builds and guest milestones.

Only for an explicit pair on a local Docker host with spare capacity, use `NIX_OFFICE_PEER_STORE=nix-office-second nix/tests/run.sh --jobs 2 lifecycle-manager update-manager` after preflight. It requires a second idle, labelled, previously prepared store, reserved independently. Both stores are prepared serially; each VM sees only its own store, even during GC. Each container gets at most three CPUs and 6 GiB with no additional swap. The runner requires 14 GiB available RAM, 2 GiB free swap and Docker with at least 16 GiB and six CPUs; without headroom or a usable peer it runs serially. Keep other heavy workloads off this machine. Failed checks still fail the run.

Only scenarios listed in `independent()` in `run.sh` share the pool. These run alone:

- `lifecycle-manager`, `lifecycle-reboot`, `services-engine-guest`, `update-manager` (QEMU/systemd) and `update-transaction` (store deletion and GC).
- `windows-desktop`, `tools-catalog` and `admission-aws` (scan the store or depend on what it already holds).
- `agent-reload`, `agent-runtime`, `services-plugins`, `services-tools` and `workspace-parallel` (deadlines under 20 seconds against real servers).
- `admission-screen` and `native-releases` (live publishers), `integration-all`, `tools-compat-full` and `windows-baku` (large closures). `integration-all` activates an empty profile and an all-module fixture without external authentication.
- `lock`, external consumers and any scenario not on the list, including new ones. Add one only after reading it: no GC, store-wide scan, shared path or tight deadline.

**Disk space.** Stores are large. A passing `--cold` run removes the store it created; `--keep-store` keeps it, and a failed run keeps it and prints the command to remove it. Stores that existed before the run are never removed. Before using a store, the runner requires 60 GB free on `/mnt/c` if it exists (under WSL, Docker's disk file grows there), otherwise on `/`; `NIX_OFFICE_MIN_FREE_GB` changes the limit.

`nix/tests/clean-stores.sh` lists leftover stores and `--delete` removes them. It only takes volumes carrying the runner's labels, used by no container, reserved by no run and unused for 3 days (`--days N`). The runner records last use in `~/.local/state/office/test-stores`; without a record the creation date counts, so a checkout whose runner predates the record looks idle from the day it created its store.

### Saved GitHub responses

GitHub allows 60 anonymous API requests an hour. In each scenario container, [the harness](../../nix/tests/container/github.mjs) answers `api.github.com` with a certificate it makes there, saves successful GET responses on the store for a day and replays them to every scenario, so the code under test is unchanged and unaware. Errors and rate limits are never saved; downloads and every other host stay live. A replay can show a scenario a release list up to a day old, and hash, age and publication checks still run on it. A new store, so also `--cold`, starts empty.

Each request logs a `github: fetched` or `github: saved` line. A run that hits the limit ends with `GITHUB API LIMIT REACHED` and the retry time. `native-github` always asks GitHub (one request) to prove the live service and response format. `update-input`, `update-automatic` and the `update-manager` guest simulate GitHub themselves, and `apply` has no network. To start over, use a new store.

**Reuse evidence.** `runs.jsonl` records the commit, dirty flag, selected names, initial store kind, total milliseconds and each attempted step's status, milliseconds and log path. Builders and reviewers run focused checks. Reuse a clean result when `git diff --stat <evidence-commit>..HEAD -- <paths>` shows no relevant changes, including the scenario, harness, locks, shared modules and fixtures. Check local and consumer inputs too; a dirty flag alone cannot identify them. Cite the run and paths checked.

**Cold evidence.** For acquisition from scratch, select the policy scenario first with `--cold` and a new store. Docker seeds only the pinned image; an existing volume is refused. Warm results cannot establish acquisition behavior. Reserve one full `nix/tests/run.sh --jobs 4 --keep-going --cold all` with a fresh volume for the final integrated revision, including policy, guest and end-to-end checks. An eligible existing run counts.

For a consumer outside this checkout, put `smoke.sh` beside its `flake.nix`. Supply an **absolute**, curated directory without secrets, dependency trees or personal files. The extra tree is copied in full except `.git`, including ignored files, and mounted read-only at `/extra`; the same private-name refusal as the collection applies. The script runs as the test user with the normal scenario functions. For example, for a consumer with an `office` input and `personal` configuration:

```sh
# smoke.sh
cp -R "$NIX_OFFICE_EXTRA" "$HOME/consumer"
cd "$HOME/consumer"
chmod -R u+w .
git init -q
commit consumer
nix flake lock --override-input office "$OFFICE"
git add flake.lock
build personal
pass "consumer builds against staged Office"
```

```sh
NIX_OFFICE_EXTRA="$(realpath ../consumer)" nix/tests/run.sh extra:smoke
```
