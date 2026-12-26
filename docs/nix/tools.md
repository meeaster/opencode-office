# Tools, policy and interactive Zsh

Add this to the template's `office.nix`, inside the existing module:

```nix
office.catalog = [ "jq" "ripgrep" "zig" ];
office.tools.jq.hold = "1.8.2";
office.shell.enable = true;
office.typescript-lint.enable = true;
office.commit-hooks.enable = true;
office.secret-scanning.enable = true;
office.policy.ages.typescript-lint = 96;
```

Build and switch as in [Start with no agents](README.md). Run `office check`,
`office policy check`, `jq --version` and `typescript-lint path/to/file.ts`.
Resolve acquisition failures before building. An eligible publication
date alone does not establish Socket Firewall coverage.

## Blood and Bloodshot

Set `office.blood.enable = true;` for Blood 0.0.23 on Linux x86-64-v3.
`blood` and `blood-0.0.23` select the same compiler and standard library.
The matching source snapshot provides `pkg/` and the upstream `blood` skill.

Set `office.bloodshot.enable = true;` for Bloodshot 0.1.1, including Blood,
the viewer CLI and the [film skill](https://github.com/anomalyco/bloodshot/tree/v0.1.1/skills/bloodshot).
Enabled agents receive both skills. Enable `office.skills.enable` for standalone links.

```sh
blood --version
bloodshot --version
bloodshot-new my-film
cd my-film
skills/bloodshot/scripts/shot cue f90 --fps 60 --deg 180 --taps 8 --step 18
BLOODSHOT_GPU_INFO=1 bloodshot-run celadon --stills target/picks --at f56,f57,f58 --size 1920x1080
```

`bloodshot-new` creates a writable workspace with matching packages and refuses
an existing path. From the project root, `bloodshot-run` builds changed film
sources with Office's Clang, wgpu-native and media libraries. Batch frames
in one process to reuse the GPU setup. Disabling leaves your projects intact.

On WSL2 with Mesa Dozen, set `office.bloodshot.wslGpu = true;` before
creating the workspace. This opts new film builds into experimental Vulkan
adapters. Existing projects and the stock `bloodshot demo` binary keep their
original renderer. The launcher selects the host's `dzn_icd.json` when
`/dev/dxg` is available. Check for a hardware adapter and `trace: wgpu` in
the log. For software rendering on Ubuntu, set `BLOODSHOT_TRACE=cpu` and
`VK_DRIVER_FILES=/usr/share/vulkan/icd.d/lvp_icd.json` for that command.

Upgrade the pins together through Office. Admission checks the GitHub
release assets and source revision. Nix checks hashes and verifies the viewer's
Ed25519 signature before extraction. `office.tools.blood.minAgeHours` and
`office.tools.bloodshot.minAgeHours` apply to the primary releases. Source
archives retain the [dependency wait](acquisition.md) by default.

To admit the reviewed binaries and matching sources immediately, first apply
`office.blood.zeroDay = true;` and `office.bloodshot.zeroDay = true;` with
the tools disabled. Then enable Bloodshot. Each switch is independent:
Bloodshot needs Blood, so set both when both are new. A changed URL requires
the controller to adopt the new pair before the shorter wait applies.

## Select and update tools

`office.catalog` replaces machine-wide mise selections. The [catalog](../../nix/modules/tools/catalog.nix)
is opt-in. Use the following keys, dropping old `aqua:`, `github:`, `npm:`,
`pipx:` and `cargo:` qualifiers. The executable matches the key unless shown:

| Source | Keys (executables) |
|---|---|
| Locked nixpkgs | node (node, npm), bun, pnpm, python (python3), uv (uv, uvx), go, ripgrep (rg), jq, fd, sqlite (sqlite3), usage, yt-dlp, gdu |
| Locked nixpkgs | zig, terraform (Business Source License), terragrunt, kind, kubeconform, helm, flux2 (flux), k9s, shfmt, oxfmt, tflint, yamllint, ghui, glow, imagemagick (magick), ffmpeg (ffmpeg, ffprobe), git-filter-repo, wrangler, shadcn |
| Locked nixpkgs | sops, age (age, age-keygen), gh, bat, actionlint, shellcheck, zizmor, gitleaks, zstd, pre-commit |
| [Upstream assets](../../nix/modules/tools/releases.nix) | xurl, act, cargo-xwin, pup, agent-browser, aws-cli (aws), aws-sam-cli (sam) |
| [Rust components](../../nix/pkgs/rust-windows.nix) | rust (rustc, cargo, rustfmt, cargo-clippy; includes Linux and x86_64-pc-windows-msvc std, no rustup updater) |
| [Crates](../../nix/modules/tools/cargo.nix) | cargo-fframes |
| [npm assets](../../nix/modules/tools/npm.nix) | oxlint, tsrs (tsrs-lint), twg, aws-cdk (cdk) |
| [npm lock files](../../nix/modules/tools/locked.nix) | opencode-drive |

TWG uses the screened `@atlassian/twg-cli-linux-x64` npm archive and checks
the extracted binary against the publisher’s SHA-256. The AWS CLI ZIP requires [signature verification and release age evidence](acquisition.md#aws-cli-zip); locked nixpkgs falls below the 2.40.4 minimum.

`office.tools.<id>.package` selects a different derivation. A custom package
without explicit provenance appears as `configured` in the manifest, admission
and status. Admission records it without a stock claim and does not inspect
its package closure. Specify
`hold = "exact-version";` to reject any drift, including an input update.
Setting a hold does not fetch that release. Nixpkgs versions may differ from
former pins. A module needing just `jq` declares
`office.tools.jq = { bins = [ "jq" ]; floors.my-module = "1.7"; };`.
Every enabled consumer contributes a floor. Numeric prerelease identifiers
sort numerically, text identifiers lexically, and a prerelease is below
the corresponding stable release (for example, `rc.2 < rc.10 < stable`).
Build metadata does not change this ordering. For catalog entries that are
not same-name nixpkgs attributes, use the matching derivation from the catalog
as `lib.mkDefault` on the package. For example, a module taking `inputs`,
`pkgs` and `lib` can select the non-default version like this:

```nix
office.tools.act = {
  package = lib.mkDefault
    (import (inputs.office + "/nix/modules/tools/catalog.nix") { inherit pkgs; }).act.package;
  bins = [ "act" ];
  floors.ci = "0.2.99";
};
```

Use private dependencies directly in derivations. Build checks each requested bin.
The last shared consumer's
withdrawal removes it from the profile; previous generations can still root it.
Remove obsolete holds too.

### Track a publisher release

For the original [native recipes](../../nix/modules/tools/recipes) below,
Office uses the locked nixpkgs package when it meets every consumer floor.
If it falls short, Office requires a matching upstream lock. That includes OpenCode on
the current input (2.3.0, below the 2.5.0 minimum). An explicit
`source = "nixpkgs";` rejects an insufficient package instead. To keep
tracking a publisher even if stock catches up, choose `upstream`:

```nix
office.catalog = [ "uv" "pnpm" "jq" ];
office.toolsLock = ./tools.lock.json;
office.tools.uv.source = "upstream"; # latest eligible on update
office.tools.pnpm = { source = "upstream"; hold = "12.29.0"; };
```

Generate the [first lock](updates.md#first-lock-or-changed-selection) with
`office update --lock` from the reviewed profile's selection metadata.
Commit the generated file beside `flake.lock`. A hold requires the exact
version even during an update; remove it to resume tracking. Remove the
catalog entry and its overrides to withdraw a tool no other module needs.
`home.packages` remains available for ordinary Home Manager packages.

| `office.tools` key | Enable with | Upstream input on `x86_64-linux` |
|---|---|---|
| `uv` | catalog | GitHub musl archive, including `uvx` |
| `pnpm` | catalog | GitHub glibc archive, binary only; its `dist/` folder isn't installed |
| `ghui` | catalog | GitHub archive; select `gh` for GitHub access |
| `terragrunt` | catalog | GitHub bare executable |
| `codex` | `office.codex.enable` | GitHub standalone musl executable, not additional helpers |
| `claude` | `office.claude.enable` and `provision` with explicit `acceptLicense` | defaults to the upstream GitHub glibc archive, lock key `claude-code`, command `claude` |
| `opencode` | `office.opencode.enable` | GitHub Linux archive |

### Opt in to scheduled tool updates

The following additional recipes require an explicit `source = "upstream"`.
Leaving the override out preserves the module's existing package, including a
fixed release or locked nixpkgs. A recipe supplies a candidate for an enabled
tool; it never enables a module, changes its permissions or accepts a license.

| Channel on `x86_64-linux` | Tool keys |
|---|---|
| GitHub releases | `actionlint`, `age`, `bat`, `bun`, `direnv`, `fd`, `flux2`, `gdu`, `gh`, `gitleaks`, `imagemagick`, `jq`, `kubeconform`, `oxfmt`, `pre-commit`, `ripgrep`, `shellcheck`, `shfmt`, `sops`, `tflint`, `yamllint`, `yt-dlp`, `zizmor`, `zstd` |
| GitHub releases with packaged defaults | `act`, `agent-browser`, `agent-desktop-windows`, `aws-sam-cli`, `baku`, `cargo-xwin`, `pup` |
| Publisher distribution | `go`, `helm`, `node` (includes npm), `python` (CPython 3.15 patch releases), `terraform` (select in `office.catalog` to consent to its license) |
| [Signed AWS CLI ZIPs](acquisition.md#aws-cli-zip) | `aws-cli` |
| Coordinated Rust distribution | `rust` including both standard library targets, Cargo, rustfmt and Clippy |
| Stable relay channel | `browse` (only the currently advertised version) |
| Screened npm | `aws-cdk`, `oxlint`, `tsrs`, `twg`, `wrangler` |
| Screened Cargo | `cargo-fframes` with the reviewed dependency set |

Keep the corresponding modules enabled for Agent Desktop, the browser tools
and Baku. Review their [platform checks](windows.md) before enabling a timer.
The Baku style pack, optional ROCm libraries and desktop workspace dependencies
stay separately pinned. For packaged and upstream tools,
`office.tools.<id>.provenance.dependencies` and the manifest list these
companions once. Each requires independent approval and age evidence.
For `direnv` use the selected package for any
`programs.direnv.package` too. Remove a custom `package` override before
selecting upstream. Desktop and repository hooks use the exposed executables.

For these three features, both packaged and upstream selections put the
runtime in `office.tools.<id>.package`:
Baku's library paths and optional HIP settings, Agent Browser's Chrome
selection, or Agent Desktop's digest check and WSL launcher. An existing
`exposed` wrapper can exec that package's `bin/ba`, `bin/agent-browser` or
`bin/agent-desktop` unchanged. The profile, applied record, module checks
and MCP commands use the exposed executable. Baku's skill still comes from
the package.

Forward `"$@"` and the exit status, and keep MCP stdout clear. Referencing
the same tool's `exposed` or `executables` inside its wrapper would recurse.
Office checks the declared executables exist; it cannot prove that arbitrary
wrapper code delegates to the selected package. Review those calls and test
the resulting profile, including the [host checks](windows.md). Claude and
OpenCode supply their own launchers; keep those in place.

The Office helper and updater continue to use their own locked `gh` for
metadata and authentication even when the interactive CLI tracks upstream.

For example, to keep an existing `jq` wrapper and share `direnv` with Home
Manager, use one package for each tool. Include `config` and `pkgs` in your
module arguments:

```nix
office.catalog = [ "jq" ];
office.tools.jq = {
  source = "upstream";
  exposed = pkgs.writeShellScriptBin "jq" ''
    export NO_COLOR=1
    exec ${config.office.tools.jq.package}/bin/jq "$@"
  '';
};
office.tools.direnv = {
  source = "upstream";
  bins = [ "direnv" ];
  floors.shell = "0";
};
programs.direnv = { enable = true; package = config.office.tools.direnv.package; };
```

`sqlite`, `ffmpeg`, `git-filter-repo` and `nix-direnv` have no upstream recipe.
They can follow an [automatic nixpkgs input](updates.md#automatic-nixpkgs-input).

For Wrangler on x86_64 Linux, first enable `office.policy.screening = true;`
in the trusted controller. Then select the recipe and generate the lock:

```nix
office.catalog = [ "wrangler" ];
office.toolsLock = ./tools.lock.json;
office.tools.wrangler.source = "upstream";
# Optional exact hold: office.tools.wrangler.hold = "4.176.0";
```

The default remains nixpkgs. A hold preserves the existing dependency
versions during scheduled updates. A change to the locked graph at the
same Wrangler version blocks scheduled discovery until the reviewed
profile and working lock agree. Regenerating the entire lock with
`office update --lock` resolves those versions afresh. The upstream wrapper
disables metrics and the update banner. Installation tests the native
bindings and bundles a Worker with `wrangler deploy --dry-run` offline.
See [acquisition](acquisition.md) for graph constraints.

These cases still need a separate review or delivery path:

| Tool | Why it stays on its existing package |
|---|---|
| `shadcn` | Requires a complete, reviewed and screened npm dependency lock. |

Keep external Cua Driver installs owner-managed. The Windows release line
uses prerelease tags and offers several ZIP variants. A reviewed channel
would need a prerelease policy, exact archive digest and upload time, a
validated file list including the UIA and cursor executables, SDK DLL and
Node runtime, and a Windows launch and rollback check. The Agent Desktop
recipe handles a different archive and executable.

The agent modules keep their own launch settings and service ownership.
Enabling Claude without provisioning continues to use an owner-installed
command. A lock entry alone never enables a tool. For a local derivation
use `office.tools.uv.package = pkgs.callPackage ./packages/uv {};` instead
of `source = "upstream";`. Provide both `uv` and `uvx`, a version and any
required [external provenance](#policy-boundaries). Review and admit changes
to that code separately.

The [builder](../../nix/lib/tool.nix) checks the host entry, publisher URL
and integrity format without network discovery. `office policy admit
.#personal --json` must verify and stage the exact bytes before building;
the lock's publication time alone does not prove eligibility. A missing
store input fails rather than triggering a fetch. Re-run admission after
garbage collection. The builder installs the declared binaries and checks
startup against the selected version. Version probes read stdout and match
the full version field, including publisher-specific formats such as
`jq-1.8.2` and Helm's Git build suffix. A successful build does not prove
authentication, a working service or malware screening.

Replace `office bump`, `pin`, `upgrade-tools` and mise postinstalls by
reviewing pins, source URLs, dates, hashes, locks and the generation build.
For the applied version and executable outside a shell:

```sh
record="$HOME/.local/share/office/current.json"
jq '.tools.jq' "$record"
"$(jq -er '.tools.jq.bins.jq' "$record")" --version
```

Read the active record at invocation. Do not fall back to PATH on failure.
Use a trusted project `nix develop` for local overrides; they affect commands
in that shell, not consumers using the record. No mise activation, updater,
auto-install, proxy bypass, or package-manager selection is required to
install tools. Use `home.sessionVariables` for public settings such as
`IMPECCABLE_NO_TELEMETRY = "1"; IMPECCABLE_NO_UPDATE_CHECK = "1";` and set
them explicitly in services that do not load a login environment.

### Reproduce the comparison

**35 machine tools are required.** Rust can qualify through its six exact
[distribution manifest entries](acquisition.md#what-the-clocks-prove). AWS CLI
is a separate provider requirement, outside those 35. See [AWS CLI ZIP](acquisition.md#aws-cli-zip)
for signature publication evidence and the separate `update-aws` test.
The compatibility harness labels the exact files it realizes
under simulated age or authority; no such pass admits the collection.

The [baseline](../../nix/modules/tools/baselines.nix) is comparison metadata,
never a hold, a minimum or an acquisition exception. It covers 35 required tools from a legacy baseline of 37.
`terminal-control` (`termctrl`) and `openwiki` are intentional removals, listed in
`tool-map.json` under `intentionalRemovals`. Nixpkgs is the default. To see the actual
difference at the reviewed lock, use a dedicated test store and output
directory as in [the integration harness](README.md#integration-harness):

```sh
nix/tests/run.sh tools-compat-map tools-compat-floors tools-compat-refusal tools-compat-full
jq -r '.tools | to_entries[] | .key as $tool | .value as $row |
  $row.variants[] | [$tool,.baseline,.shipped,.source,
  (.executables|join(",")),.difference,(.consumers|join(",")),$row.verdict] |
  @tsv' "$NIX_OFFICE_OUT/compat-35.json"
```

`tool-map.json` comes from evaluation alone: `unrun` for each row, plus a
separate `floors` object for the 22 package-tool minima. `compat-35.json`
joins the offline results with that evaluation, checking the activated
versions, provenance source, executable names and absence of exact holds.
The compatibility fixtures use simulated observations for unsupported direct
releases and need admitted npm and Cargo inputs. A `fixture-pass` covers the behavior in
[the machine cases](../../nix/modules/tools/machine.bash) and
[npm](../../nix/modules/tools/npm.bash), not all commands or
consumer projects. Internet sockets are denied during the cases. Acquisition
and building the environment are separate steps.

At this lock, 12 rows match, 22 are older and ImageMagick has a newer
release revision. In particular, ripgrep 15 vs 16 is checked with JSON
matches and ignored/globbed file lists, gdu 5 vs 6 with a noninteractive
directory scan. Rust builds a Windows library with the MSVC standard
library. Zig builds an object. The full suite runs a local Effect with opencode-drive. The installed `ghui` UI
entry point runs in a PTY against a fixture `gh` (the nixpkgs launcher
would force its own GitHub client); `kind` and `xurl` generate completions;
`k9s` resolves its configuration. No cluster, deployment or account is
needed for these checks.

### Project selections

After admission, `nix develop --no-update-lock-file` in **this repository**
selects Bun 1.4.5 and pnpm 12.28.0, independently of the machine versions
1.4.4 and 12.9.0. [Project release pins](../../nix/modules/tools/project-pins.json)
record the release API publication time, asset URL and SHA-256. The build
compares those pins with `mise.toml` and checks the executables. Refresh
both together, then admit the exact assets before building. Without matching
`nix/policy/releases.json` records keyed by URL and approved source prefixes
in `nix/policy/sources.json`, the build refuses the archive. Direct asset
integrity and publication evidence do not screen the repository's npm tree.
Do not run online installs from an unprotected dev shell.

Nix does not activate mise's `self_update.auto`, `auto_install` or
`npm.package_manager = "pnpm"` settings. There is no implicit installation
when entering a directory, no mise self-update and no mise npm backend.
Projects own their toolchain choices. In particular the machine Rust
derivation is not rustup: another repository's `rust-toolchain.toml` does
not switch it. Use that repository's reviewed, admitted dev shell with
the requested channel, targets and components, or stop before building.
The same applies to vendored package-manager pins, Python constraints and
Terraform `required_version`. A passing fixture is not a project override.

## Policy boundaries

`office policy check` audits the activated generation. Pass `inputs` to
`mkOffice` as the template does. Require a consumer lock and independent
age evidence before acquisition. The default is 72 hours.
Set `office.tools.<name>.minAgeHours` for an [explicit primary-release override](acquisition.md)
(including `0` for no wait); change `office.policy.minimumReleaseAgeHours` or add stricter consumer
hours in `office.policy.ages`. Shared pins use the strictest floor consumer's
age, including holds. Git author/committer times and `lastModified` do
not establish publication age. Require independent evidence for the revision or wait the full age
from a trusted first observation. This includes Git content used as code.
Supply `passthru.provenance = { source = "upstream-release";
inherit version url releaseDate hash; };` for custom packages, with ISO UTC
timestamps. Declare every collection release and dependency in `nix/policy/releases.json`. Report extra pins under `office.manifest.acquisitions.<id>`.
An audit after activation cannot prevent a download.

A signed cache authenticates substitutes, not the publication dates or
malware screening of each transitive source. Fixed-output hashes verify
bytes; Office-owned npm and Cargo trees separately require Socket Firewall
admission and age evidence for every locked artifact. Do not use a source
snapshot timestamp as a substitute. Some CLIs (including pup and
sops) query version information even on a version probe.

## Shell, hooks and lint

`office.shell.enable` installs Zsh without changing the login shell. Add this
line manually or consent with `office.shell.editZshrc = true;` (export
`ZDOTDIR` during activation when applicable):

```zsh
[[ ! -r "$HOME/.local/share/office/init.zsh" ]] || source "$HOME/.local/share/office/init.zsh"
```

Consent appends once, preserving personal content. Disable and switch to
withdraw the initializer; the guarded line remains. Edit the `shell/p10k.zsh`
and `shell/interactive.zsh` seeds in the workspace. Set `office.shell.theme`
to `"disabled"` to omit Powerlevel10k, and `office.shell.plugins` to any
ordered unique subset of `[ "git" "zsh-autosuggestions" "zsh-bat"
"fast-syntax-highlighting" ]`. Only zsh-bat requests bat. Update by rebuilding,
never at startup. The theme supplies JetBrainsMono Nerd Font in the Linux
profile. Windows Terminal needs its own font installation and selection.
WSL uses `wslview` if available; locked nixpkgs removed archived `wslu`.

Interactive npm, npx, pnpm and cargo default to the pinned `sfw` 1.16.0 in
the generation. `office.shell.firewallExecutable` can name another approved
absolute path; absence or refusal fails closed. `null` disables wrapping. The wrappers block pip, pip3, uv and uvx except for version checks. The wrappers reassert precedence on directory changes and
set npm, pnpm, pip and uv age variables. This does not cover noninteractive
services, Nix itself, cached artifacts or every project shell.

`commit-hooks` installs a pre-commit dispatcher in a workspace Git root
with `.pre-commit-config.yaml`. Existing hooks and `core.hooksPath` are
preserved and diagnosed by `office check`. `secret-scanning` provides
gitleaks alone. Together they contribute an editable local hook config
with redaction and staged-file scanning, without cloning a hook repo.
Withdrawing the hook module removes the unmodified dispatcher, leaving
the editable configuration in place.
Keep existing configs and merge [the hook](../../nix/modules/secret-scanning/pre-commit.yaml)
yourself if needed. `typescript-lint` provides the CLI and agent skill using
the vendored preset, with type-aware checks for projects with a tsconfig
and node_modules. Add `--effect` for Effect projects.

## Not verified here

- The frozen repository install and its unit tests inside the development shell.
  They need a screened offline pnpm store. `nix/tests/run.sh tools-compat-project`
  checks only the exact Bun and pnpm versions.
- Cluster creation, interactive cluster access, real GitHub and X accounts,
  media downloads, live infrastructure and cloud deployment. The fixture
  commands above deliberately operate on local inputs only.
- Policy-equivalent admission, transitive release dates and live firewall
  behavior. In an approved disposable profile run `office policy check` and
  `zsh -ic 'cd /tmp; whence -a npm; npm --version'`.
- Real Windows linking, WSL browser launch and interactive prompt rendering:
  `cargo xwin build --target x86_64-pc-windows-msvc` in a test project,
  `zsh -ic 'wslview https://example.org'`, then `zsh -i`.
