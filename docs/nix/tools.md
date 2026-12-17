# Tools, policy and interactive Zsh

Add this to the template's `office.nix`, inside the existing module:

```nix
office.catalog = [ "jq" "ripgrep" "zig" "zig-0_15" ];
office.tools.jq.hold = "1.8.2";
office.shell.enable = true;
office.typescript-lint.enable = true;
office.commit-hooks.enable = true;
office.secret-scanning.enable = true;
office.policy.ages.typescript-lint = 96;
```

Build and switch as in [Start with no agents](README.md). Run `office check`,
`office policy check`, `jq --version` and `typescript-lint path/to/file.ts`.
**Policy check exits nonzero even with eligible dates**: these acquisition
paths lack Socket Firewall coverage. Do not use this setup in place of a
screened machine yet.

## Select and update tools

`office.catalog` replaces machine-wide mise selections. The [catalog](../../nix/modules/tools/catalog.nix)
is opt-in. Use the following keys, dropping old `aqua:`, `github:`, `npm:`,
`pipx:` and `cargo:` qualifiers. The executable matches the key unless shown:

| Source | Keys (executables) |
|---|---|
| Locked nixpkgs | node (node, npm), bun, pnpm, python (python3), uv, go, ripgrep (rg), jq, fd, sqlite (sqlite3), usage, yt-dlp, gdu |
| Locked nixpkgs | zig, zig-0_15 (zig-0.15), terraform (Business Source License), terragrunt, kind, kubeconform, helm, flux2 (flux), k9s, shfmt, oxfmt, tflint, yamllint, ghui, glow, imagemagick (magick), ffmpeg (ffmpeg, ffprobe), git-filter-repo, wrangler, shadcn |
| Locked nixpkgs | sops, age (age, age-keygen), gh, bat, actionlint, shellcheck, zizmor, gitleaks, zstd, pre-commit |
| [Upstream assets](../../nix/modules/tools/releases.nix) | xurl, act, cargo-xwin, pup, agent-browser, twg, aws-cli (aws), aws-sam-cli (sam) |
| [Rust components](../../nix/pkgs/rust-windows.nix) | rust (rustc, cargo, rustfmt, cargo-clippy; includes Linux and x86_64-pc-windows-msvc std, no rustup updater) |
| [Crates](../../nix/modules/tools/cargo.nix) | terminal-control (termctrl, private Zig 0.15.2 build dependency), cargo-fframes |
| [npm assets](../../nix/modules/tools/npm.nix) | oxlint, tsrs (tsrs-lint), aws-cdk (cdk) |
| [npm lock files](../../nix/modules/tools/locked.nix) | opencode-drive, openwiki (only better-sqlite3 rebuilt explicitly) |

`office.tools.<id>.package` selects a different derivation. Specify
`hold = "exact-version";` to reject any drift, including an input update.
Setting a hold does not fetch that release. Nixpkgs versions may differ from
former pins. A module needing just `jq` declares
`office.tools.jq = { bins = [ "jq" ]; floors.my-module = "1.7"; };`.
Every enabled consumer contributes a floor. For catalog entries that are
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

## Policy boundaries

`office policy check` audits the activated generation. Pass `inputs` to
`mkOffice` as the template does. Missing consumer lock data, missing input
timestamps and too-recent dates are errors. The default and minimum are 72
hours; raise `office.policy.minimumReleaseAgeHours` or add stricter consumer
hours in `office.policy.ages`. Shared pins use the strictest floor consumer's
age, including holds. `lastModified` dates the locked input, not each package
it contains. Supply `passthru.provenance = { source = "upstream-release";
inherit version url releaseDate hash; };` for custom packages, with ISO UTC
timestamps. Report extra pins under `office.manifest.acquisitions.<id>`.
An audit after activation cannot prevent a download.

| Acquisition path | Screening and age limits |
|---|---|
| Flake Git, local inputs, archives | Unscreened; lock times only |
| Nix substitutes, store cache, nixpkgs builds | Unscreened; no per-artifact date proof |
| fetchurl, fetchgit, platform binaries, shell archives and Zig packages | Unscreened; declared release dates checked |
| Cargo and npm dependency fetches | Unscreened; direct pins and explicit native bindings dated, transitive lock integrity is not age evidence |
| Runtime downloads, system packages and external installers | Unscreened by this helper; require separate admission |

For source snapshots the date is the commit/archive time, rounded up where
only minute or day resolution is available. For mirrored Zig archives and the
AWS CLI zip it is the publisher's Last-Modified timestamp. These are not
independent attestations of first publication. Some CLIs (including pup and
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
never at startup. WSL uses `wslview` if available.

Set `office.shell.firewallExecutable` to the absolute path of a separately
approved `sfw` to route interactive npm, npx, pnpm, pip, pip3, uv, uvx and
cargo through it. The wrappers reassert precedence on directory changes and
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

- Policy-equivalent admission, transitive release dates and live firewall
  behavior. In an approved disposable profile run `office policy check` and
  `zsh -ic 'cd /tmp; whence -a npm; npm --version'`.
- Real Windows linking, WSL browser launch and interactive prompt rendering:
  `cargo xwin build --target x86_64-pc-windows-msvc` in a test project,
  `zsh -ic 'wslview https://example.org'`, then `zsh -i`.
- Run `NIX_OFFICE_STORE=nix-office-tools nix/tests/run.sh tools-catalog`
  to build the full catalog and exercise executables. A catalog listing alone
  proves neither that every build succeeds nor equality with previous pins.

`terminal-control` 1.2.1 uses the pinned crate and Ghostty sources in `nix/modules/tools/cargo.nix`. Its PTY driver tests race at default concurrency; the check phase sets `RUST_TEST_THREADS=1` and runs the full upstream suite.
