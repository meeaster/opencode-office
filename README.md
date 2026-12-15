# opencode-office: the `office` tool

An office is a Git repository that configures a working environment for OpenCode and Claude Code. You select packages in `office.ts`. They can contribute tools, plugins, scheduled jobs, checkouts and services. Your repositories and scratch work live inside the office but stay out of its commits.

The **launcher** is the `office` executable on your PATH. It creates projects, installs dependencies and reads machine records. The **project** supplies its own CLI, SDK and packages through `@office/core`. Two offices can use the same launcher and different core commits.

## Quick start

Start on Linux with Git and an [installed launcher](#install). Offices that run Compose services also need Docker with Compose and Buildx, including for the optional Executor package selected by the starter. Office fetches mise and [Socket Firewall](https://github.com/SocketDev/sfw-free) (`sfw`) itself, and mise fetches everything else behind Socket Firewall: the first `office install` installs verified mise and sfw in `~/.local/share/office/host-tools` when they are missing (with `--install-deps`, or a yes in a terminal), then has mise install pnpm behind sfw, at the version the office's [`machine.mise.toml`](#tools) names. The starter manages OpenCode with systemd user services. Have a working user manager and follow [OpenCode on the host](#opencode-on-the-host) before setup. Setup can offer to install SOPS, age and gh.

```sh
office --version
office init ~/studio
cd ~/studio
# Review office.ts, package.json, pnpm-workspace.yaml and machine.mise.toml first.
office install --resolve --install-deps --office .
git status --short
# Inspect pnpm-lock.yaml and commit the starter and reviewed lock.
office typecheck
office pin
# Review and commit office.lock. Prepare the OpenCode password before setup.
office setup --install-deps --generate-age-key
office plan
office check
```

`init` needs an empty or absent directory. It initializes Git on `main` and copies the starter once. Its name defaults to the normalized folder name; use `--name studio` to choose one. The [starter](template/office/office.ts) selects `Standard` with a managed server at `http://127.0.0.1:49374`, then Executor, Knowledge, Browser, Commit Hooks and Secret Scanning. The starter's `@office/core` dependency follows `main`. **Check that the ref contains this typed distribution** or change it to a reviewed compatible commit before resolving. Building a launcher from a branch does not select that branch for a new project.

For a **trusted clone** with committed locks, restore the reviewed graph rather than resolving it again:

```sh
cd ~/studio
office install --install-deps --office .
office typecheck
office setup --install-deps
office check
```

`office pin` works without mise. Plan and project help validate tool requirements against the selected mise registry. If that version is already available, you can run `office plan` before setup. Otherwise `office setup --install-deps` authorizes installing verified mise and missing prerequisites. Without that flag, provide the exact mise version on PATH before setup. `office install` uses whatever mise the machine has and the office's sfw, and installs either only when it is missing, at `office.lock`'s pins (the launcher's own before `office pin`).

`office setup --office .` can also do the first frozen install and proceed directly to onboarding. On another machine, arrange access to the existing encrypted secrets first; a new age key alone cannot decrypt them. Review the resulting changes, including shared tool pins in `office.lock`, encrypted files and seed receipts. See [First run](#first-run).

## Configure an office

This is a complete smaller `office.ts`. To extend the starter instead, merge options into its existing `Standard` call and add selections in the same generator.

```ts
import { Effect } from "effect";
import { Office } from "@office/core";

export default Office.define(
  { name: "studio", git: { name: "Studio Bot", email: "bot@example.org" } },
  Effect.gen(function* () {
    const base = yield* Office.Standard({
      opencode: { server: { url: "http://127.0.0.1:49374" } },
      references: { entries: [{ name: "bun", url: "https://github.com/oven-sh/bun.git", ref: "main" }] },
    });
    yield* Office.Repos({ entries: [{ name: "notes", description: "Personal notes" }] });
    if (base.opencode.server) yield* Office.Executor();
  }),
);
```

`Repos` lists `repos/notes/` but leaves its creation to you without a URL. With a URL, full sync clones a missing working repo or fetches an existing one without switching branches. `References` manages read-only copies under `references/`. `office references list` shows current claims; `office references update` refreshes the synced list.

- `Office` exposes [all built-in factories](packages/index.ts) and `Office.Standard`. Importing the root loads all built-in declarations, but only yielded calls select packages. Individual imports such as `import { Repos } from "@office/core/repos"` still give you the same factory.
- `Office.define` takes the identity (`name`, optional `state` and `git`) and one selection Effect. Keep reusable values under `config/`. Do not put credentials in selection inputs.
- `yield*` each call. It selects a logical package once and returns its decoded settings, including defaults. Omitting the yield can fail evaluation. A package import alone selects nothing. For a reusable grouping use `Office.preset(name, functionReturningEffect)`.
- [Standard](packages/standard.ts) explicitly selects Tools, Mise Integration, OpenCode, Workspace (`office`), References, Seeds, Cron, Systemd and Secrets. Its option keys are `tools`, `opencode`, `references`, `cron` and `secrets`. Configure a member there instead of selecting it twice.
- No package is required by the host. Use `Office.define({ name: "notes" }, Effect.void)` for an empty office, or select individual packages and their dependencies. An empty office needs no machine consent, containers or user units. A requirement checks the final selection; it never adds a package.
- After editing, run `office typecheck`, `office plan`, then `office sync`. Use `office up` for service and schedule changes and `office check` for health. For new dependencies, [install first](#install-or-change-project-dependencies).

## Install

Install the launcher on PATH, for example at `~/.local/bin/office`. `office --version` reports its revision, Bun and supported launcher protocols. Use a build that supports the project's `officeLauncherProtocol` (currently `1`). If the release channel does not yet include that build, [build from source](#building-from-source).

Every commit to `main` publishes a pre-release named `0.1.0-<UTC date and time>` on the [releases page](https://github.com/meeaster/opencode-office/releases), for Linux x64; the newest ten are kept. Since they are all pre-releases, GitHub has no `releases/latest`. [`install.sh`](install.sh) chooses one and installs it as `~/.local/bin/office`:

```sh
curl -fsSL https://raw.githubusercontent.com/meeaster/opencode-office/main/install.sh | sh
office --version
```

Set `OFFICE_VERSION` on the `sh` side of the pipe for a specific published tag. Otherwise the script installs the newest release that publishes the Linux x64 executable and a `SHA256SUMS`, whatever its age, and prints which; `office update` is what applies a minimum age, to later updates. It checks the download against the release's `SHA256SUMS` and runs it once with `--version` before it replaces an existing `office`. It never uses sudo, and it never edits shell startup files: if `~/.local/bin` isn't on your PATH, it prints the line to add. It is safe to rerun.

To install a release by hand instead, take its name from the releases page:

```sh
release=REPLACE_WITH_RELEASE_TAG
curl -fsSLO https://github.com/meeaster/opencode-office/releases/download/$release/office-linux-x64
curl -fsSLO https://github.com/meeaster/opencode-office/releases/download/$release/SHA256SUMS
sha256sum -c --ignore-missing SHA256SUMS
mkdir -p ~/.local/bin && install -m 755 office-linux-x64 ~/.local/bin/office
office --version
```

### Updating

`office update` replaces the `office` you run with a newer release, from any folder:

```sh
office update --check                        # report the newest eligible release, change nothing
office update                                # install the newest eligible release (default age: 0d)
office update --minimum-release-age 7d       # or at least this old (hours, days or weeks)
office update --version "$release"           # set release to the exact published tag first
```

- It reads the releases page without a login and only considers releases that publish this machine's executable (`office-<platform>-<arch>`) and a `SHA256SUMS` for it. The age comes from the option, independently of project policy, because one executable serves every office. `--check` prints the command that installs what it found, including the age it used, and the `--version` command for exactly that release.
- Without `--version` it never installs an older release than the one it runs. A build from a checkout isn't a release: it compares against the release built from the same commit, and a build of an unreleased commit, or one with uncommitted changes, is left alone (`--version` replaces it deliberately). `--version` can also go back to an older release.
- It downloads beside the executable, checks the file against the release's `SHA256SUMS`, runs it once to confirm it reports the release's version and commit, and only then renames it over the old one. Any failure leaves the old executable as it was. When `office` is a symlink, it replaces the file the link points to. It needs write access to that folder and never uses sudo.
- `office` run from a checkout (`bin/office`) refuses: update the checkout instead.

Updating the launcher affects every office invoking that path, including timers. It does not advance any project's `@office/core`. If the installed core needs another protocol, use a compatible release or build the launcher from that revision, then run `office install --office .`.

### Adopting machine.mise.toml in an existing office

Nothing converts an office; in the office folder, follow the procedure for where it stands. Both need a launcher and an `@office/core` from a release that reads `machine.mise.toml` and installs Socket Firewall itself.

**From a release before `machine.mise.toml`** (the office has `machine.toml`, a `packageManager` line in `package.json`, and Socket Firewall at `sfw/sfw` in the machine folder):

1. Install the new launcher (`office update`).
2. Rename `machine.toml` to `machine.mise.toml` (`git mv` when it is committed), and under `[tools]` in it add `pnpm = "<version>"`, one exact version (the starter's is in [its copy](template/office/machine.mise.toml)).
3. In `package.json`, delete `"packageManager"`, and point `@office/core` at the release to adopt if its ref doesn't already reach it.
4. Delete `pnpm-lock.yaml`, whose leading document recorded pnpm and is refused even when resolving, then run `office install --resolve --install-deps --office .`: it installs Socket Firewall in `host-tools` at `office.lock`'s pin, then has mise install pnpm behind it, and writes the lock anew. Review it as for a new project.
5. `office sync`: it removes the old `sfw/sfw` from the machine folder and points the office's link in mise's global conf.d at `machine.mise.toml`.
6. `office up`, then `office check`. Commit the changed files. If an OpenCode server was started outside the office's unit meanwhile, `office up` refuses until it is stopped or `office up --upgrade` takes over.

`office.ts`, `office.lock` and the files outside the office keep their shapes.

**From the release that put Socket Firewall in `machine.mise.toml`** (it has a `"github:SocketDev/sfw-free"` line there, no `sfw:` block in `office.lock`, no `sfw` in `Standard`'s `tools`, and `host-tools/bin/sfw` is a link into mise's installs):

1. Install the new launcher (`office update`), point `@office/core` in `package.json` at the release to adopt if its ref doesn't already reach it, and run `office install --resolve --office .`. It runs pnpm behind the linked sfw, which is still there.
2. Delete the `"github:SocketDev/sfw-free"` line from `machine.mise.toml`, unless you want mise to keep a copy of its own: office no longer reads it. `Standard`'s `tools` takes `sfw` again (see "Versions"); the default, on and tracking releases, needs no entry.
3. `office pin` refuses an `office.lock` without an `sfw:` block, so add one at the version and linux-x64 SHA-256 the launcher ships with, then run `office pin`, which completes it:

   ```sh
   printf 'sfw:\n  version: 1.16.1\n  digest: sha256:302353af088475ef0aa85afaffe67ef42bd564c437208c92c6a753bc3c4c901d\n' >> office.lock
   office pin
   ```

4. Edit two files outside the office, both read strictly. In the private applied record, `$XDG_STATE_HOME/office/applied/<sha256 of the office's real path>.json`, move `office.socketFirewall` to `office.tools.socketFirewall` and add `office.tools.runtimes.sfw` with the office's age; in the state folder's `applied.json` (`~/.local/share/office/<name>/applied.json` unless `office.ts` sets `state`), add `pins.sfw` from `office.lock`'s new block. With jq, from the office folder:

   ```sh
   record="${XDG_STATE_HOME:-$HOME/.local/state}/office/applied/$(printf %s "$(pwd -P)" | sha256sum | cut -d' ' -f1).json"
   jq '.office.tools.socketFirewall = .office.socketFirewall | .office.tools.runtimes.sfw = { minimumReleaseAge: .office.tools.minimumReleaseAge } | del(.office.socketFirewall)' "$record" > "$record.new" && chmod 600 "$record.new" && mv "$record.new" "$record"
   sfw() { awk -v key="$1:" '/^[^ #]/ { s = ($1 == "sfw:") } s && $1 == key { print $2 }' office.lock; }
   pins=<state folder>/applied.json
   jq --arg v "$(sfw version)" --arg d "$(sfw digest)" --arg p "$(sfw policy)" --arg lx "$(sfw linux-x64)" --arg la "$(sfw linux-arm64)" --arg dx "$(sfw darwin-x64)" --arg da "$(sfw darwin-arm64)" \
     '.pins.sfw = { version: $v, digest: $d, policy: $p, platforms: { "linux-x64": $lx, "linux-arm64": $la, "darwin-x64": $dx, "darwin-arm64": $da } }' "$pins" > "$pins.new" && mv "$pins.new" "$pins"
   ```

5. Delete the link `~/.local/share/office/host-tools/bin/sfw` (under `$XDG_DATA_HOME` when set), so office installs its own verified copy in its place.
6. `office sync`, `office up`, which installs Socket Firewall at the pin, then `office check`. Commit the changed files.

To go back after either procedure, save copies before you start of the files you change, the two records outside the office and the old launcher, and put them back in place. The new release's `office sync` rewrote some of the office's delivered packages, which the old record doesn't describe, so the old release's `office sync` stops with `.office/packages/<name> is unowned or changed since sync; move it aside`. Move aside each `.office/packages/<name>` folder changed since you started, then run `office install --office .`, `office sync`, `office up` and `office check` with the old launcher.

### Building from source

To build it from this checkout, use the versions in `mise.toml` (Bun 1.4.5 and pnpm 12.28.0):

```sh
mise install
pnpm install
pnpm run install-office   # builds target/office and installs it as ~/.local/bin/office
```

Before your first commit, install the gitleaks hook once per clone; it blocks commits that contain secrets:

```sh
pre-commit install
```

For a checkout build, `bin/office` and `bun src/build.ts` use the same typed launcher entry. The latter writes `target/office`; `bun src/build.ts --install` also installs it. Both launchers run the project's installed `@office/core/cli`, not the CLI source next to the launcher. To try a committed distribution before it lands on `main`, set the starter's dependency to `git+file:///absolute/path/to/opencode-office#<full-commit>` before first resolution. Git will not include uncommitted edits. Use a repository URL reachable from other machines before sharing the project.

`pnpm run typecheck` checks the CLI and package definitions against Office’s Effect and the plugins against OpenCode’s. Shared modules are checked twice, with Effect diagnostics in both programs (a dropped Effect fails the check). `pnpm test` runs the unit tests (with an executable it builds once for their workers), `pnpm test:e2e` the end-to-end tests (`*.e2e.test.ts`, which run a compiled executable), and `pnpm test:all` both (launcher behavior tests also use host `jq`, and the secrets tests host SOPS and age). Full runs save file durations in `target/test-timings.json` so subsequent unit and full runs start the slowest files first. For individual files use `./bin/test ./src/features/machine/test/machine.test.ts` from the checkout root. The runner starts Bun with a temporary home, an offline fixture mise and isolated service addresses, and gives each test file a module registry and machine state of its own.

The runner puts temporary projects and a shared Bun transpiler cache under `TMPDIR` and removes them after each run. Its short-lived Bun processes skip baseline JIT compilation and use one garbage collection marker thread. On Linux, if `/dev/shm` allows executables and has a few GiB free, `TMPDIR=/dev/shm pnpm test:all` trades memory for less disk I/O. Each project still gets a private copy of its dependencies.

## Install or change project dependencies

The nearest regular `package.json` with `"office": { "format": 1 }` marks the root. `--office <dir>` names that exact root. A marker identifies a project; it does **not** authorize execution. First install or setup needs the explicit directory. A successful install records the real path, manifests, lock, graph and targets in a machine-local receipt under `$XDG_STATE_HOME/office/installations/` (normally `~/.local/state/office/installations/`). A moved checkout or new machine needs explicit installation again.

**Trust the source before installing it.** Installation reads manifests and the lock as data, runs `sfw pnpm` (the office's Socket Firewall and mise's install of the pnpm `machine.mise.toml` names, both outside the project) with lifecycle scripts and pnpmfile hooks disabled, and checks the installed graph and peers. It does not evaluate `office.ts`. Once authorized, even project help and `office plan` can run owner and dependency TypeScript with your privileges. Review source changes as well as lock changes. The receipt is not a sandbox or a signature on editable source. Ordinary package actions such as `office apps deploy` can act on unsynced source without advancing the sync record.

### Acquisition and authentication

Keep the [starter manifest](template/office/package.json) and [workspace policy](template/office/pnpm-workspace.yaml) together. The root pins matching exact `effect` and `@effect/platform-bun` versions and declares collections in `dependencies`. Ordinary registry development tools go in `devDependencies`. Keep strict peers, disabled peer auto-installation and blocked exotic subdependencies. pnpm's version is `machine.mise.toml`'s `pnpm` line and nowhere else: the launcher has mise install exactly that version outside the project and runs it from `/`, with no floor or tested version of its own, and refuses a `packageManager` field in `package.json`. The line must give one exact version (not `latest`, a prefix such as `12`, or a list); a missing or inexact line stops it with an error naming the line to add. It runs pnpm, and has mise fetch it, only behind Socket Firewall, which it installs itself (see "Socket Firewall"), whatever `Standard` says about the office's own firewall. It refuses a mise inside the project or under a `node_modules`, found on PATH or anywhere else, before running it. Project `.npmrc` and pnpmfile hooks are rejected. Check host Git helpers and package-manager configuration too. An effective `minimumReleaseAge` different from the workspace policy stops installation.

These are alternative entries to merge into root `dependencies`, using your own repository and ref:

```json
{
  "@team/ops": "git+https://github.com/example/ops.git#main",
  "@team/docs": "git+ssh://git@github.com/example/collections.git#v2&path:/docs",
  "@me/notes": "workspace:*"
}
```

A collection is one installable package that can export several Office declarations. Import its public subpaths, for example `import { Alerts } from "@team/ops/alerts"`. Use an explicit branch, tag or full lowercase 40-hex commit. `@office/core` must be at the Git repository root. A workspace member belongs in `packages/*` with its own matching manifest and a unique root `workspace:*` dependency. Adding a dependency makes it available; selecting a declaration makes it part of the office.

Configure **noninteractive host Git access before install**. For private HTTPS repositories, sign in on the host and configure a persistent Git credential helper (for GitHub, `gh auth login` and `gh auth setup-git`). For SSH, configure trusted host keys and an identity usable without prompting. The screened process uses a restricted environment; do not assume a shell token or SSH agent socket is forwarded. Check the same URL and ref with `git ls-remote` before retrying. Keep credentials out of URLs, locks and source. A lock identifies the commit; another machine still needs the Git object and any uncached dependencies. The project's `git.credentials` setting is read later, too late to acquire the project itself.

### Which command changes which lock?

| Goal | Command | Result |
|---|---|---|
| Restore a checkout | `office install --office .` | Frozen install from `pnpm-lock.yaml`, with the pnpm `machine.mise.toml` names, behind Socket Firewall (add `--install-deps` to let it fetch a missing mise or sfw first). Missing lock or incompatible inputs stop it. |
| Resolve a new project or edited manifests, workspace policy or peers | `office install --resolve --office .` | Resolves a candidate `pnpm-lock.yaml`, then installs frozen. Review the diff before running project code. |
| Advance floating Git collections | `office packages update @office/core` or `office packages update` | Updates the named root dependencies or all floating ones, installs and records the graph. Full commits stay fixed. Requires an existing receipt and matching policy and lock. |
| Bind runtime policy | `office pin` | Writes verified runtime versions (mise and sfw), digests and policy bindings in `office.lock`. Run before first setup and after policy changes. |
| Reselect shared tools | `office bump` | Records shared mise selections in `office.lock` without installing them. Not a prerequisite for initial setup. |
| Advance tracked skills | `office skills update` | Resolves selected skill tracks into `skills.lock`. Run `office sync` to deliver them. |
| Upgrade eligible tools | `office upgrade-tools` | Updates tracked runtime and shared tool pins and eligible native mise files, pnpm in `machine.mise.toml` included; names each pin there it leaves because it holds a shared tool. `--commit` requests commits; `--apply` requests an upgrade run. |

Commit the manifests and applicable locks together. `office sync` uses the installed collections; it does not resolve project dependencies. After a collection update, review `pnpm-lock.yaml`, run `office typecheck` and `office plan`, then sync, start and check. If the new core needs different peers, change the root pins together and resolve again. For a deliberate rollback, restore the compatible manifests, locks and selection from Git, reinstall frozen and sync. This does not roll back service data.

### Refresh an office

`office refresh` is the combined update path. The launcher first updates floating Git collections if present. The installed CLI then gathers the selection, runs selected packages' resolution hooks (including Skills), performs a full sync, starts services with ordinary `up` and checks health. It can change locks and start services. It does not upgrade the launcher or request `up --upgrade`. To inspect each change before running new code, use the separate commands above.

## Commands

`office --help` outside a project shows launcher commands. In an authorized project it can also show the installed CLI and the current selection's package commands. `office <command> --help` describes project options. For the commands that change locks, see [the table above](#which-command-changes-which-lock).

| Command | What it uses |
|---|---|
| `office typecheck` | The project's pinned TypeScript compiler and primary and, when present, plugin configs. Does not evaluate `office.ts`. |
| `office plan` | Evaluates the selection and gathers registrations. Reports launcher and core revisions, packages, preset slots, origins, and integrations. Records a desired observation without applying it. |
| `office sync [--packages]` | Publishes packages, settings and tools. When selected, the OpenCode package publishes its registered plugins, panels and configuration. `--packages` skips the full-sync phase (including repository refreshes). |
| `office setup` | Installs frozen, checks prerequisites and access, syncs, onboards the host, starts the office, runs package onboarding and checks the result. |
| `office check` | Evaluates current source and checks it against the installation, deliveries and running services. |
| `office status [--json]` | Reads installation, last desired observation, sync and full-sync state, and probes recorded services. |
| `office settings get <id>` | Prints the applied package settings as JSON, without loading the selection. |
| `office up [--upgrade]` | Verifies synced inputs and replays the recorded selection. Use `--upgrade` to apply pending upgrades or managed restarts from a separate terminal. |
| `office down` | Attempts package shutdown and recorded native cleanup. |
| `office sync --release-machine` | Releases matching managed machine files and consent. It is not a dependency reset. |
| `office opencode inspect [folder]` | Lists [OpenCode sources](docs/opencode-sources.md) on disk for an installed project. |
| `office opencode context [--dir <folder>] [--model <m>]` / `--session <id>` | Estimates a new session's initial context by owner, or profiles an existing session, with no model request ([details](packages/opencode/README.md#context-diagnostics)). |
| `office instructions [folder]` / `office opencode instructions --session <id>` | Shows guidance for a folder or stored entries for a running session. |
| `office opencode context probe --model <m>` | Measures first-request tokens with two real provider calls per model. |
| `office opencode withdraw` | Removes verified delivery before deselecting OpenCode. |
| `office opencode pair [--origin <url>]` | Creates a short-lived, one-use connection link. |
| `office opencode gui dev <package>` | Watches a local panel build. |
| `office tools postinstall [<package>] [--force]` | Runs pending tool scripts or reruns them explicitly. |

### Recover an applied office

Start with `office --office /path/to/studio status --json`. **Installed**, **desired**, **synced** and **running** answer different questions. A successful plan does not publish anything. A failed full sync can leave package publication complete but repositories stale. A setting on disk does not prove a process has reloaded it.

1. **Broken owner edit:** `status` and `settings get` still use recorded data. Fix the edit, typecheck, plan and sync. `up` checks input freshness and can refuse even without importing `office.ts`. Ordinary package commands and `check` need a working selection.
2. **Interrupted install or incompatible graph:** a new lock can already be on disk and the previous receipt invalidated. Inspect the diff. Restore the intended manifests and lock, then run `office install --office .`. If you intended a policy change, resolve it explicitly. A different installed graph can interrupt applied jobs until you sync or restore the matching installation. Already delivered plugin bundles can continue using their retained assets; a command that needs the installed CLI cannot rely on those bundles.
3. **Incomplete publication:** fix the named conflict and rerun sync. Publication preflights inputs, but changes after publication begins are not rolled back as a group. If only full sync failed, retry full `office sync`, not `--packages`.
4. **Need to stop now:** `office --office /path/to/studio down` attempts recorded timers, native units, managed OpenCode and Compose cleanup even if package hooks cannot run. It reports failures; restore matching code and retry for skipped hooks. Use the explicit path if discovery is broken. Compose shutdown uses a private record of the project, file paths and hashes, service labels and optional OpenCode URL. It keeps a copy of the owner's Compose file so removing it doesn't prevent shutdown. A failed shutdown keeps the record for a retry.

**Upgrading from Compose record format 1:** run `office down` with the previous release before upgrading to format 2. If already upgraded, stop the old containers with `docker compose -p office-<name> down`, then delete the private Compose record file named in the error. The next `office up` writes the new record.

Timer services use recorded `applied` routes with an explicit office root. They do not evaluate a new `office.ts` on every firing. They still need a compatible installed runner and the relevant applied records. Package jobs verify the delivered folder before running its script; office jobs use the owner’s script in the office directory. After changing schedules run `office sync` then `office up`.

### Measuring what the office adds

Three commands answer different questions. `office opencode inspect` lists the config and plugin files on disk. `office opencode context` asks the running server what a new session in a folder would start with, and which package put each part there, or profiles an existing session; it sends no model request and reports estimates ([details](packages/opencode/README.md#context-diagnostics)). `office opencode context probe --model …` measures the office's overhead with two real provider requests per model, described below.

Run `office opencode context probe` in the folder you want to measure. Pass at least one model in OpenCode's `provider/model` notation, optionally followed by `#variant`:

```sh
office opencode context probe --model 'openai/gpt-6-luna#low' --model claude-agent/haiku
```

For each model, the command sends two real requests: one from a fresh empty folder outside the office and one from the current folder. It prompts each session with `Reply with exactly: OK`, counts input tokens including cache reads and writes, and deletes the session. It prints both totals and the difference, followed by each plugin instruction entry and its size in characters.

A model whose request fails (for example a provider's "Insufficient balance") is reported with the provider's message, the others are still measured, and the command exits non-zero. Every probe session is titled `office context probe`; a run first deletes sessions with exactly that title, which an interrupted run left.

### Native Claude Code in the office

Claude Code gets the office through the [`claude`](packages/claude/README.md) package. Besides installing and updating Claude Code, it delivers a launcher, `.office/packages/claude/bin/claude`, which a [mise-activated shell](https://mise.jdx.dev/cli/activate.html) runs as `claude` once the office root's `mise.toml` puts its folder on `PATH`:

```toml
[env]
_.path = ["{{ config_root }}/.office/packages/claude/bin"]
```

If `[env]` already exists, add only the `_.path` line there; if it already sets `_.path`, add the launcher's folder to the existing list. Review and trust the changed file with `mise trust mise.toml` if mise asks. Office doesn't edit `mise.toml` for you, and `office init` doesn't add the line: while the package is selected and the line is missing, `office check` warns with it. Only that shell gets the launcher: the managed OpenCode server and shells that source the office's `env.sh` keep the installed Claude Code, so OpenCode's Claude Agent provider doesn't run its sessions through the office's hooks on top of the instructions OpenCode already gives them.

Run from the office root or a nested repository, the launcher runs the installed Claude Code in the same folder and adds `CLAUDE.md` and `AGENTS.md` discovery via Claude's built-in instruction plugin, with a settings file of the package's. The extra settings file applies only to that invocation; your normal user and project settings, plugins, and sign-in still apply. If you pass `--settings <file-or-json>` or `--settings=<file-or-json>` before `--`, your explicit settings take precedence: the launcher passes them through without adding the package's file. Outside the office it runs Claude Code unchanged.

The launcher also loads the package's Claude Code plugin. Its session-start hooks give Claude the same repository-scoping guidance the `office` package supplies to OpenCode (investigate at the root, then move the current session to the target repository before editing). Claude Code sessions don't get the text packages give OpenCode sessions from their own plugins, such as the working repositories and Executor apps.

An office that doesn't select the package gets none of this: among what it reports from outside the office, `office check` notes when a `claude` is on its `PATH` and the package isn't selected, naming `yield* Claude()` as the entry that brings the office's instructions to Claude Code sessions.

### What progress commands print

`office check` compares running containers with the services in the applied Compose project. Missing or stopped services fail the check, except for successfully completed jobs and services behind inactive profiles. A configured OpenCode server on the host is checked independently. The root session reports the MCP servers OpenCode lists: disabled servers are fine; failed, still pending or unauthenticated servers warn. Packages can fail their own checks for required servers.

`office check` and the final check in `office refresh` show live progress in a terminal: progress by area, totals, and the full warnings and failures. Use `--verbose` for every successful check and the outside-office inventory. When piped, `office check` keeps its original plain lines and exit status: warnings pass, failures exit nonzero.

`office setup`, `office sync` and `office up` show what runs now, in stages. Setup's are, in order: Tools, Git and GitHub, Secrets (when creating an identity or SOPS configuration), This machine, Repositories and packages, System packages, Services (including package onboarding) and Checks; `office sync` is the Repositories and packages stage alone and `office up` the Services stage alone. Each stage ends in one line with a short summary and its time.

- **In a terminal** (stdin and stdout both one), a running stage shows a spinner with its elapsed time. A slow command (a mise install, Compose) shows its last three lines under a stationary heading, refreshed at most ten times per second. Success clears the live lines; failure prints the recent output. Questions are prompts. A few steps take the terminal for themselves and pause the display: the `gh auth login` browser login, the system packages step, where mise asks for your sudo password, and `office check` at the end of setup. Setup's closing next steps (`office opencode pair`, the Executor dashboard, provider logins, the shell line) come in a box.
- **Without a terminal** (agents, cron, a pipe), it prints one plain line per event, `<stage>: <message>`, with no escape codes: `tools`, `git`, `secrets`, `machine`, `repos`, `system`, `services`, `checks`. A command's output appears only when it fails (its last lines, prefixed `| `), or every line with `--verbose`, which also asks git for its progress. Nothing ever prompts: the flags answer, or the command stops naming the flag, as before. The closing steps are `next:` lines. A stop goes to stderr as `office <command>: stopped: <reason>`.

A failure stops the command with exit code 1; Ctrl+C stops it with 130 and stops the commands it started. Rerunning continues: setup skips what is already in place. `office sync` never lets git prompt for a login (it fails that source instead, naming git's error); `office setup` reads every source with your credentials before it syncs.

### Tracing

To see where a command's time goes, set `OFFICE_TRACE`. An absolute file path appends every finished span (the CLI's named operations, each program it runs and each HTTP request) to that file as one JSON line. Times are epoch milliseconds. An `http://` or `https://` URL sends the spans to an OpenTelemetry collector at that base URL instead (OTLP/JSON, `/v1/traces`). A program a span shows appears with its first two arguments only, URL credentials hidden. In a checkout, `bin/trace-tree <file> [--min <ms>]` prints the newest trace as a tree by process, each span with its total and self time, then the self time by span name, the time spent in each child program and each process's startup. For example: `OFFICE_TRACE=/tmp/sync.jsonl office sync`, then `bin/trace-tree /tmp/sync.jsonl --min 5`. Left unset, no tracer is loaded or installed.

## Layout

- `src/launcher/` is the executable entry; `src/project/` verifies installation. `src/project-cli.ts` dispatches the installed CLI. `sdk/` and `packages/` supply the public exports in [package.json](package.json).
- `template/office/` supplies the starter files, including both compiler configurations.
- In an office, edit `office.ts`, optional `packages.ts`, `config/` and `packages/`. Treat `node_modules/`, `.office/packages/` and `.office/runtime/` as managed output.

## Runtime

`office up` names the compose project `office-<name>` and sets:

| Variable | Value |
|---|---|
| `OFFICE_DIR` | The office's folder |
| `OFFICE_STATE` | The office's runtime state: `office.ts`'s `state`, else `~/.local/share/office/<name>` |
| `OFFICE_OPENCODE_URL` | OpenCode as containers reach it: the configured URL with a loopback host replaced by `host.docker.internal`. The office's own services (a dashboard API) use it |
| `<NAMESPACE>_<SETTING>`, and each secret | Package settings and generated secrets (see "Services") |

The state folder holds:

| Path | Holds |
|---|---|
| `secrets.env` | `OPENCODE_PASSWORD`, the OpenCode server's password, which you put there (see "OpenCode on the host") |
| `data/executor/office-executor.env` | `EXECUTOR_TOKEN` and `EXECUTOR_ORGANIZATION`, the office's one Executor key, which `office setup` keeps (mode 600). The `executor` package's deploys and the office's own services use it |
| `cron-gitconfig` | With a `git` identity: the global git config the cron timers run with (yours, included, then the office's identity) |
| `applied.json` | The runtime pins `office up` last applied |
| `data/executor/highest-version` | The highest Executor version that passed its health check on this machine |
| `backups/` | What `office up --upgrade` saved before an upgrade: `<time>-package-<name>-<volume>.tar.gz` (a package's named volume) |
| `packages/` | Package services (see "Services"), private (mode 700): `<name>/`, a package's applied `compose.yaml` with the `settings.env` and `include.yaml` `office up` writes beside it |
| `data/` | Each package's own folder on this machine, `data/<package>/` (see "Machine folder"). The `secrets` package keeps the packages' generated secrets in `data/secrets/generated/<name>.env` (mode 600, in a folder of mode 700), and, while the office is up, their service secrets in `data/secrets/service/<name>/` |

`Office.Executor()` adds the `executor` service to the office's Compose project. It requires `Office.Secrets()` for its encrypted owner store; `Office.Standard()` already selects Secrets. `Standard()` alone needs no Docker, reserves no Executor port and sets up no Executor login or MCP connection. Executor keeps its database and keys in `office-<name>_executor-data` and traces in `office-<name>_executor-traces`. Other services reach it at `http://executor:4400`.

The [package's Compose file](packages/executor/compose.yaml) pins the image by tag and digest. For a newly selected package, the next plain `office up` applies its service definition without a backup: there is no applied copy to hold yet. The upgrade gate and volume backups apply from then on. After a package update and sync, plain `office up` keeps the applied image. `office up --upgrade` stops Executor and backs up both volumes before replacing the definition.

Executor data migrates forward only. Before Docker starts, the package refuses a version older than this machine's recorded version. The package's `up` hook records the version only after `/health` succeeds. If startup fails after Docker starts a newer image but before that write, the data may already have migrated beyond the recorded version. Keep the image pin in the package: overriding `image` in the office's root `compose.yaml` bypasses the guard.

| Address | Serves |
|---|---|
| `http://localhost:41440` | Executor's dashboard. Use exactly this address: it must match `BETTER_AUTH_URL` |

Set a different port with `Office.Executor({ port: 45000 })`. Executor runs with `EXECUTOR_APPS_ALLOW_PRIVATE_FETCH=true`, so app code can reach the host's server; every app in that Executor shares this.

To start sessions from Executor, enable the [OpenCode Executor app](packages/opencode/README.md#executor-app) with `executor_app: true` in `Standard`'s `opencode` settings. At deploy time, the app's `office.ts` receives the server address, credential host and office directory as the server sees it. Executor sends the password only to the host the account was connected for. Follow the connect link when deploying to a new host; other apps using the same OpenCode provider can reuse the linked account.

With OpenCode selected, the `executor` package registers `office-executor` at `<url>/mcp?elicitation_mode=browser` with bearer authentication and OAuth off. Its plugin watches the gitignored `.office/executor/connection.json` (`url` and absolute `envFile` path only) and the key file it names. Changing either the address or the key reloads the MCP server live. Until both are present the plugin logs why it cannot register the server.

## Versions

Offices no longer track Executor releases themselves. Neither `office upgrade-tools` nor `office bump` changes Executor. Its version changes when a new `@office/core` release or your own copy of the `executor` package changes the pinned `image` line in its `compose.yaml`. After updating the package and syncing, run `office up --upgrade` to adopt the new image.

Set runtime policy on the existing `Standard` call. For example:

```ts
yield* Office.Standard({
  tools: {
    mise: { track: "release" },
    sfw: { track: "release", enabled: true },
    ages: { office: "3d" },
  },
});
```

For an exact runtime use `{ pin: "2026.11.8" }` instead of a track. `ages` overrides the release age for shared tool demands by selected package ID. The project default is `minimumReleaseAge` in `pnpm-workspace.yaml`, in minutes divisible by 60 (starter: 4320, three days). It also supplies default runtime and package-manager ages. This policy does not age Git commits.

`office pin` keeps a held tracked version when possible, using the distribution's tested defaults for a new office. It is not a request for the latest release. `office upgrade-tools` advances eligible tracked versions without rewriting `office.ts`. Review `office.lock` after sync and startup too: shared tools with no pin can be deferred until Socket Firewall is installed. pnpm isn't a runtime office pins: its version is a line of `machine.mise.toml`, which `office upgrade-tools` bumps like the file's other exact pins. An existing unsatisfied pin can block sync.

- `office up` starts from the applied sfw version when present. Use `office up --upgrade` to move it to a newer pin. `office up --upgrade` also applies a bumped `tools.mise`: before anything stops, it installs that version in host-tools (checked against `office.lock`'s SHA-256 on linux-x64, the release's elsewhere), which needs this machine's consent (see "Machine"), and only then records it as applied; without consent, or when a check fails, it stops there and the shared tools keep running the applied mise. A host mise that already reports the bump is applied as it is. A `tools.mise` moved back to an older version, followed by `office pin`, is applied the same way. The `opencode` package's daily job upgrades OpenCode through its native updater, and the `claude` and `codex` packages' jobs update theirs. `office check` reports the host server's OpenCode version.

## OpenCode on the host

1. Install OpenCode's native launcher if `~/.opencode/bin/opencode` isn't there yet; `office setup` and `office up` need it before the `opencode` package's own install runs:

   ```sh
   curl -fsSL https://opencode.ai/v2/install | bash -s -- --no-modify-path
   ```

   For a new `studio` office, store the server password as follows. If `secrets.env` already has `OPENCODE_PASSWORD`, update that line instead of adding another:

   ```sh
   state="$HOME/.local/share/office/studio"  # adjust for the name or state in Office.define
   password=$(~/.opencode/bin/opencode service get password) && test -n "$password" && mkdir -p "$state" &&
     (umask 077; printf 'OPENCODE_PASSWORD=%s\n' "$password" >> "$state/secrets.env")
   unset password
   ```

   An office without `opencode.server` skips this step.

2. `office setup` once, which asks whether the office may manage this machine (see "Machine"); `--manage-machine` says yes unattended.
3. `office up`. It starts the selected packages' and the office's own Compose services, installs Socket Firewall (see "Socket Firewall"), runs `mise trust` and `mise install` for the root's `mise.toml` if present (through sfw when enabled), then, with Mise Integration selected, runs `mise install` from `/` for machine-wide files linked from `.office/mise/` and `machine.mise.toml`, and installs the cron timers.
4. `office check`. With the `executor` package, run `office executor setup --owner-email <email>` first if `up` reports a missing key.
5. Accept the shell startup update during setup, or follow the printed instructions. Open a new terminal to load the changes (see "Socket Firewall").

Containers reach a server on the host's loopback through `host.docker.internal`; with Docker Desktop on WSL that reaches a server listening on `127.0.0.1` in WSL, so nothing listens on another address. Sessions start at the office's own path, so the server also loads its global configuration and every `AGENTS.md` from the office up to your home folder.

### Managed OpenCode (Linux with systemd)

```ts
yield* Office.Standard({
  opencode: {
    server: {
      url: "http://127.0.0.1:49374",
      env_commands: { GITHUB_MCP_TOKEN: "gh auth token" },
    },
  },
});
```

Use the same loopback address as OpenCode's background service (`opencode service get port`; the default is 49374). Leave its password in OpenCode's service settings and put the same password in `<state>/secrets.env` as above. The service registration and the session database stay where OpenCode keeps them. Leave OpenCode's background service enabled in its own settings (`disabled` makes interactive clients use a separate server), and do not set `opencode service set env` variables: OpenCode gives those precedence over the unit. Omit `opencode.server` for an office with no OpenCode server: office then writes no unit, `office check` skips the server's checks, and apps that need the server fail to deploy. Leave `opencode.executor_app` off in that case.

With machine-management consent and after `office sync`, `office up` writes and enables `office-<name>-opencode.service` through the same hash-backed writer as packages' native units (see "Host services"), its hash kept in the machine record: it refuses a file there the record doesn't list, a file changed since office wrote it, a unit systemd loads from another file and a drop-in. It uses `~/.opencode/bin/opencode` if installed there (step 1 above, or later the `opencode` package's install, see below), otherwise looks in the user and system bin directories in the unit's own PATH. It reuses a recorded nonstandard path while that executable is available; the first `up` with a nonstandard installation finds it on PATH. It sources the office's `env.sh` so agents get the same Socket Firewall wrappers, package settings and release ages as the terminal. The unit itself never installs or upgrades OpenCode or Claude Code.

For LAN access, add `listen_host: "0.0.0.0"` under `opencode.server`, keeping `url: "http://127.0.0.1:49374"`. Only the managed OpenCode listener binds all IPv4 interfaces; local clients still use loopback and containers still use `host.docker.internal`. From another device connect to `http://<host-LAN-IP>:49374` with the service credentials. On WSL the Windows network must also route or forward the port to WSL. Removing `listen_host` restores the loopback default. Apply a listener change from a separate terminal with `office sync` then `office up --upgrade`.

The `opencode` package installs OpenCode's native launcher, `~/.opencode/bin/opencode`, when `office up` runs `mise install` and it is missing: `scripts/install.ts` downloads <https://opencode.ai/v2/install> and runs it with `--no-modify-path`, so no shell startup file changes (`mise run opencode:install` repairs an install). It also schedules `package.opencode.upgrade` at **07:30 UTC daily**. In an office without `opencode.server` the job prints `office: this office has no OpenCode server; nothing to upgrade` and exits 0; selecting the package installs the launcher and timer even without a server. Otherwise it runs `sfw opencode upgrade` on the native launcher, with the office's Socket Firewall in `host-tools/bin/sfw` (see "Socket Firewall"). It refuses to upgrade OpenCode while the firewall is off or sfw isn't installed there, and holds a machine-wide lock (`upgrade-opencode.lock` in the machine folder) across the upgrade and its verification. The upgrade follows OpenCode's release channel, not project pins or the ordinary dependency minimum age. While the office has `opencode.server`, `env.sh` disables OpenCode's background auto-update with `OPENCODE_DISABLE_AUTOUPDATE=1` for terminals that source it and for the managed unit, and, when the office selects the `claude` package, Claude Code's with `DISABLE_AUTOUPDATER=1`; it does not configure independently launched clients.

To run the same job on demand, use `office cron run package.opencode.upgrade` from a separate terminal: an upgrade can restart the server. To change the time, set `cron: { overrides: { "package.opencode.upgrade": { schedule: "15 9 * * *" } } }` on `Standard`, then run `office sync` and `office up`. Use `{ enabled: false }` to disable the scheduled run.

Claude Code and Codex are packages an office selects: [`claude`](packages/claude/README.md) and [`codex`](packages/codex/README.md). Selecting one is how an office gets the tool installed and kept updated: each installs the vendor's native launcher (`~/.local/bin/claude`, `~/.local/bin/codex`) by running the vendor's own installer when `office up` runs `mise install`, and runs the vendor's updater (`claude update`, `codex update`) in a daily job of its own, `package.claude.update` and `package.codex.update`, at 07:30 UTC, refusing a launcher that isn't the vendor's native one and passing quietly while none is installed. An office that selects neither is left with whatever the machine has: office neither installs nor updates them. Neither package edits a shell startup file: Claude Code's installer only prints the line to add, and the `codex` package runs Codex's installer so that it finds nothing to add (see its README).

Only an OpenCode version mismatch or a verified client takeover triggers reconciliation; the `claude` and `codex` packages' updates leave the server alone. The updater verifies the registered version and systemd PID after a restart. Session records persist, but an active prompt or persistent terminal can be interrupted. A connected client using automatic discovery can compete to start a server; the updater attempts at most one verified takeover and reports a failure if it cannot reclaim the address safely. An explicitly attached client (`opencode --server <managed URL>`, with its normal password environment) does not start a competitor. Check the timer's service journal if a run fails.

- **Start and check.** Plain `office up` starts a stopped service and leaves a running one alone: when the unit, `env.sh`, encrypted secrets or the packages' [OpenCode config entries](docs/opencode-authoring.md#set-opencode-config) have changed, it keeps the installed unit and the running server, and reports the change as pending, never as verified, even when the running server already has the current settings but the installed unit is another one. `office up --upgrade` writes a changed unit and reloads the user manager, then queues the restart; an unchanged server running the current settings isn't restarted or reloaded. The server counts as verified only when its authenticated `/api/info` PID is the unit's main PID and it runs the current settings. `office setup`'s restart offer writes a held unit before restarting. `office down` stops the cron timer and managed service, keeps the unit file, and prevents the installed unit from starting again before `office up`. `office check` compares the unit to what the office would write (matching, pending or different), reports whether it is enabled and active, verifies that the server PID is the unit's PID, and checks encrypted secrets.
- **Take over.** Plain `office up` refuses if a registered service is running outside the unit or the old `opencode-serve.service` is active. Disable any old supervisor and its restart timer yourself: the office does not disable or delete units it didn't write. `office up --upgrade` takes over the verified local OpenCode background service; another listener must be stopped by its owner. Restart is queued in systemd, so it finishes even when called from an OpenCode session that is disconnected. Saved sessions survive; open terminals and in-flight work may not.
- **Recover after an OpenCode client restart or upgrade.** A TUI or desktop client may replace the server outside the unit and that replacement won't get office settings or secrets. `office check` detects it; `office up --upgrade` returns ownership to systemd. Use the same OpenCode version for the server and clients. Use `office down`, not `opencode service stop`, to stop the unit; systemd may restart a process stopped from outside. Remove `opencode.server` and `secrets.server`, then `office sync` to stop, disable and remove the unit, or run `office sync --release-machine` to release all machine files; a unit changed by hand, loaded from another file or with a drop-in stays, reported. Use a separate terminal when removing a running unit.

`opencode.server.env_commands` is optional. Each command runs through `/bin/sh` in the office root before secrets are decrypted. The office's absolute gh is used for direct `gh` calls when available. Trimmed stdout becomes the variable. On failure the variable is left unset and the journal names the variable, not either output stream, so a logged-out gh need not keep OpenCode down. Put commands here, not literal credentials.

## Socket Firewall

[Socket Firewall](https://github.com/SocketDev/sfw-free) (`sfw`) runs a package manager behind a local proxy that refuses packages Socket has confirmed as malicious, at any depth of the dependency tree. Like mise, it is part of the launcher, which office installs and keeps itself, never through mise: one file, `host-tools/bin/sfw` in office's data folder (`$XDG_DATA_HOME/office/`, normally `~/.local/share/office/`), downloaded from SocketDev's GitHub release for this platform and checked against `office.lock`'s SHA-256 for that platform and its own `--version` before it replaces anything.

- **Version.** `office pin` records sfw's version and each platform's SHA-256 in `office.lock`, under the policy on `Standard` (see "Versions"), and `office upgrade-tools` moves a tracked one. Before the office has an `office.lock`, the launcher uses the pins it ships with.
- **Installation.** `office install` installs sfw when it is missing, with `--install-deps` or a yes, as it does mise, before it runs pnpm: nothing can screen the screener's own download, and pnpm never runs without it. `office up` installs the applied version (`office up --upgrade` moves it to `office.lock`'s) when the file there has another SHA-256, which needs this machine's consent (see "Machine"). Neither turning the firewall off nor `office sync --release-machine` removes it, since the launcher needs it.
- **Off.** The office's own firewall, the wrappers below and its mise installs, is on unless `Standard` turns it off with `enabled: false` in sfw's entry:

  ```ts
  yield* Office.Standard({ tools: { sfw: { track: "release", enabled: false } } });
  ```

  This controls the office's wrappers and mise installs, not the firewall `office install` runs pnpm behind. With it on, a mise install office runs is refused while sfw isn't installed.

An office selects and installs its shared tools only behind it, so with it off they wait (see "Shared tools").

- **Wrappers.** `npm`, `npx`, `pnpm`, `pip`, `pip3`, `uv`, `uvx` and `cargo` are links to one script in a folder first on PATH. It drops its folder from PATH, so sfw finds the real command, and runs `sfw <command>`; a nested call (an npm script running npm) reaches the real command behind the same proxy, and `OFFICE_BEHIND_SFW=1` keeps a wrapper reached again from starting a second sfw. The folder's `mise` runs `mise install`, `use` and `upgrade` behind sfw, `reshim` without the folder (so mise points its shims at the real mise) and anything else as the real mise under the name it was called by, which mise's shims and `mise activate` rely on. Wrappers, not aliases, so agents' non-interactive shells are covered too. `src/features/tools/sfw.ts` is the one list.
- **Release ages.** The environment file makes package managers and mise take only releases at least the configured age (`minimumReleaseAge` in `pnpm-workspace.yaml`, 4320 minutes in the starter), with the firewall on or off, each in its own unit. For `3d`: `NPM_CONFIG_MIN_RELEASE_AGE=3`, `pnpm_config_minimum_release_age=4320`, `UV_EXCLUDE_NEWER="3 days"`, `PIP_UPLOADED_PRIOR_TO=P3D` and `MISE_MINIMUM_RELEASE_AGE=3d`. npm and pip count whole days, so an age in hours rounds up to the next day and never waits less (`36h` is `2` and `P2D`); pnpm takes minutes, uv `36 hours`, mise the age as written. With `0d`, npm and pnpm get `0` (pnpm otherwise waits a day of its own), mise `0d` (which turns off its own one-day default), and uv and pip, which wait for nothing unless told, get no variable. mise's variable overrides a `minimum_release_age` under `[settings]` in any mise config file, so the office's age applies wherever the office's environment is loaded; `office check` notes a different one in the office's `machine.mise.toml` or `mise.toml`, and a package can't set any of these variables. Use `tools.ages` on `Standard` to override the age for a package’s shared tools. npm older than about 11.10 ignores its variable with a warning (11.6.2 does, 11.20.0 doesn't), uv before relative durations rejects `3 days` (0.9.5 fails, 0.13.8 works), and pip before 26 has no `PIP_UPLOADED_PRIOR_TO`: pin current ones.
- **A refusal** fails the command and ends with:

  ```
  === Socket Firewall ===
   - blocked npm package: name: safe-chain-test; version: 0.0.1-security; reason: malware (critical) - https://socket.dev/npm/package/safe-chain-test/alerts/0.0.1-security
  ```

  sfw Free blocks only confirmed malware; AI-flagged packages get a warning. It can't block what a package manager takes from its cache, and it needs the network. `SFW_VERBOSE=true` prints its banner, `Protected by Socket Firewall`.
- **The environment file** holds the wrappers' place on PATH and the release ages, as POSIX shell for `sh`, `bash` and `zsh`: it moves each of its PATH entries to the front rather than adding it twice, so sourcing it again changes nothing; it prints nothing and runs no program. A script that runs a mise-managed tool many times runs faster under `mise exec -- <script>`, which keeps the wrappers first.

With the user's consent (see "Machine"), the office writes, in its own data folder (`$XDG_DATA_HOME/office`, `~/.local/share/office`):

| Path | Written by | Holds |
|---|---|---|
| `env.sh` | `office sync` | PATH: the wrappers (while the firewall is on), mise's shims, OpenCode's `~/.opencode/bin`, then the folders packages declare; the release ages, then the variables packages declare |
| `sfw/package-manager.sh`, `sfw/bin/*` | `office sync`, while the firewall is on | The wrappers. `sfw/bin/mise` uses the same mise selection as the CLI: the office's copy in `host-tools/bin/mise` if installed, with the fallback described under "The office CLI's tools" |

Each is a file in the machine record, with the usual rules: `office check` has a line per file, turning the firewall off removes `sfw/`, and `office sync --release-machine` removes everything. These names carry no office name: the folder is the tool's own, a machine has one managing office, and your startup file names one stable path. The wrappers run the office's sfw in `host-tools/bin/sfw`, which isn't in the machine record; `office check`'s Socket Firewall line compares it with the applied version's SHA-256 and names a pending one in `office.lock`. Until it is installed, the wrappers refuse to run downloads rather than run them unchecked. `office up` installs sfw before the office's tools, whose `mise install` it runs through the mise wrapper.

For an interactive Zsh prompt, select the optional [shell package](packages/shell/README.md). It installs pinned Oh My Zsh, Powerlevel10k and plugins, and seeds editable prompt and personal settings. With this package, setup offers one guarded startup line in Zsh instead of the two ordinary lines below.

Host `office setup` offers to update the detected shell's interactive startup file (`~/.bashrc`, or `.zshrc` in `$ZDOTDIR` or home). It checks for existing mise activation and office environment lines, including literal sourced files. With your confirmation it adds missing activation before the office environment, so the wrappers stay ahead of mise's tool folders. For manual setup, put this after `mise activate`:

```sh
[ -r "$HOME/.local/share/office/env.sh" ] && . "$HOME/.local/share/office/env.sh"
```

`office check` says, as a note, whether your shell has it: the current shell has sourced it (`OFFICE_ENV_FILE`), or a startup file (`.zshenv`, `.zprofile`, `.zshrc`, `.zlogin` in `$ZDOTDIR` or home; `.bashrc`, `.bash_profile`, `.profile`), read through its link, as a dotfiles repository keeps it, or a file one of them sources, names the file. A line built at run time isn't seen.

The OpenCode server doesn't read your startup files, so its agents' commands get the environment only when the server's own environment sources the file: the managed server's unit does (see "Managed OpenCode"). For a server you run yourself, put the wrappers' folder first on the `PATH` of the unit you run it with.

## Cron

Merge jobs and overrides into `Standard`'s `cron` option:

```ts
yield* Office.Standard({
  cron: {
    jobs: { "daily-report": { schedule: "0 6 * * *", script: "cron/daily-report.sh" } },
    overrides: {
      "package.office.upgrade-tools": { enabled: false },
      "package.references.update": { schedule: "0 5 * * *" },
    },
  },
});
```

Schedules are five-field UTC cron expressions or time macros such as `@daily`. A script is a regular `.sh` file, given as a plain relative path inside its declaring package (or the office folder, for the office's own jobs), reached through no symlink. Every job runs under `/bin/sh` from the office root, with `OFFICE_CRON_COMMAND` set to the `office` that runs it. `office cron list` prints the ids, one per line: `office.<name>` for the office's own jobs, `package.<package>.<name>` for a package's. `office cron run <job-id>` runs one now and exits with its script's status. Keep a job's name when renaming its script: the id, which names its timer, follows the name.

`jobs` are the office's own; they have no overrides, so edit them. `overrides` are keyed by a package job's id and can set `schedule`, `enabled` or both. An override naming a job no selected package declares (one of a package since deselected, say) is an error, as is one naming the office's own job.

A package declares `requires: ["cron"]` in `Package.declare` and registers its job in `setup`. For `packages/reports/office.ts`, with a script at `scripts/report.sh`:

```ts
import { Effect, Schema } from "effect";
import { cron } from "@office/core/cron/handles";
import { Package } from "@office/core/sdk";

export default Package.define({
  settings: Schema.Struct({
    enabled: Schema.Boolean.annotate({ description: "Schedule the report" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  }),
  setup: ctx => Effect.gen(function* () {
    if (ctx.settings.enabled) yield* cron.jobs.add(ctx, { name: "report", schedule: "15 9 * * *", script: "scripts/report.sh" });
  }),
});
```

A job a package wants only when one of its settings is on is simply not added; its name is then not declared, so an override for it is an error. A name is at most 48 lowercase letters, digits and dashes, and unique within its package.

**Where a mistake is found.** Sync checks the job shape, schedule, script path and overrides, including disabled declarations. Fix the named job or setting before retrying.

**When a schedule takes effect.** `office sync` checks every job and changes no timer. `office up` installs, updates and removes timers; until then `office check` reports the difference. A job's eligibility is read when its timer fires, so one disabled since the last `up` doesn't run.

**Manual versus scheduled runs.** `office cron run <id>` is a project command. The systemd user timer instead uses `office --office <dir> applied cron run <id>` with the synced job record. `office down` attempts recorded timer cleanup even if package shutdown fails.

The standard selection schedules reference updates at 06:00 UTC, tool maintenance at 06:30 UTC and OpenCode upgrades at 07:30 UTC. The tool job uses the last applied policy. A pending edit to `office.ts` does not change that policy; a lock already rebound to incompatible inputs must be reconciled by sync. Maintenance can commit eligible clean target files. It does not update the project's dependency graph or skill sources.

## Standalone skills

Select `Skills` to deliver standalone skills to `.agents/skills/`. Plugin-provided skills instead follow the [plugin's delivery](docs/opencode-authoring.md). Example inside the selection, with a local `skills/review/SKILL.md` and a Git repository you supply:

```ts
yield* Office.Skills({
  sources: [
    { folder: "skills" },
    {
      id: "team", repo: "https://github.com/example/team-skills.git", track: "main",
      skills: [{ name: "triage", path: "skills/triage" }],
    },
  ],
  enabled: ["review", "triage"],
});
```

Use a stable `id` and `track` (branch or tag pattern such as `v2.*`) for a moving source. For a fixed source replace both fields with `ref` containing the full lowercase commit. Run `office skills update` for new or changed tracks and to advance them deliberately. Review and commit `skills.lock`, keyed by source ID, then run `office sync`. `office skills list` shows offers and enabled IDs. Ordinary sync restores pins; it does not chase a branch. `up` needs the synced resolutions. Update validates each tracked source before writing its pin. If a later source fails, earlier successful changes can remain in `skills.lock`.

A skill comes from one of four sources. Its ID names its destination:

| Source | Offers | ID |
|---|---|---|
| A package's `skills.add(ctx, { directory })` from `@office/core/skills/handles` | That folder of the package; declare `requires: ["skills"]` | The folder's last part |
| A package's `skills.add(ctx, { folder })` | Each child folder with a `SKILL.md` in the office-relative folder the package names | The child's name |
| `{ folder }` | Each child folder of that office folder holding a `SKILL.md`; no folder is scanned unless a source names it | The child's name |
| `{ repo, ref, skills }` or `{ id, repo, track, skills }` | Each named folder at the fixed or locked commit | Its `name` |

- For tool-made skills, give `tools.require` a [`postinstall` script](#tool-postinstall-scripts) that writes `<id>/SKILL.md` folders to `$OFFICE_PACKAGE_DATA/skills`, then offer the parent with `skills.add(ctx, { folder: ".office/data/<package>/skills" })`. See [the example package](examples/generated-skills/packages/spec-kit). Tool-made skills aren't pinned like Git skill sources, and the script or CLI may fetch outside Socket Firewall.
- While a package's offered folder is missing, sync and up name it on one line and defer unoffered enabled IDs, keeping earlier copies. Up also defers folder offers from a package whose postinstall failed during that run. When all folders are available, an enabled ID without a source fails. To withdraw a package's copied skills, disable those IDs and sync; the package's output stays in place.
- An ID is lowercase letters and digits joined by single dashes. `office skills list` prints each offer's ID, source and status, flags conflicts and unoffered enabled IDs, and names missing folders or unfetched Git sources on standard error. It reads the settings and packages as they are now, fetching and writing nothing.
- `office sync` fetches missing pinned Git commits and checks every named skill, even disabled ones. It copies Git and managed package offers and links office folder offers. `office up` reconciles deliveries after tool scripts run without resolving new Git pins.

- `.office/skills/links.json` records the office-relative folder names under `copies` and link targets under `links`. A recorded copy is restored by sync; a recorded link is owned only while its target matches. Sync keeps these exact destinations out of Git and excludes a copy before its first file. A destination it doesn't own stops the skills step before any deliveries change. Sync releases exclusions for changed or missing recorded links before fetching. `office check` reports missing or edited copies, missing or stale links, invalid sources and occupied destinations without writing anything.

- To stop using standalone skills, empty `enabled` and sync to withdraw the deliveries and exclusions, then remove the package from `office.ts`. Removing the package first leaves its deliveries on disk for you to remove.

## Packages

A **collection** is an ordinary installed dependency. A **package** is one declaration exported by that collection, selected by a function call. The import name, function name and logical ID have different jobs: `@me/notes` resolves through pnpm, `Notes` is the owner's TypeScript API, and `notes` owns its settings, commands and deliveries.

### Author a local package

Create `packages/notes/package.json` and add `"@me/notes": "workspace:*"` to the root `dependencies`. Use peers compatible with the root (these match the starter):

```json
{
  "name": "@me/notes",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "exports": { ".": "./declaration.ts" },
  "peerDependencies": { "@office/core": "0.1.0", "effect": "4.2.1" }
}
```

```ts
// packages/notes/declaration.ts
import { Effect, Schema } from "effect";
import { Package } from "@office/core/sdk";

const definition = Package.define({
  settings: Schema.Struct({
    title: Schema.NonEmptyString.pipe(Schema.withDecodingDefaultKey(Effect.succeed("Notes"))),
  }),
  commands: {
    "notes title": {
      summary: "Print the selected title",
      result: ({ settings }) => Effect.succeed(settings.title),
    },
  },
});

export const Notes = Package.declare(import.meta.url, {
  id: "notes",
  description: "Give the office a notebook title.",
}, definition);
```

For workspace packages, create `packages.ts` beside `office.ts` and group the factories you use:

```ts
import { Notes } from "@me/notes";

export const Personal = { Notes } as const;
```

Add a third import to `office.ts`, `import { Personal } from "./packages";`, then call `yield* Personal.Notes({ title: "Field notes" })` in the generator. Sync tracks edits to `packages.ts` alongside `office.ts`. Run `office install --resolve`, review the lock, then `office typecheck`, `office plan` and `office notes title`. It prints `Field notes` from the current selection. Run `office sync` to publish it; `office settings get notes` now reads the decoded setting. For subsequent source-only edits, typecheck, plan and sync without reinstalling.

**Publishing a collection.** Export each declaration from a separate, non-overlapping folder. Its module must have exactly one runtime export, the result of `Package.declare(import.meta.url, metadata, definition)` from the installed SDK. Its directory is the package root. You can move the definition to `office.ts` in that folder and import its default export, as in the examples below. Export shared handles separately. Include all runtime sources and assets in the Git package's packed files; no install script will build them. Check files and executable modes in a real Git install. A nested `.gitignore` may not survive packing: ship `gitignore.txt` and seed it to the intended `.gitignore` path. A consumer adds the collection as a direct root Git dependency, installs, then imports the desired subpath. See [core's exports and files](package.json).

Use peers for the project’s Effect, core and other shared collections, not private copies. Keep project helpers under `config/` and package assets in tracked or non-ignored files. Resolve package paths relative to the module or the supplied package root and owner files relative to `office.dir`; the worker does not run from the office directory. Put ordinary library dependencies on the collection. `requires: ["opencode"]` checks for a selected logical provider, independently of what pnpm resolves. `integrations` and `access` name relative files inside the declaration folder. Keep setup declarative: collect registrations there and reserve writes for lifecycle hooks or commands. For plugin and panel registration see [OpenCode authoring](docs/opencode-authoring.md).

#### Functions return Effects

Every function a definition gives Office returns an [Effect](https://effect.website/docs): `setup`, `prepareSync` and its returned `publish`, `sync`, `fullSync` and each of its items' `run`, `check`, `up`, `down`, a command's handler and an integration's `setup`. Office runs it with three platform services, `FileSystem`, `Path` and `ChildProcessSpawner` (the SDK calls them `PackageServices`), so a package reads and writes files through `FileSystem` and runs processes with `ChildProcess` from `effect/process`, never through `node:fs` or `node:child_process`.

Each capability on a function's inputs that does work returns an Effect too: `exclude`, `updateExcluded`, `host.timers`' calls, and in `setup` `ctx.registry`, `ctx.providers.require` and every handle's `add`, such as `seeds.add`, `cron.jobs.add` and `tools.require`. `yield*` each one. An Effect only describes work, so one that isn't yielded never runs: a `seeds.add(ctx, …)` statement without `yield*` typechecks and adds nothing. In `setup` and an integration's `setup`, office notices: a setup that built such an Effect and never ran it fails its package, naming each one, such as `its setup built Effects it never ran: add to seeds; each needs yield* to take effect`. What only reads stays a plain value: `office`, `settings`, `args`, `entries(handle)` and `providers.selected(name)`.

Write a definition's own functions as arrows that return an Effect, as `sync` below, or pass a function of the package's whose parameters are typed. The arrow takes the types of its inputs, the decoded settings included, from the definition. `Effect.fn("…")(function* (inputs) { … })` in that place doesn't: its inputs are silently `any`. Keep `Effect.fn("<package>.<operation>")` for the package's own exported functions, whose parameters you declare.

A function fails with an error that has a `message`: `PackageError` from `@office/core/sdk` for a package that needs no error of its own, or a `Schema.TaggedError` of the package's. Office prints the message as the failure's one line, such as `office: <message>` for a command, so fail rather than throw. A file or process failure is the platform's error, whose message is Effect's wording, such as `PermissionDenied: FileSystem.writeFile (<path>)`.

```ts
// packages/notes/office.ts
import { Effect, FileSystem, Path, Schema } from "effect";
import { Package, PackageError } from "@office/core/sdk";

export default Package.define({
  settings: Schema.Struct({
    folder: Schema.String.annotate({ description: "The notes folder, relative to the office" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed("notes"))),
  }),
  sync: ({ office, settings, exclude }) => Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const folder = path.join(office.dir, settings.folder);

    if (!(yield* fs.exists(folder))) return yield* new PackageError({ message: `${settings.folder} is missing; create it or change the notes package's folder setting` });
    const names = yield* fs.readDirectory(folder);

    yield* fs.writeFileString(path.join(folder, ".index"), `${names.sort().join("\n")}\n`);
    yield* exclude([`${settings.folder}/.index`]);

    return [`indexed ${names.length} notes`];
  }),
});
```

A definition declares:

| Key | |
|---|---|
| `settings` | One `Schema.Struct` of the package's settings; see "Settings". Without it, the package accepts none |
| `commands` | Map of command names to `{ summary, usage?, aliases?, result }` or `{ summary, usage?, aliases?, run }`. Handlers get the current decoded settings, arguments and package capabilities. |
| `resolve(inputs)` | Optional. Refresh calls this to update the package’s resolutions before full sync. It does not deliver them. |
| `requireResolved(inputs)` | Optional. Read-only readiness check for `phase` (`sync`, `up` or `check`). During `up`, `inputs.compose` is the text of this package’s Compose definition selected for this run, including a held copy, or undefined without services. |
| `sync(inputs)` | Optional. Runs at each sync that switches and applies the package set with every selected package loaded, after every `setup`, with `{ office, machineData, entries, settings, exclude, updateExcluded }`. Succeeds with the lines to print, which sync shows under the package's name. See "Sync and check functions" |
| `prepareSync(inputs)` | Optional. Build and validate outputs in the package’s temporary `stagingDir` before switching deliveries. The inputs include staged entries and the install graph’s `resolutionKey`. Return `{ publish(syncInputs) }`: Office calls it after every ordinary sync hook, with delivered entries. Like `sync`, it can call `exclude(paths)` and return lines to print. |
| `fullSync(inputs)` | Optional. Work only a full `office sync` does, as a list of items `{ item, run(output) }`, each shown as a part of sync's progress; see "Full-sync work and access" |
| `check(inputs)` | Optional. Runs at `office check` with every selected package loaded, with the same inputs, `host`, whose timers it can only read: `host.timers.set` and `clear` fail there. Succeeds with results, each `{ level: "passed" \| "warning" \| "failed", message }`. It only reports: it must write nothing |
| `committed` | Optional. Folders directly under `.office/` that are committed, such as `.office/seeds/`: sync leaves each out of the block that keeps `.office/` out of Git |
| `setup(ctx)` | Optional. `ctx.settings` (decoded, defaults applied), `ctx.registry(handle)` to register a registry the package owns, and `handle.add(ctx, value)` to add to one. `ctx.providers.selected(name)` tests selection without loading the unscoped package name (such as `executor`); `ctx.providers.require(name, what)` fails when it isn't selected. See "Optional integrations" |
| `up(inputs)` | Optional. Runs at the end of `office up`, after the office's own work, with every selected package loaded, in loading order, with `{ office, machineData, entries, settings, host, updateExcluded, toolPostinstallFailed, upgrade, compose }`. `compose` is the same definition seen by `requireResolved`. `upgrade` is true for `office up --upgrade`. `updateExcluded` fails when the exclude block can't be edited; `toolPostinstallFailed(packageName)` says whether a package's tool hook failed in this run. Succeeds with the lines to print. One that fails stops the later ones and `office up` exits 1; what started stays up. See "Up, down and host timers" |
| `onboard(inputs)` | Optional. On every `office setup`, after `up` and before checks, providers first. Gets `{ office, machineData, entries, settings, interactive, ask, progress }`. Return nothing or `{ nextSteps: ["Open the dashboard at …"] }` for setup's closing report. A failure stops setup and names the package. See [package onboarding](docs/package-onboarding.md). |
| `down(inputs)` | Optional. Runs at the start of `office down`, in a shutdown process of its own, with `{ office, machineData, settings, host }` and no `entries`: no `setup` runs. It undoes what the package itself installed. The office's own shutdown runs after it in the `office down` process, whatever happened there |
| `namespace`, `secrets`, `spawns`, `servicesSetting` | See "Services" |
| `host.path` | Folders to add to PATH |
| `host.env` | Variables to set in the environment file, each a value or `{ value, when }` (see "Mise fragments") |

Command names and aliases are sequences of lowercase words (digits and dashes allowed). The longest matching route wins. The CLI reserves its own commands.

A command has one handler, and the type and the definition's check refuse both or neither:

- **`result`** succeeds with text, for a command whose output is data: a list, a file another program reads. That text, with a final newline added when it has none, is all the command writes on standard output (succeed with `{ exact: text }` to write the text exactly as it is, as `office secrets get` does with a value a caller reads whole), and only if the command succeeds: nothing for `""`, and nothing when the handler fails, sets a nonzero `process.exitCode`, or anything fails before the process exits. Whatever the package set prints while it loads (definitions, `setup`s, the processes they start) and what the handler prints itself go to standard error. The `cron` and `references` packages' listings are `result` commands; `office cron list > jobs` gets only the listing.
- **`run`** acts, for a command that runs a script, prompts or streams: its standard output, standard error and terminal are the caller's while it runs, and its exit status is the command's (`process.exitCode`), as `office cron run` passes on its script's. What the package set prints while it loads still goes to standard error.

Human-facing progress and messages from a `result` command, Clack's included, belong on standard error: print them with `console.error`, or give Clack `process.stderr` as its output, never the returned text.

A handler that fails, such as with `yield* new PackageError({ message })`, prints `office: <message>` on standard error and exits 1.

Project help and package commands use the installed graph and current selection. Fix invalid selections before running them. They do not wait for sync to pick up an edit.

To contribute a reference from `packages/notes/office.ts`, add `requires: ["references"]` to its declaration and use the public handle:

```ts
import { references } from "@office/core/references/handles";
import { Package } from "@office/core/sdk";

export default Package.define({
  setup: ctx => references.add(ctx, {
    name: "notes-manual", url: "https://example.org/notes.git", ref: "main",
    description: "Notes format and examples.",
  }),
});
```

A `setup` that adds one entry can return the `add` itself; one that adds several, or decides from its settings, yields each in an `Effect.gen`, as the example under "Cron" does. So that `office setup` reads the reference before the first clone, the package declares it in its access declaration too (see "References").

`references` is itself the handle: the provider registers it with `yield* ctx.registry(references)`, and a reader calls `entries(references)`. Each entry has a typed `value`, its `owner` (the adding package's name), that package's `namespace` and resolved `settings`, the current `folder` (staged during preparation), its stable delivery folder `root`, and verified `source`. Use `source.dir` to resolve modules from the installed collection. A workspace source names its `collection`; a Git source also names its locked `commit`. Office supplies every field but `value` from the adding package.

Define a handle with `Registry.define({ id, schema, key?, keyScope? })` from `@office/core/sdk`, whose `schema` is a `Schema.Struct` of an entry. The entry type readers get is the schema's decoded `Type`; the handle's `add(ctx, value)` takes its encoded side, so an adder can leave out a field the schema gives a default. Put a rule across fields in a check on the struct, `.check(Schema.makeFilter(entry => …))` returning `true` or the message, which is reported alone (`seeds: source or text: give exactly one`); declare a field that holds a function with `Schema.declare((value): value is Render => typeof value === "function")`. A rule across fields is checked when entries are gathered, not by `tsc` at the adder, even when `Schema.refine` narrows the type readers get. If an entry needs normalization, do it in a helper before adding.

```ts
// packages/notes/handles.ts
import { Effect, Schema } from "effect";
import { Registry } from "@office/core/sdk";

const Template = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/)),
  file: Schema.String,
  pinned: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
});

export const notes = {
  templates: Registry.define({ id: "notes.templates", schema: Template, key: template => template.name }),
};
```

The `notes` package registers it in its `setup` with `yield* ctx.registry(notes.templates)`, another package adds with `yield* notes.templates.add(ctx, { name: "meeting", file: "templates/meeting.md" })`, and a command reads `entries(notes.templates)`, each `value` with `pinned` filled in.

Handles match by ID. Use plain objects and arrays with enumerable data properties and finite numbers. After all setups, Office decodes each entry with its registry's schema, refusing a field the schema doesn't declare and applying defaults, then freezes the result, leaving functions untouched. Every reader shares those values. An unregistered registry fails the run. Decoding errors name the adding package, the registry, the key when available and the field. A `key: entry => entry.name` makes entries unique; a duplicate names both owners. `keyScope: "package"` limits uniqueness to the adding package; without `key`, equal entries are kept.

Expose registry handles on their own subpath, for example `@me/notes/handles`. Use the package ID for a single registry or `<package>.<things>` for multiple registries. Consumers import the handle and declare the provider ID in `requires`. Importing a handle never selects its provider.

**Sync and check functions.** Gather finishes before sync hooks see entries. Use `sync` for delivery work, `check` to report results without changing anything, and `fullSync` for additional work like refreshing checkouts. A failed selection or gather blocks publication. After publication starts a hook failure may leave changes in place; fix the cause and retry.

- **`fullSync(inputs)`** gets `{ office, machineData, settings, verbose }` and returns an Effect producing work items with unique names and `run(output)` Effects. Report progress with `output(line)` and return `{ ok: true, summary? }` or `{ ok: false, reason }`. A full sync runs this work after package publication. `office sync --packages` and `office packages update` skip it.
- **`access`** in declaration metadata names a module such as `./access.ts`. Default-export `Package.access(settings => [{ name, url, access: "read" }])` or use `"read-write"` for a working remote. It returns a list directly, using decoded settings. Setup checks these sources before cloning. This is separate from acquiring the collection itself.

**Up, down and host timers.** `up` uses the synced selection and calls package hooks during startup. `down` checks the recorded bindings of started packages; changing or removing their code can prevent a hook from running. Stop affected services before withdrawing a package with active shutdown work. See [recovery](#recover-an-applied-office).

`check`, `up` and `down` get `host.timers`, the office's systemd user timer code, scoped to the calling package, each call an Effect: `set([{ id, calendar, run }])` makes the package's timers equal the list, `clear()` removes them all, and `status()` reports what is installed for it, a service left without its timer included (`{ id, files, active, calendar, persistent, next?, last? }`, where `files` is `pair`, `timer` or `service`: with only the service there is no timer, so it is never active and has no calendar). A timer is named `office-<office>-<package>-<id>`, is persistent, and its service runs `office --office <dir> applied` and the recorded route in `run`, with the environment and Git identity an unattended run needs. A package can't reach another package's timers or any other unit; a same-named file office didn't write, or a unit systemd loaded from elsewhere, is refused, naming it, by `status()` too. `check` can only read. The `cron` package's `up` and `down` use it for its jobs.

Host timers use a fixed PATH that includes the office's Socket Firewall wrappers when enabled, applied tools, paths from packages, the launcher, and the user and system bin directories. Explicit directory and port overrides still describe which profile and ports the timer should use.

**OpenCode address.** `office.opencode` is absent without a managed server. Otherwise it supplies `url` for the host, `containerUrl` for containers and `directory` for the server's session folder.

Package commands also receive `selected`, the IDs in the evaluated selection (including packages without registry entries).

**Machine folder.** Each of a package's own functions and commands gets `machineData`, the package's folder on this machine: `data/<package>/` in the office's state folder, outside the office's folder and never committed. It is for what the package keeps for this machine only, such as values it generates. Office doesn't create it, and a package never gets another package's folder or any other part of the state folder.

**References.** `Standard({ references: { entries: [...] } })` configures the owner's read-only checkouts. A package can contribute its own through `references.add` as above.

Its `sync` writes `.office/data/references/resolved.json`, listing each reference with its owner: `office.ts` for the settings' own, first, then each package's in the order they were set up; a name given twice fails that sync, naming both. Its `fullSync` reads that file and makes one item per reference: a missing checkout is cloned shallow at its ref into a staging folder beside it and moved into place; a present one is checked against its declared origin, then fetched shallow at its ref, into no ref of its own whatever its fetch configuration maps, and checked out detached. A folder that isn't a checkout of its own, a link, a checkout whose origin isn't the declared URL (a local path compared as Git reaches it), or one without a commit that holds files is named and left alone; move it aside yourself to adopt a different source. As with Git, a relative file remote is relative to the checkout. `office references update`, which its daily job `package.references.update` runs, does the same work from the same file. Its OpenCode plugin lists the file's references in every session, as the `references` instruction entry, read again at each prompt. Its `check` reports a record that doesn't read, a missing checkout, a folder that isn't a checkout and an origin that isn't the declared one, offline. Git runs in a process group of its own, so an interrupted update stops its transport too. Its access declaration declares each of its own entries `read`; a package that adds a reference declares that reference in its own access declaration, as `aws` does for Floci. Empty contributions and deselection withdraw listings but keep the checkouts. No lock keeps two updates of one checkout apart.

`aws` contributes `floci` while its emulator is on. If the office already declares it, keep your declaration with `source_reference: false` on the package, or remove your declaration to adopt the built-in reference, then sync.

### Optional integrations

For a provider used only when selected, declare an adapter by logical ID on the consumer:

```ts
// packages/chatgpt-routing/declaration.ts
import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const Routing = Package.declare(import.meta.url, {
  id: "chatgpt-routing",
  description: "Route selected tools to Executor.",
  integrations: { "mock-executor": "./executor.ts" },
}, definition);
```

The adapter file must exist even if the provider is absent. The provider's public handles are a separate import. For a working pair see [GitHub's declaration](packages/github/declaration.ts) and [its Executor integration](packages/github/executor.ts).

The package keeps one settings schema for everything, the integration's options included. Its base `setup` rejects settings that need a provider the office doesn't select, with `ctx.providers.require`:

```ts
// packages/chatgpt-routing/office.ts (abridged)
const Routes = Schema.Struct({
  gmail: Schema.Literals(["off", "direct", "executor", "both"]).pipe(Schema.withDecodingDefaultKey(Effect.succeed("direct"))),
});

const Executor = Schema.Struct({
  app: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  name: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("chatgpt"))),
});

export default Package.define({
  settings: Schema.Struct({
    routes: Routes.pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
    executor: Executor.pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  }).check(Schema.makeFilter(({ routes, executor }) =>
    // Gmail through Executor needs the app: there is no fallback to the direct route.
    executor.app || (routes.gmail !== "executor" && routes.gmail !== "both") || { path: ["executor", "app"], issue: "must be true while routes.gmail is executor or both" })),
  // The app is an explicit request: without its provider, fail rather than fall back to the direct route.
  setup: ctx => Effect.gen(function* () {
    if (ctx.settings.executor.app) yield* ctx.providers.require("mock-executor", "executor.app");
  }),
});
```

```ts
// packages/chatgpt-routing/executor.ts
import { Effect } from "effect";
import { mockExecutor } from "@team/mock-executor/handles";
import { Package } from "@office/core/sdk";
import type definition from "./office.ts";

export default Package.integration<typeof definition>()({
  setup: ctx => {
    const { routes, executor } = ctx.settings;

    return executor.app ? mockExecutor.apps.add(ctx, { app: executor.name, tools: routes.gmail === "executor" || routes.gmail === "both" ? [{ name: "gmail.search", readOnly: true }] : [] }) : Effect.void;
  },
});
```

- **When it runs.** Declaring the module is enough: office runs it once per gathering whenever the provider is selected, and never imports it otherwise. Running it enables nothing by itself: its `setup` reads the package's settings and adds only what they ask for, possibly nothing. The package decides its routes: additive (both offered, as `gmail: both`), exclusive (only through the provider, as `executor.app: true`, whose base `setup` fails naming both packages when the provider isn't selected, rather than using another route) or automatic (a setting with no default, `Schema.optionalKey`, as `review-kit`'s `skills`: left out, the skill is offered exactly while `skills` is selected; `true` requires `skills`; `false` turns the offer off). Cross-field rules, such as a route that needs the app, belong in the schema, so they fail before any setup. An old definition with an `integrations` key fails with the ordinary unknown-key error.
- **What runs.** Each active integration receives its consumer's decoded settings and contributes under that consumer's ID. A provider selected later in the generator still counts. Use `ctx.providers.require(id, setting)` when an option requires that provider.

- **Withdrawal.** When settings stop asking an integration for something, or its provider is deselected, what it added is gone from the next gathering; the provider's own sync reconciles what it delivered. A skill offer is one: with `skills` selected, turn `review-kit`'s offer off and remove `review-checklist` from `skills`'s `enabled` in the same edit; sync then removes its link. Turning only the offer off leaves an enabled ID no source offers, which the skills package refuses.
- **Types.** `Package.integration<typeof definition>()` types `ctx.settings` through a type-only import. Make the provider's types available through a declared dependency or peer. Selection and module resolution are separate.

### Settings

Declare a `Schema.Struct` in `Package.define`. The package call accepts its encoded input; `yield*` returns the decoded settings. Use plain, finite JSON data for both. The definition and integration receive decoded values.

```ts
import { Effect, Schema } from "effect";
import { Package } from "@office/core/sdk";

const Port = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }));

export default Package.define({
  namespace: "floci",
  settings: Schema.Struct({
    port: Port.annotate({ description: "The loopback port" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(4566))),
    storage: Schema.Literals(["memory", "persistent"]).annotate({ description: "Storage mode" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed("memory"))),
    source_reference: Schema.Boolean.annotate({ description: "Include the source checkout" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
    region: Schema.optionalKey(Schema.String.annotate({ description: "The AWS region; without it, the emulator's own" })),
  }),
});
```

- **Defaults.** A field with `Schema.withDecodingDefaultKey(Effect.succeed(value))` is filled in when `office.ts` leaves it out; `Schema.optionalKey` makes one that may stay absent; any other field is required. Annotate the type with its description, then add the default, as these examples do. A list or a nested struct takes a default the same way, such as `Effect.succeed([])`.
- **Decoded before setup.** Unknown fields and missing required values fail selection. Use the intended types: `"4600"` is not a number. Put cross-field rules in a schema check.

- **Typed.** `ctx.settings` and a command's `settings` are the struct's decoded `Type`, with no annotation or `as const`: here `{ readonly port: number; readonly storage: "memory" | "persistent"; readonly source_reference: boolean; readonly region?: string }`. A package that declares no settings has none to read.
- **Delivered.** Sync publishes the resolved settings, booleans included, in the office's applied settings snapshot (see "Applied settings"). Each top-level setting whose value is text, a number or true/false reaches the package's compose file as `<NAMESPACE>_<NAME>` (here `FLOCI_PORT`), in capitals with other characters as `_`; lists, objects and null don't. A value holding a single quote or a line feed fails, naming the package and the setting.
- **System setup opt-in.** A system recipe's setting must be a `Schema.Boolean` field whose default is `false`. Only `true` set in `office.ts` turns the recipe on.
- A secret can't have the variable of a setting the schema declares, whether `office.ts` sets it or not.

Before removing OpenCode from `office.ts`, run `office opencode withdraw` to remove its delivered plugins, retained generations, desktop panels and Git exclusions.

To withdraw a package with running services, run `office down` first. Remove the selection, run `office sync`, then `office up` to restart the remaining services. If you also remove a dependency, update the workspace and root manifests together and run `office install --resolve` first. Keep owner data and service state separate from managed package copies.

### Packages in the core collection

The following are available from `@office/core`; the selection decides which are active.

| Package | Does |
|---|---|
| `office` | A core package, in every office: folder guidance, which names the office's absolute root so office-provided relative paths resolve from any repository or worktree (`office instructions [folder]` prints it), the `compact_session` tool, and the `office` and `office-package-creator` skills |
| [`opencode`](packages/opencode/README.md) | OpenCode installation, configuration, plugin and panel delivery, and the `opencode-plugin` and `opencode-sessions` skills |
| `executor` | Owner setup, credentials, checks and app deployment. With OpenCode its plugin connects every session to the `office-executor` MCP server, registers the `executor` skill and lists the apps; it deploys the office's `executor-apps/`, the apps other packages offer and the catalog apps it lists, on `office up` and with `office apps deploy`, and reports their problems in `office check`; see "Executor apps". `office init` adds it |
| [`knowledge`](packages/knowledge/README.md) | Lists the office's `knowledge/` articles, with their descriptions and how to look things up in them, in every session, refreshed on each prompt; its `knowledge-base` skill is for changes. `office init` adds it |
| [`artifact-share`](packages/artifact-share/README.md) | The user asks an agent to share something; it goes in the office's `artifacts/`, which a workflow publishes as a GitHub Pages site with an index page. The site may be public, even for a private repository |
| [`design`](packages/design/README.md) | The office runs its own [Doop](https://github.com/kgoedecke/doop) design canvas as package services, and every session reaches it as the `doop` MCP server, with an agent key a person creates once; with `executor_app: true` and the `executor` package selected, sessions reach it through Executor instead, as the `doop` app the package offers |
| [`github`](packages/github/README.md) | Every session reaches GitHub's remote MCP server as the `github` MCP server, with a token the owner stores encrypted in the office, optionally with only GitHub's read tools; with `executor_app: true` and the `executor` package selected, sessions also reach GitHub through the `github` Executor app the package offers |
| [`atlassian`](packages/atlassian/README.md) | Register Atlassian's remote MCP server with OpenCode and install the Teamwork Graph CLI (`twg`) with its TWG, Jira and Confluence skills. MCP and CLI use separate OAuth logins. With Desktop, browse Jira sprints and backlogs and open related GitHub pull requests. |
| [`datadog`](packages/datadog/README.md) | Register Datadog's remote MCP server for the organization's site with OpenCode and install Datadog's `pup` CLI (a shared tool the package requires). MCP and CLI use separate logins. |
| [`agent-desktop`](packages/agent-desktop/README.md) | Operate native Windows apps in the signed-in desktop session through a local OpenCode MCP server on WSL |
| [`hex`](packages/hex/README.md) | Connects a WSL office to [Hex](https://anoma.ly/hex), Anomaly's voice dictation app on Windows: `hex` on PATH in WSL, Hex's read-only meetings MCP server and a `hex` skill in sessions, Hex's `opencode-in-wsl` Labs switch turned on so Hex uses the office's OpenCode server, and optionally Hex's speech model |
| [`baku`](docs/baku.md) | Headless Blender through the `ba` CLI and its upstream OpenCode skill, with optional managed Windows Blender and Cycles HIP rendering from WSL. |
| [`browser`](packages/browser/README.md) | Browser automation: agent-browser (a shared tool the package requires) drives a headless Chromium, and Browse drives the user's own Chrome, installed once and self-updating; each an MCP server where it applies, with a skill saying which to use when. `office init` adds it |
| [`commit-hooks`](packages/commit-hooks/README.md) | pre-commit (a shared tool the package requires) and git's pre-commit hook in the office's clone, which `office up` installs, so commits run the hooks in `.pre-commit-config.yaml`; `office check` warns when the hook isn't working. `office init` adds it |
| [`secret-scanning`](packages/secret-scanning/README.md) | gitleaks (a shared tool the package requires) wherever agents work; with `commit-hooks` selected, it seeds a `.pre-commit-config.yaml` whose gitleaks hook blocks commits that contain secrets. `office init` adds it |
| [`aws`](packages/aws/README.md) | The AWS CLI (a shared tool the package requires), and as options the AWS SAM CLI, the AWS CDK CLI and a local AWS emulator: with `emulator: true` the office runs [Floci](https://github.com/floci-io/floci) and its web console as package services, and every session gets the `floci` skill, to test against AWS APIs without a real account |
| [`fanout`](packages/fanout/README.md) | Sessions fan work out to many subagents from one Code Mode script and get one compact result back: sets OpenCode's `experimental.codemode_agents` flag for the managed server, which gives `execute` scripts `agent()` and `llm()`, and its plugin registers the `fanout` skill, the office's pattern for a batch of workers |
| [`skills`](packages/skills/README.md) | The `skill-creator` skill in OpenCode and standalone skills enabled by ID and delivered into `.agents/skills/` |
| [`typescript-lint`](packages/typescript-lint/README.md) | Its OpenCode plugin registers the `typescript-lint` skill: a read-only checkpoint after JavaScript or TypeScript edits that runs oxlint with Cloudflare's preset, type-aware through tsrs, against any project; oxlint and tsrs are shared tools the package requires |
| `systemd` | Native systemd user units that packages ship or render with `systemd.userUnits.add`, installed, held, upgraded and removed by `office up` and `office down`; see "Host services" |
| [`desktop`](packages/desktop/README.md) | Compiles a native Windows application from selected packages’ Rune pages, installs it for the current Windows user and hosts their API on WSL with `systemd`. Workflows contributes a page when both packages are selected. |
| [`claude`](packages/claude/README.md) | Claude Code in the office: its native launcher, `~/.local/bin/claude`, installed by Anthropic's own installer and updated daily by `claude update`, and the office launcher whose settings and session hooks give Claude Code sessions the office's instructions (see "Native Claude Code in the office") |
| [`chatgpt-apps`](packages/chatgpt-apps/README.md) | Use linked ChatGPT connectors through OpenCode or Executor with the host’s Codex login. Requires `systemd`. |
| [`codex`](packages/codex/README.md) | Codex's standalone launcher, `~/.local/bin/codex`, installed by OpenAI's own installer, and updated daily by `codex update` |
| [`warming`](packages/warming/README.md) | Keeps the prompt cache of idle main sessions on the models it lists warm: just before the cache would expire, a short keep-alive turn, within a window after the owner's last prompt |
| [`workflows`](packages/workflows/README.md) | Keeps the office's repeatable procedures as workflows in `workflows/<id>/skill/SKILL.md`: skills left out of the model's skill list, found with its `workflow_search` tool and loaded with the `skill` tool, which asks the owner first unless the workflow says `metadata.office/approval: allow`; its plugin also scopes typed tools to the active workflow, orchestrates model calls, writes per-run usage and compaction metrics, registers `write-workflow` and offers permission-checked `workflow_inspect` without activation |
| [`scratch`](packages/scratch/README.md) | Tells OpenCode sessions how to use a separate `scratch/` subfolder per task, clean up temporary files and preserve evidence elsewhere. No automatic cleanup. |
| [`worktrees`](packages/worktrees/README.md) | Puts the office's Git worktrees in `worktrees/` at its root: sets OpenCode's `worktree.directory` there, tells every session where they go and how to name them, and `office check` warns about leftovers and an unignored `worktrees/` |

The `opencode` package hides Claude Desktop’s account-synced skills in `~/.claude/skills/synced` by default. Other skills under `~/.claude/skills` still load. Set `ignore_claude_synced_skills: false` to include synced skills. `ignore_skill_folders` adds more folders to exclude and defaults to `[]`. Put both settings under `opencode` in `Office.Standard`, or pass them directly to `Office.OpenCode`:

```ts
yield* Office.Standard({ opencode: { ignore_skill_folders: ["~/.agents/skills/unwanted"] } });
```

`office check --verbose` reports each ignored folder under `package opencode` using the last synced settings. Edits to `office.ts` take effect after `office sync`.

Each folder is an absolute path, one starting with `~` (the home of the server the sessions run on), or one relative to the office root; a folder that doesn't exist hides nothing. After `office sync`, the package's plugin removes every loaded skill whose file is inside one of them, at any depth, from the sessions of the root and every folder below it, while skills beside the folder still load. Nothing lists skill IDs: OpenCode reloads its skills when a folder changes and the plugin removes them again on each load, so a skill added to the folder later never appears, and removing a folder from the settings brings its skills back on the next sync, without a restart either way. A removed skill is gone from the server's skill list for the office's folders, so it is neither offered to the model nor loadable by ID there; sessions outside the office are unaffected.

The removal goes by folder alone: a skill in an ignored folder is removed whatever skill of the office or of a package has its ID. Which of two skills with one ID OpenCode keeps is its own; `office check` says which loads while OpenCode runs.

### Applied settings

`office settings get <package-id>` prints JSON from `.office/runtime/settings.json`. It reads the published snapshot, including schema defaults, without importing owner or package code. From another directory, use `office --office /path/to/studio settings get opencode`. A missing entry is an error. Check `office status` separately if the last sync failed.

```sh
office settings get opencode | jq -r '.server.url'
```

In TypeScript use `readAppliedSettingsAs(office, id, Settings)` from `@office/core/sdk/applied-settings`. Standalone readers can watch the global snapshot with `watchAppliedSettingsAs`. A bundled OpenCode plugin is bound to the settings and files of **its own delivery**. Its settings watch emits once and `watchPackageFolder` is empty. Resolve assets with `packageFolderOf(import.meta.dirname, id)`; never construct a path through the current working directory or a mutable package copy. A held plugin keeps the old settings and assets until OpenCode loads the replacement. Read live credentials, tool lookups and owner content through their own interfaces. See [the plugin example](docs/opencode-authoring.md#write-the-plugin).

### Seeds

A seed is a file a package lays down once in the office, which is the owner's from then on, such as a folder's `AGENTS.md` or a workflow. The core `seeds` package does it, and a package declares each seed in its `setup`:

```ts
import { Effect } from "effect";
import { Package } from "@office/core/sdk";
import { seeds } from "@office/core/seeds/handles";

export default Package.define({
  setup: ctx => Effect.gen(function* () {
    yield* seeds.add(ctx, { destination: "notes/AGENTS.md", source: "guidance/notes.md" }); // a file
    yield* seeds.add(ctx, { destination: "notes/examples", source: "starter/examples" });   // a folder, like cp -r
    yield* seeds.add(ctx, { destination: "notes/active/.gitkeep", text: "" });              // text
  }),
});
```

- `destination` is a path relative to the office, outside `.office/`, and may come from a setting. Each seed has exactly one of `source`, a file or folder in the package (a folder lays down every file under it, hidden ones included, below `destination`), or `text`. Both or neither is refused when the packages load, with `seeds: source or text: give exactly one`; `tsc` doesn't catch it at the `add`. A file keeps its mode and text is written 0644, whatever the umask; a file that was already there keeps its own.
- Nothing is found by folder name: a package that calls `seeds.add` for nothing has no seeds, whatever folders it has. List `"seeds"` in `requires`.
- Sync lays each declared file down once. Before writing, it stores the seed's bytes as `.office/seeds/<sha256>`, and after, it records a receipt in `.office/seeds/receipts.json`: the package and the SHA-256 it wrote, or `"existing": true` for a file that was already there, which is kept. Sync never creates a file for a path with a receipt again, so a file the office deletes stays deleted, on a fresh clone too. Receipts are sorted by path, one per line, so a commit's diff shows one line per changed receipt. The store keeps a `.gitattributes`, `* -text -filter -ident -working-tree-encoding`, so Git never converts a stored seed or the receipts. Commit `.office/seeds/`; office never deletes a stored seed.
- **Every declaration is checked first.** A source that doesn't exist, leads outside its package or through a link below the package's folder, a destination in `.office/`, outside the office or through a linked folder, two declarations of one file (from two packages or one), or a file where another declaration needs a folder: any of these stops sync, naming the package and the path, before a single seed file, stored seed or receipt is written. Each declared destination is checked even when its folder holds no file, and a path with a line break or NUL is refused; a clash is named even where the office's own files also stand in the way. A declaration of the wrong shape (both or neither of `source` and `text`, or an unknown key) is refused when the packages load, so no new package set is published; the others are found once the files can be read, after the set has switched, which stays switched. A receipts file that isn't valid JSON of the right shape, or isn't a file (a link, dangling or not, included), stops sync, `office check` and both commands, naming it, and is never replaced: restore it from Git.
- **A write that fails** part-way (disk, permissions) keeps the receipts of the files already written and stops sync naming the path; the next sync carries on. If the receipts file can't be written either, sync gives that error too, after the path's.
- **Nothing is deleted.** When no selected package declares a path that has a receipt any more, because its package dropped the seed or was removed from `office.ts`, sync leaves whatever is at the path, without looking, says `left in place: <path> (package <name> no longer seeds it)`, and drops the receipt. Cleaning up is the owner's. A package selected again finds its files without receipts and marks each as already there; settle the ones you want updates for. A file you deleted before deselecting it is created again.
- **A path that changes hands** in one sync, one package dropping it and another declaring it, loses the first receipt; the file, if there, is marked as already there for the second, which never replaces it on the first's receipt.
- **A package that can't be read** in a sync (one that couldn't be fetched) stops every seed in that sync: with it unread, a dropped seed can't be told from one that wasn't loaded. The next sync that loads every package applies the changes.

### When a package changes a seed

Each sync, for every receipt whose package still declares its path, compares three things: the seed the receipt's SHA-256 names (in `.office/seeds/`), the package's seed now, and the office's file. Nothing about the outcome is stored; it is worked out again on each run, by sync, `office check` and the `office seeds` commands alike.

| Package's seed vs receipt | Office's file | Sync |
|---|---|---|
| Same | Anything | Nothing |
| Different | Same bytes as the stored seed | Stores the new seed, replaces the file (by rename, with the seed's mode) and records the new SHA-256: `updated <path> …` |
| Different | Same bytes as the new seed | Stores and records the new seed; the file is unchanged |
| Different | Deleted | Stores and records the new seed; the file stays deleted |
| Different | Other bytes | Leaves the file and the receipt; reports it as pending, with `office seeds diff <path>`, on every sync until settled |

Bytes are compared exactly, so a file whose line endings a checkout changed counts as different and is offered rather than replaced. A receipt marking a file as already there (`existing: true`) has no stored seed and is never offered. When the stored seed is missing, isn't a file (a folder or a link) or doesn't hash to its name, sync leaves the file, the receipt and whatever is in the store, and names the seed to restore (removing what isn't a file first): `git checkout -- .office/seeds/<sha256>` when it was committed, or, if it never was, copy the file as office laid it down (for an unchanged file, the office's file) to `.office/seeds/<sha256>`; `seeds diff`, `seeds settle` and `office check` give the same advice, and the two commands refuse that path. A folder or a link at a seeded path (or a path through a linked folder) counts as other bytes: it is pending and never replaced.

For a pending file, `office seeds diff <path>` shows both sides: what the package changed and what you changed, each against the seed office laid down, so a rule you deleted shows as your deletion rather than as new guidance. It ends with:

```text
Keep owner deletions deleted, including package rewrites of deleted rules or sections.
If nothing else applies, leave the file unchanged and settle.

When you have dealt with it:
  office seeds settle <path>
```

Merge what you want into your file, then run `office seeds settle <path>`: it stores the package's current seed and records it in the receipt, leaving the file as it is, so the path is current until the package changes the seed again. Settling without editing declines the update; settling a file sync would replace because it is unchanged declines the replacement, and the file stays as it is. Nothing else makes an edited file current. Earlier seeds stay in the store. Commit `.office/seeds/` and your file.

### Declaring a provided secret

A package that needs a secret a person provides, such as an API key it can't generate, declares it in its `setup`, so it can depend on settings, with `secrets.add` from `@office/core/secrets/handles` (list `"secrets"` in `requires`):

```ts
setup: ctx => Effect.gen(function* () {
  if (ctx.settings.opencode_mcp ?? !ctx.settings.executor_app) yield* secrets.add(ctx, {
    name: "DOOP_AGENT_KEY",            // the package's namespace in capitals, as for its settings' variables
    label: "Doop agent key",           // what office secrets set shows
    guide: "In Doop, Settings → Agent keys: create one named after the office. It starts with dpk_.",
    pattern: "^dpk_",                  // optional: the value must match it
  });
}),
```

The name starts with the namespace in capitals with `_` for `-`, and can't be one of its generated secrets or a setting's variable; a generated secret comes only from the definition's `secrets` field. The owner stores the value with `office secrets set <package> <name>`, and `office check` warns while it is missing (see "Provided secrets"). With `env: true` it is an environment secret instead: kept in the managed server's secrets file and injected into the server's environment, where every session's shell can read it. Prefer `readSecret` whenever the package's plugin or script can read on demand.

A package's services get a provided secret with `service: true`. Before any service changes, `office up` decrypts it from wherever it is kept, the owner's store or, with `env: true` as well, the server's file. It writes the value, exactly as stored, to a mode-600 file of its own in the secrets package's machine folder (`<state>/data/secrets/service/<package>/`, mode 700). The package's compose file reads the file's path as `${<NAME>_FILE}`, a variable that wins over the shell's like the package's settings, so `<NAME>_FILE` can't be a setting's variable. Mount it as a Compose secret, and have the service read its `…_FILE`:

```yaml
services:
  vault:
    environment:
      VAULT_PASSWORD_FILE: /run/secrets/vault-password
    secrets: [vault-password]
secrets:
  vault-password:
    file: ${VAULT_PASSWORD_FILE}
```

A service secret that isn't provided, or can't be decrypted here, stops `office up` before anything changes, naming the `office secrets set` command. The file's name carries a digest of the value keyed by this machine, so a new value is a new path: after `office secrets set`, plain `office up` recreates the service with it. `office down` deletes the files, so the plaintext exists only while the office is up. Like a generated secret on disk, it is readable by the office's user; it stays out of every process's environment and out of `docker inspect`. The file belongs to that user with mode 600, so the service must read it as root or as the same uid.
A plugin or script reads it with `readSecret(officeRoot, { package, name })` from `@office/core/secrets/applied` (`effect`, Node's built-ins and `@office/core/tools/applied` only, so a plugin bundle carries it). It runs the office's applied SOPS directly, with the process's age identity, and never fails: it succeeds with `{ state: "ready", value }`, a `Redacted` value exactly as stored; `{ state: "missing" }`, from the file's plain key names, without decrypting; or `{ state: "locked", reason }` when the office's SOPS isn't ready or this machine can't decrypt the file. It waits for SOPS, so it can't run in a transform's synchronous callback: decrypt in the plugin's effect, again for each element of `watchSecret(officeRoot, package)`, which follows the file through a write in place, a replacement, a removal and the creation of `secrets/` and `secrets/provided/`, and serve the value it holds. The `design` package's plugin does this with Doop's agent key.

### Tools

`machine.mise.toml` and `.office/mise/` are machine-wide; every `mise.toml` is folder-scoped:

| File | Applies | Who changes it |
|---|---|---|
| `machine.mise.toml` at the office root | The whole machine | The office, freely: tools, versions and mise settings (except `minimum_release_age` under `[settings]`, which the office's environment sets from `minimumReleaseAge` and so overrides; a tool's own `minimum_release_age` still wins for that tool; see "Socket Firewall"). One line is the office's bootstrap: `pnpm`, the one version `office install` runs. Socket Firewall isn't one of its tools: office installs it itself. Every office command reads it, so a TOML error in it stops them all until it is fixed. Sync never rewrites it |
| `.office/mise/<package>.toml` | The whole machine | Sync alone: a package's mise setup (host install, tasks, system setup), rewritten on every sync |
| `mise.toml` at the office root | The office folder | The office: what the office repository itself needs |
| `repos/<name>/mise.toml` | That working repository | The repository |
| A repository's `mise.toml` | That repository | The project |

`.office/` is the tool's; what you edit is at the root. Each file's header comment says which kind it is, `machine.mise.toml`'s and the root `mise.toml`'s each naming the other. `office init` writes a starter `machine.mise.toml`.

mise loads neither `machine.mise.toml` nor `.office/mise/` where they are (it reads `mise.toml`, `mise.<env>.toml` and a few other names in a folder, not these), so the machine-wide files apply only through links in mise's global conf.d: `office sync` makes them, once you agreed in `office setup` (see "Machine"). Without the links the files apply nowhere, so `office check` fails without consent. Through the links they are global config, in every folder alike, the office's included: `machine.mise.toml` wins over the packages' fragments everywhere, and a `mise.toml` (the office's, a working repository's) wins over both in its folder, as project config wins over global. mise does load `mise/config.toml` and `mise.toml` in place below `.office/`, so `config` and `mise`, like `machine`, are reserved package names.

A package that needs a CLI requires it with `tools.require` from `@office/core/tools/handles`: a shared tool (below). A requirement gives the exact version the package was tested with; that is a floor, while newer versions are the office's choice (`office bump`). There is no maximum: a package can't cap a tool's version, and an exact pin in `machine.mise.toml` holds a shared tool at `office bump`'s selection.

**Shared tools.** A shared tool is declared through the `tools` package, which keeps the release a package needs apart from the one installed: `import { tools } from "@office/core/tools/handles"`, then `tools.require(ctx, { name: "npm:@fission-ai/openspec", minimum: "2.1.0", bin: "openspec" })` in `setup` for a tool mise installs by its own backend, by a mise registry short name such as `bun`, an alias, or a backend-qualified name, at the exact version the package was tested with, naming each executable it exposes. No package registers an npm release or an installer for it. A package that installs a tool itself declares it once with `tools.provide(ctx, { name, versionSetting, install: mise.task("stage-cli"), releases, bin })` (`mise` from `@office/core/mise-integration/handles`): its setting `versionSetting` holds the exact version, `install` names a task in its own `mise.toml`, and `releases` is a function returning its trusted release list, `[{ version, published, digests: { <bin>: "sha256:<hex>" } }]`, `published` an ISO 8601 time with a zone. Office calls the function from the entry when it checks or applies the tool. In a `setup`, `yield*` each: it adds the declaration and succeeds with a handle naming the tool, which has an installed path only once a version is activated on this machine. A `tools.require` statement without `yield*` requires nothing, and still typechecks unless its handle is used. For example, a package that needs a CLI, Bun only while an optional feature is on, and a tool it stages itself:

```ts
import { Effect, Schema } from "effect";
import { mise } from "@office/core/mise-integration/handles";
import { Package } from "@office/core/sdk";
import { tools } from "@office/core/tools/handles";
import { releases } from "./releases.ts"; // () => [{ version, published, digests: { widget: "sha256:<hex>" } }]

export default Package.define({
  settings: Schema.Struct({
    helper: Schema.Boolean.annotate({ description: "Install the host helper" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
    version: Schema.String.annotate({ description: "The widget release to install" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed("1.2.3"))),
  }),
  setup: ctx => Effect.gen(function* () {
    yield* tools.require(ctx, { name: "npm:agent-browser", minimum: "0.43.0", bin: "agent-browser" });

    if (ctx.settings.helper) yield* tools.require(ctx, { name: "bun", minimum: "1.4.4", bin: "bun" });
    yield* tools.provide(ctx, { name: "widget", versionSetting: "version", install: mise.task("stage-widget"), releases, bin: "widget" });
  }),
});
```

The task is native mise, in the package's own `mise.toml` beside its definition; it writes each executable into `$OFFICE_STAGE_DIR` for `$OFFICE_TOOL_VERSION`:

```toml
[tasks.stage-widget]
run = "bun scripts/stage-widget.ts"
```

- Requirements are grouped by the tool they stand for, from the office's mise's registry (read offline, without config files): a short name or alias stands for the first backend the registry lists, so `bun` and `core:bun` are one tool, with one floor (the highest minimum), every executable they name, and every consumer.
- Before anything is published, sync refuses, naming everyone involved: a name the registry doesn't know, a tool two packages provide, a provider's version below a minimum, an executable a consumer requires of a provided tool its provider doesn't stage, and one executable claimed by two tools. For a required tool, it also refuses a `machine.mise.toml` entry under any of its names that isn't one exact version (`latest`, a list, `prefix:…`), has fewer release parts than a minimum (mise reads `1.4` as a prefix of several releases), names the tool twice, or pins it below a minimum. A hold must be written in a form office can leave out of what mise loads line by line, such as `bun = "1.4.5"`, `'bun' = …`, `"core:bun" = { version = … }`, a dotted key or a `[tools.bun]` table. Any short-name entry is refused while mise's registry can't be read, since it might hold a required tool. `office up` starts nothing while such a problem stands. The owner's other `machine.mise.toml` entries are left alone.
- `office bump` selects one release per tool and records it in `office.lock`'s `tools:` section by backend, such as `core:bun: { version: 1.4.4 }`. It writes one planning `mise.toml` in a throwaway folder, with the office's `minimum_release_age` under `[settings]` and, on a tool's line, its consumers' strictest age where that differs: `tools.ages` for a package in `Standard` replaces the office's for that package. mise's config, data and cache folders are beside it and none of the caller's `MISE_` variables apply, so no global or project config, tool or install of the machine reaches the plan. One `mise upgrade --bump --dry-run` there, behind the office's Socket Firewall, decides every release, including what a missing publication date means; its warnings are printed. A tool `machine.mise.toml` pins exactly is held at that pin, once mise lists that release; exact pins aren't age-filtered. A selection meets every minimum or records nothing, never lowers a recorded release, and installs nothing. `office.lock` records the version and policy binding: mise verifies the artifact itself when `office up` installs it.
- Before `office sync` publishes a package set, a tool whose recorded release no longer serves it (none yet, below a raised minimum, or off the owner's hold) gets an eligible one recorded in `office.lock` the same way, for those tools only; nothing is installed or activated, and a sync whose tools are all served asks mise nothing. When none can be selected, nothing is published and `office.lock` stays as it was. Until `office up` has installed Socket Firewall, a tool with no release yet is left for `office up` to record, and a recorded release that no longer serves stops the sync.
- `office up` first checks, before it starts any service, what it would refuse from this machine's files and the providers' lists alone (below). After Socket Firewall and the machine-wide mise files, it records what is still missing the same way, then installs and activates (`src/features/tools/apply.ts`), working from `office.lock` and the providers' settings. Every step of one command (registry, planning and staging) runs the office's private mise in `host-tools/bin/mise` when installed, otherwise the first mise on PATH outside the office's wrappers and mise's shims. It runs the selected binary by its real absolute path and reports it (`shared tools: mise <version> at <path>; runtimes from …`). The selected binary must report exactly the mise the office applied (`applied.json`'s, which `office up --upgrade` moves to `tools.mise`; before anything is applied, `tools.mise`, else the release's default); a different version is refused without trying another copy, so a bump of `tools.mise` waits, reported as pending, until `office up --upgrade` applies it. Sync, check, bump and plain `office up` don't install, replace or repin a mise for the shared tools; `office setup --install-deps` and `office up --upgrade` install the office's own copy in host-tools (see "The office CLI's tools"). Planning and staging run it only behind the office's own Socket Firewall, never bare: while sfw is turned off (`tools.sfw.enabled` is false in `office.ts`) or isn't installed at `host-tools/bin/sfw`, sync leaves a tool with no release yet unselected and refuses to publish against a recorded release that no longer serves, `office bump` and `upgrade-tools` ask mise nothing, and `office up` fails when it has anything to select or stage, saying why; an isolated run gets the folders of the node and pnpm the host's own toolchain resolves (mise's choice in the office's folder, else PATH outside the shims and the office's Socket Firewall wrappers), and the bin folder of its Rust toolchain (the sysroot of the `rustc` that `mise exec` runs in the office's folder, so the toolchain `machine.mise.toml`'s `rust` line selects rather than whatever rustup's proxies default to), first on its PATH. The office owns these runtimes; Office stages none of them. A mise tool installs fresh into a new data folder of its own under the state folder (`tools/managed/<tool>/<version>-…/`), never one an earlier install used, from a throwaway folder with no other config, its downloads, pnpm store and cargo home and build folder throwaway too, behind Socket Firewall: mise installs the exact release and verifies it as its backend does (checksums, signatures or attestations where the backend has them); office adds no checksum, signature or publisher check of its own and switches none of mise's off. Any failure of mise's, its verification or a missing prerequisite such as a runtime an npm tool needs included, fails the stage with mise's own error, and nothing else is tried. An npm tool installs with pnpm, which waits its consumers' age for every dependency. A `cargo:` tool builds with that Rust; in an office whose host gives none it fails before mise runs, naming the tool and saying to add a `rust = "<version>"` line to `machine.mise.toml` and install it with `mise install rust`: `office up` stages the shared tools before it installs the machine-wide files, so a newly added `rust` line isn't installed yet when they stage. Every path mise names for the install and its executables must be inside that new folder. A provided release installs only when its provider's list states a publication time that parses and isn't in the future, at least as old as the strictest age of the provider's package entry and every package requiring the tool (each package’s `tools.ages` override, else the office’s); this holds for the owner's explicit version too, since a provider's list is the only publication metadata there is. A provided tool's task must be its own package's (`mise tasks info` names a file in that folder); it runs behind Socket Firewall in that package's real folder, the only config mise reads there, with the applied tools first on PATH, with `OFFICE_TOOL_NAME`, `OFFICE_TOOL_VERSION` and an empty `OFFICE_STAGE_DIR`; each executable it leaves must be a regular file matching the release list's digest before the folder becomes `tools/provided/<tool>/<version>/`, the tool's name encoded so that no two tools share a folder. A version's folder already there is used only while it still matches; anything else there, or a link on the way, is refused, never replaced. Plain `office up` installs a tool with nothing applied, or an executable a consumer now names that its applied version doesn't expose yet, and leaves one applied at another version as it is, reported as pending; `office up --upgrade` switches it. A tool no selected package requires any more leaves PATH; its highest applied version stays recorded. Before anything is staged, a release missing from `office.lock`, below a minimum, off the owner's hold or older than the highest version ever applied refuses the whole run. Versions compare as SemVer does, except that a prerelease identifier of letters then digits orders by its number after its letters, so tsrs's daily `7.1.0-beta.tsrs10` comes after `7.1.0-beta.tsrs9`. A requirement whose minimum is a prerelease, such as `7.1.0-beta`, lets mise select prereleases of that tool (mise's `prerelease = true`); mise itself picks the newest by SemVer, which puts `tsrs9` above `tsrs10`, so to move past that, hold the release in `machine.mise.toml`. Every change is staged first; one failure activates nothing. Activation prepares a generation, `tools/generations/<id>/`, with `applied.json` (each tool's version, its identity, the names its consumers require it by, and each executable's path and SHA-256 as staged, beside the highest version ever applied of every tool) and `bin/`, a link per applied executable, then switches the one link `tools/current` to it, so the record and PATH change together; the generation it replaced is removed, and nothing else. Those SHA-256 sums identify what was activated and show drift; they don't show who published it. Every `office up` checks each applied executable that stays active: one that is missing, changed or, by its real path, outside the tools folder refuses the run, naming it with what was activated, and nothing is switched or replaced; restore the file, or move the tools folder aside for `office up` to install afresh. The CLI's own lookups (`office check`, setup, gh) refuse such an executable the same way rather than run another copy. A refusal or failed stage switches nothing and stops `office up` with a failing status: a refusal before any service starts; a failed stage after starting any containers and recording the applied runtime pins, and before mise's install of the machine-wide files, the host timers, the managed server and the packages' `up` functions. Nothing is rolled back.
- A handle resolves through the applied record: a package's script or plugin yields `resolveTool(officeRoot, { name, minimum, bin })` from `@office/core/tools/applied` (`effect` and Node built-ins only, so Bun runs it as delivered and a plugin bundle leaves `effect` to OpenCode), which finds the office's tools folder through `.office/runtime/tools.json`, written by sync. It needs no services and never waits, so a plugin's synchronous callback can run it with `Effect.runSync`. It succeeds with `missing` before activation, `upgrade-pending` with the applied version when that is below the caller's minimum, whatever else is on PATH, `ready` with the applied path, version and identity, `drifted` with the identity activation recorded and a message when that executable is missing, changed or outside the tools folder (never another copy in its place); only `ready` holds an executable. It fails with an `AppliedToolsError` naming the file when the office's records can't be read.
- What runs is only what is applied: the environment file puts `tools/current/bin` before mise's shims, and a package's tasks and install hooks in its fragment put it first on their PATH. The `office` package requires the CLI's own tools (SOPS, age with age-keygen, gh) this way, so the CLI runs them from there once applied, and `office setup` then neither proposes nor installs them; on a new machine, before `office up` has applied any, `office setup --install-deps` still installs `packages/office/floors.ts`'s versions with mise so the office can start. `office up` installs the shared tools before it runs `mise install` for the machine-wide files, so a package's install hook finds the applied Bun. Shared tools never go in a fragment, and while `machine.mise.toml` holds some of them, sync links not the file but writes a copy into mise's global conf.d without those entries, checked to parse as the owner's file without them, so mise never activates a desired version; `machine.mise.toml` itself is left as it is. `office upgrade-tools` (and its daily job) leaves those holds alone, printing each one (`machine.mise.toml holds tool bun at 1.4.5, which the packages require, so upgrade-tools leaves it as it is`), and bumps the shared tools' desired releases as `office bump` does, installing nothing, and prints what the selection said, mise's warnings included, whether or not it succeeded; with `--commit` it commits `office.lock` with the rest, unless `office.lock` has uncommitted changes.

#### Tool postinstall scripts

A `tools.require` declaration can include `postinstall: "scripts/collect-skills.sh"`. `office up` runs it after applying and installing tools, before package `up` hooks. It runs from the office root with `bash` for `.sh`, or the applied `bun` for `.ts` (the package also requires `bun`). A `.ts` script that imports `effect`, as [the example's](examples/generated-skills/packages/spec-kit/scripts/spec-review.ts) does, gets the office's own install of it, at the version office pins.

The applied tools go first on `PATH`; `OFFICE_TOOL` is the applied path of the first executable named in `bin`, and `OFFICE_ROOT` is the office root. `HOME` is unchanged. The script chooses where to write; the recommended `OFFICE_PACKAGE_DATA` is `.office/data/<package>/`, reserved from Git and left alone by sync.

Office records a successful run in `.office/data/<package>/.postinstall.json`, per tool. A changed applied tool release or executable identity, changed script contents, or settings applied by `office sync` make it run again. Without a receipt it runs even if the tool was already installed. A failed script warns and is eligible to retry; `office up` continues. `office tools postinstall [<package>] [--force]` runs the same scripts on demand, with `--force` ignoring the receipt. Run `office up` or `office sync` afterward to deliver any new skill folders.

#### Mise fragments

A package's mise setup, when it has one, goes in its own fragment, `.office/mise/<name>.toml`, which stays out of Git and which the office never edits: sync writes it whole and rewrites it on every sync, and deletes it when the package has no setup in this office or leaves `office.ts`. The file's first line names the package; sync never touches a file in that folder whose first line doesn't name one of its packages, refuses to write a package's setup over such a file, and links only its own (`office check` reports any other file there: move its tools to `machine.mise.toml`).

The `mise-integration` package exports tasks, install-once hooks and native bootstrap recipes. Import `mise` at module scope with `import { mise } from "@office/core/mise-integration/handles"`. The import resolves from the office, including for local and pinned Git packages. See `packages/browser/office.ts` for a settings-gated install and independent Chrome recipe. A task-only package can `yield* mise.tasks.add(ctx, { name: "audit", description: "Run audit", script: "scripts/audit.sh" })` without a tool requirement. Each task runs as `<package>:<name>`. Installs claim the `destination` they manage, independently of their readiness marker. Native `bootstrap.files` entries also claim their paths. Conflicting destinations stop publication; Office does not infer what a shell script writes.

A selected package's `host: { path: ["bin"] }` adds those folders to PATH in the environment file (see "Socket Firewall"). A `~/…` path is relative to the home folder, `/…` is absolute, and other paths are relative to the package. Folder names hold letters, digits and `. _ @ + -`; `..` cannot be a path segment.

Its `host: { env: { TOOL_HOME: "/opt/tool" } }` sets those variables there, after the release ages, as single-quoted text without expansion; a value is text, a number or true/false. Names office sets itself or that change how a shell runs (`PATH`, `HOME`, the release ages, `OPENCODE_DISABLE_AUTOUPDATE`, `OFFICE_*` and others) are refused. A variable has one setter: two packages that would both set one, through `host.env` or an applying system recipe's `env`, stop publication with a line naming the variable and both packages, and `office check` reports it under machine destinations. Both `path` and `env` reach what sources the environment file: terminals, the managed OpenCode server and the packages' host services. Cron jobs' timers get the packages' PATH folders but not their variables or shell port overrides. Jobs that call Executor read `url` and `envFile` from `.office/executor/connection.json` in the office folder.

A package that handles Zsh activation and the office environment itself can register `yield* mise.startup.add(ctx, { shell: "zsh", script: "init.zsh" })`. One package can claim Zsh. Setup offers to source this file from the package root after sync and only edits the startup file with consent.

Register an install with `yield* mise.installs.add(ctx, { name, description, script, destination, ready, executable })` in `setup`. The `script` is a package-relative Bun script, and `destination` and `ready` are home-relative paths. Sync writes a mise `postinstall` hook that runs the script when `ready` fails `test -x` (or `test -f` for `executable: false`), and a `<package>:<name>` task that runs it unconditionally. Both find the office from the real path of the linked fragment and put the office's applied tools first on PATH. The hook runs after `mise install`, and `office check` uses the same readiness test. An executable install is expected to stay current without the hook, updating itself as Browse does or through a job of its package's, as `claude` and `codex` run their vendors' updaters; a regular file stays as installed until the task runs again.

`office check` reports, on the package's line, a fragment that differs from what sync writes, and whether what a host install creates is there.

Register a system recipe in `setup`:

```ts
yield* mise.recipes.add(ctx, {
  name: "chrome",
  setting: "system_chrome", // a boolean setting whose default is false
  description: "Google Chrome Stable from Google's apt repository, for agent-browser",
  platforms: ["ubuntu-24.04-amd64-wsl", "ubuntu-26.04-amd64-wsl"],
  prepare: "scripts/google-chrome-apt-source.sh", // optional
  verify: "scripts/verify-system-chrome.sh", // optional
  bootstrap: "system/google-chrome.toml", // [bootstrap.…] tables without hooks
  ready: ["/usr/bin/google-chrome-stable"],
  env: { AGENT_BROWSER_EXECUTABLE_PATH: "/usr/bin/google-chrome-stable" },
});
```

It applies when its setting is on and the machine matches `platforms`: `/etc/os-release`'s `ID` and `VERSION_ID`, the architecture, and `-wsl` when the kernel names Microsoft. `ubuntu-24.04-amd64` covers native Ubuntu and WSL; `ubuntu-24.04-amd64-wsl` covers only WSL (`OFFICE_SYSTEM_PLATFORM` overrides detection for tests and scratch offices). Sync adds the bootstrap tables to the fragment, along with a hook for `prepare` when present. It writes `env` to the environment file as single-quoted text, without expansion. Reserved variables such as `PATH`, `HOME` and `OFFICE_*` are refused; a variable another package also sets stops publication (see "Mise fragments").

**Only `office setup` applies it, and only on a yes in a terminal**: `office sync`, `office up` and the cron jobs only write files the user owns, and office never runs sudo itself. A block's `prepare` script answers `--check` without sudo, network or changes: exit 0 when a run would change nothing, 100 with one line per change. Its optional `verify` script proves the setup works as agents get it.

In an office that manages its machine, after consent and sync, `office setup` asks mise what the office's own files would still change: each applying block's `prepare --check`, its `ready` paths, and `mise bootstrap plan` over the packages' fragments and `machine.mise.toml` alone (a scratch `MISE_CONFIG_DIR` whose `conf.d` links only those, an empty system config folder, run from `/`), so `[bootstrap]` resources of your own mise config, another tool or a project are never planned or applied. `machine.mise.toml`'s `[bootstrap.packages]`, such as the headers a tool builds against, count without any package's block.

- Nothing pending: it says so and asks nothing, with no sudo.
- Something pending, in a terminal: it lists it and asks; on yes it runs `mise bootstrap --only packages,files --yes` in the same scope from your terminal, where mise and the prepare scripts ask for sudo themselves, then checks again and fails setup unless nothing is left. On no it goes on and says to rerun `office setup`.
- Without a terminal it applies nothing, even when the machine record holds consent from `office setup --manage-machine`: consent to manage the machine's links isn't consent to sudo.

This runs before `office up`, so tools that build against the system packages find them. After `office up`, setup runs each applying block's `verify` in a fresh shell that has sourced only the office's environment file (`env -i` with `HOME`, `USER`, `LOGNAME`, `LANG` and `PATH=/usr/bin:/bin`), and fails if one fails. `office check` fails the package's line while a `ready` path is missing, naming `office setup`, and notes (without failing) a setting that is on where the block doesn't apply. Turning the setting off removes the setup from the fragment (and the fragment, when nothing is left) and its variables from the environment file; what it installed stays, as mise removes no packages, files or sources.

On a new machine `office setup` (with `--install-deps` on a machine without mise) does it in one run: consent, sync, the system step, `office up` (tools, then the managed OpenCode server's first start, with the environment file already complete), package `onboard` hooks, the verify scripts, and `office check`. On a machine whose office already runs, enabling a package's system setup is: change `office.ts`, then `office setup`. Its `office up` rewrites the managed unit but restarts nothing; when the running server predates the current settings (its environment file, unit or secrets), setup offers to restart that unit alone (never `office up --upgrade`, never another process, never a pin) and waits until a new process serves the current settings. Declined, or without a terminal, the server keeps serving as before, and `office check` shows the restart as pending, a warning rather than a failure; rerun `office setup` to restart it. From a terminal inside the managed server, such as an OpenCode session's, the restart is queued in a job of its own as setup's last step, and that terminal closes with the server.

### The office CLI's tools

A tool the CLI itself runs belongs to the CLI; `machine.mise.toml` is for your own choices. The `office` package requires the minimum versions from `packages/office/floors.ts` for SOPS and age (encrypted secrets), and gh (GitHub logins and sources) through `tools.require`. They are shared tools: `office bump` (and `office upgrade-tools`) records their desired releases in `office.lock` and `office up` applies them (see "Shared tools").

The CLI runs the shared tool applied on this machine that exposes the command (see "Shared tools"). Until one is applied, the newest copy mise installed (found with `mise ls` and `mise which --tool`, run from `/` without config files: no shims, PATH entry, link or consent needed, so it works the same from your terminal, cron jobs, systemd timers and CI), on PATH or left in host-tools by an earlier release serves, and `office check` says which.

| Program | Installed by | Where | Version |
|---|---|---|---|
| mise, for the CLI | `office setup`, using a mise on PATH that reports the version only if no office copy is installed; `office up --upgrade` for a bumped `tools.mise` | `$XDG_DATA_HOME/office/host-tools/bin/mise` (`~/.local/share/office/…`) | The version the shared tools run: the applied one, else `tools.mise` (see "Shared tools"), checked against `office.lock`'s SHA-256 on linux-x64 and the release's elsewhere |
| SOPS, age, gh | `office up`, as shared tools, and `office setup` before any is applied | The office's state folder (`tools/`), which the CLI and, through the environment file, agents share; `office setup`'s, mise's own install folder | `office.lock`'s `tools:` section; `office setup`'s, the package's starting versions |
| `host-tools/bin/gh` | `office setup` | A link to that gh | The path `gh auth setup-git` writes into git's credential helper, which stays the same across versions |
| sfw | `office install` when missing, and `office up` | `$XDG_DATA_HOME/office/host-tools/bin/sfw` | `office.lock`'s `sfw` (the launcher's own before `office pin`), checked against its SHA-256 for this platform; `office up`'s, the applied one (see "Socket Firewall") |
| pnpm | `office install`, by mise | mise's install folder | `machine.mise.toml`'s `pnpm` line |

Without a managed mise, the CLI and the wrapper look in `~/.local/bin`, standard system directories, then absolute PATH directories in sorted order. They skip the office's own wrappers and mise's shims, and prefer native binaries to scripts.

`office setup` asks first (`--install-deps` says yes unattended; one yes covers mise and the tools), then installs the tools with one `mise install sops@… age@… gh@…`, from `/` without config files and behind Socket Firewall, which `office install` installed (with the firewall off in `office.ts`, mise itself). That selects nothing anywhere: the tools apply in a folder only through the office's links. The very first setup needs SOPS and age before you have agreed to the machine links, and has them, since the CLI finds them without links. Once the office's copies are installed, setup removes what earlier releases installed privately in host-tools (their `sops`, `age` and `age-keygen`, and `host-tools/mise/`) and points `host-tools/bin/gh` at the office's gh.

A pin of one of these tools in the office's own files (the root's `mise.toml`, or `machine.mise.toml`) is yours, so office never edits it. Where the root's `mise.toml` applies, agents can run another version than the CLI does: `office check` names each such pin, with its file, so you can remove it unless it holds the tool back on purpose.

### Machine

Several offices can share a host, but only one can hold its machine-management claim. What it writes outside its folder and its state follows these rules:

1. **Whole files only.** The office writes files it owns and never edits yours (the one exception is the `plugins` list for desktop panels, see "Panels"). It never replaces a path it didn't write: sync reports it instead.
2. **Named.** Each file is named `office-<name>-…`; a real file starts with a marker line.
3. **Recorded.** The machine record, `$XDG_DATA_HOME/office/machine.json` (`~/.local/share/office/machine.json`), lists each file: its path, its kind (a link, or a file with its SHA-256), the package it belongs to (or the office itself) and what it points at. It names the office that manages the machine, by name and folder. An office in another folder that needs machine files or units is refused, naming the owner; an office with the same name whose recorded folder no longer holds it is the same office moved, and sync moves the record and relinks.
4. **Consented.** The record exists only after you say yes: `office setup` asks, and `--manage-machine` says yes unattended. An office that needs no machine files or units needs no consent. When it needs them but lacks consent, sync reports what to run and `office check` fails.
5. **Undone.** Sync removes a link when its file goes (a package's fragment removed, or `machine.mise.toml` deleted), and stops and removes the OpenCode unit when `managed` goes. `office sync --release-machine` removes every file with the record, so setup asks again before the next write. `office down` stops what runs and leaves installed files. A file changed since the office wrote it stays, reported.
6. **Checked.** `office check` has a line per file: present and correct, changed, missing, or a dangling link (mise skips one silently, and every shim then fails with "No version is set"); a failure when this office needs machine management and another office holds the claim.
7. **No root, no apt.**

| Machine files | Written by |
|---|---|
| Links in mise's global `conf.d` | `office sync` |
| `env.sh` and the Socket Firewall wrappers in the office tool's data folder | `office sync` |
| `~/.config/systemd/user/office-<name>-opencode.service` (or under `$XDG_CONFIG_HOME`) | `office up` with `opencode.server` in `office.ts`; systemd creates the enablement link |

Sync links each package's fragment in `.office/mise/` and `machine.mise.toml` into mise's global conf.d (`$MISE_CONFIG_DIR/conf.d`, else `$XDG_CONFIG_HOME/mise/conf.d` or `~/.config/mise/conf.d`) as `office-<name>-1-<package>.toml` (a package's setup) and `office-<name>-2-machine.toml`, with no dot before `.toml`, since mise reads `<name>.<env>.toml` in conf.d as a fragment for that `MISE_ENV` only (office and package names are lowercase letters, digits and dashes). mise loads that folder by name and the last wins, so these come after ordinary fragments such as `10-….toml`, and `machine.mise.toml` after the packages' files, so it wins over them; a global `config.toml` still wins over every fragment, and a project's config over everything global. Links, not copies, so an edit or a bump applies at once. Linked files load from any folder with no trust step, as global config; that trusts only the linked files, not the office folder, whose own `mise.toml` files `office up` trusts. A `mise.lock` in the office doesn't apply through the links: global tools use mise's one global lock, and the office pins exact versions. Never set `MISE_GLOBAL_CONFIG_FILE` where agents or the office's tools run: it switches global fragments off, and `office check` warns when it is set.

`OFFICE_MACHINE_RECORD` (the record's path), `OFFICE_MISE_CONFIG_DIR` (the mise config folder whose conf.d gets the links) and `OFFICE_MACHINE_DIR` (the office tool's data folder, for the environment file and the Socket Firewall wrappers) replace those locations for tests and scratch offices; a scratch office that runs mise also sets `MISE_CONFIG_DIR` to that folder.

### Modes

OpenCode runs on the machine itself (a workstation, WSL, a VPS) and has what that machine has, the user's desktop Chrome through Browse among it. Compose services run in Docker containers.

### Panels

A package can add a tab to the OpenCode desktop app's session side panel. Its `gui/` holds the source, a `package.json` with its build dependencies and the built bundle, such as `gui/dist/gui-experimental.cjs`, which is committed; the package registers that bundle in `setup` with `opencode.panels.add(ctx, { file })` from `@office/core/opencode/handles` ([registering assets](docs/opencode-authoring.md)), and a bundle it doesn't register gives it no panel. Building is the package's own script, typically Vite with `@opencode/plugin/gui/vite`. A panel can also add to the app's own views, such as the warming package's button in the session header (a `Slot` at `session.header`). The panel shows for sessions on any server and reads its data over RPC from the package's plugin on the session's own server (`props.session.server.client.rpc(...)`), so the plugin registers the RPC and the panel and plugin share its definition.

The app loads a panel only from its own sidecar server, which reads the config of the machine the app runs on. So for each package with a panel, `office sync`:

1. Works out that machine: this one on Linux or macOS; Windows when it runs in WSL (recognised by the kernel or its interop entry, with Windows' folders asked of `cmd.exe` and mapped with `wslpath`). When Windows can't be reached it says why and goes on.
2. Copies the bundle into the panel's own folder there, `%LOCALAPPDATA%\office\gui\<name>\` on Windows or `~/.local/share/office/gui/<name>/` (`$XDG_DATA_HOME`) on Linux and macOS. Windows sees no file changes under `\\wsl.localhost`, so the folder is on Windows' own disk. Beside it go a generated `package.json` that names the plugin `office-<name>` and exports only `./gui-experimental`, so the sidecar never runs the package's server half, and `office-panel.json`, recording the bundle's SHA-256 and the office that installed it.
3. Adds the folder's `file://` URL to `plugins` in that machine's `opencode.json` (`%USERPROFILE%\.config\opencode\`, or `~/.config/opencode/`; `opencode.jsonc` when that is the file there), changing nothing else in it, comments included, or nothing at all when the result wouldn't parse to the same configuration plus that entry. The sidecar watches the bundle and its config and reloads open windows within seconds.

`office check` reports each panel: installed, registered and this office's build. The install is per machine, so offices that share a panel replace each other's copy and the last sync wins; check names the office that installed a different build. When a package leaves `office.ts`, its panel stays installed, since other offices may use it: inspect the app’s `plugins` list before removing a shared bundle.

While building a local package's panel, `office opencode gui dev <name>` watches the bundle the last sync applied for it and installs each new build, beside the package's own watch build; it runs no package code. `OFFICE_APP_CONFIG_DIR` and `OFFICE_APP_PANELS_DIR` together replace the app machine's config and panels folders, for tests and scratch offices.

### Services

A package can add containers with a `compose.yaml` at its root. `office up` adds each package's file to the compose project `office-<name>`, in package-name order. The owner's root `compose.yaml` merges last and can override a package service, including `executor` (for example, its `restart` policy). A package whose service requires Executor declares `requires: ["executor"]` and can use `depends_on: [executor]` across includes.

```ts
// packages/notes/office.ts
import { Effect, Schema } from "effect";
import { Package } from "@office/core/sdk";

export default Package.define({
  settings: Schema.Struct({
    title: Schema.String.annotate({ description: "The app's title" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed("Notes"))),
    port: Schema.Int.annotate({ description: "The loopback port" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(41500))),
  }),
  secrets: {
    NOTES_AUTH_SECRET: { generate: "hex", bytes: 32 },
    NOTES_ENCRYPTION_KEYS: { generate: "base64", bytes: 32, prefix: "k1:" },
  },
});
```

```yaml
# packages/notes/compose.yaml
services:
  notes:
    build: .                       # the package's folder
    environment:
      AUTH_SECRET: ${NOTES_AUTH_SECRET}
      ENCRYPTION_KEYS: ${NOTES_ENCRYPTION_KEYS}
      TITLE: ${NOTES_TITLE}
      OPENCODE_URL: ${OFFICE_OPENCODE_URL}
    ports:
      - "127.0.0.1:${NOTES_PORT}:3000"
  notes-db:
    image: postgres:18
    volumes:
      - notes-data:/var/lib/postgresql
volumes:
  notes-data:
```

- **Names.** Every service, volume, network, config and secret the file defines is named after the package's namespace, `<namespace>` or `<namespace>-*`. The namespace defaults to the package's name. For example, `design` sets `namespace` to `doop` in its package definition, so its services are `doop` and `doop-db`. Namespaces use lowercase letters, digits and dashes. So packages can't define or change `opencode` or each other's services: a service namespace can't be `opencode`, and two packages in an office can't claim the same one, which `office check` reports on both packages' lines and `office up` refuses, naming both.
- **Ports.** Every published port binds `127.0.0.1`: `"127.0.0.1:<port>:<port>"`, or `host_ip: 127.0.0.1` in the long syntax. `network_mode: host` is refused. `office check` reports a file that breaks these rules on the package's line, and `office up` refuses to apply it, naming each problem.
- **Paths.** Relative paths (a `build` context, a bind mount, an `env_file`) are the package's folder: `office up` includes each package's file with that folder as its project directory, while the owner's `compose.yaml` resolves paths against the office folder on both startup and shutdown.
- **Variables.** Besides the office's variables (see "Runtime"), a package's file gets its settings as `<NAMESPACE>_<SETTING>` (the names in capitals, any character but letters and digits as `_`; `title` in `notes` is `NOTES_TITLE`) and its secrets. The applied settings are authoritative: the Compose launcher reads the generated `settings.env` into its environment, overriding shell variables and making the same values available to the office's compose file. Secrets remain scoped to the package's include; shell variables can override them.
- **Resources the services create.** A service given the Docker socket (an emulator starting containers, a CI runner) creates containers, networks and volumes that aren't part of the compose project, so `docker compose down` leaves them. If it labels them, declare the label in the definition as `spawns: { label: "<key>=<value>" }`: one label, letters, digits and `. _ -`, not a `com.docker.` key, its value holding `${OFFICE_NAME}` once (the only variable, replaced with the office's name) and the namespace as a part between `-`, `_` or `.`, such as `floci_namespace=office-${OFFICE_NAME}-floci`, so it can't match another office's or package's resources. `office down` then removes every container with the label, running or stopped, before stopping the services, so none keeps Compose from removing the office's network, and every network with the label after. Volumes with the label stay, as the package's own volumes do. `office check` warns about containers and networks with the label while the package's services are stopped.
- **On a setting.** A package whose services are optional names the boolean setting that turns them on as `servicesSetting` in its definition, such as `servicesSetting: "emulator"`. While that setting is anything but `true`, `office up` and `office check` treat the package as having no `compose.yaml`: none of its services start, and a later `office up` stops those it ran and sweeps its `spawns` label at once, without `--upgrade`, keeping their volumes. Turned back on, its current file applies as a new package's would, without the volume backup `office up --upgrade` takes, so an off-and-on cycle can move a package to a newer compose file with no backup of its volumes. A `servicesSetting` that doesn't name a boolean setting the package declares fails the definition. The setting gates only the compose file; gate the rest of the feature (its plugin, tools, references) in `setup`.
- **Secrets.** Any installed package can declare `secrets` in its definition, with or without `compose.yaml`: values office generates. (A secret a person provides, such as an API key, is declared with `secrets.add`; see "Provided secrets".) Each variable declares `bytes` random bytes (16 to 1024) as `hex` or `base64`, with an optional fixed `prefix`. Its name starts with the namespace in capitals with `_` for `-` (`NOTES_`) and can't be a setting's variable. `office up` generates only missing values, before it starts any service, in the `secrets` package's machine folder, `<state>/data/secrets/generated/<name>.env` (mode 600), which Compose reads; it never prints them. To rotate one, delete its line and run `office up`. Consumers opt in: `office secrets get notes NOTES_AUTH_SECRET` writes just that declared value, without a trailing newline, for a pipe or a service. It does not generate a missing value.

To decrypt a SOPS file instead, `office secrets decrypt secrets/example.enc.yaml` writes the full document as JSON using the host's age identity. Run secret-display commands in your own terminal, not in an agent transcript. `office executor credentials` remains the dedicated owner-login command.

The `secrets` commands need a working selection. Before installation, or while a package fails to load, read a secret without office: run SOPS with the office's age identity, `SOPS_AGE_KEY_FILE=~/.config/sops/age/keys.txt sops decrypt --output-type json secrets/example.enc.yaml` (leave out `SOPS_AGE_KEY_FILE` for SOPS's standard identity; a provided secret is in `secrets/provided/<package>.enc.json`), and read a generated value from its file, `grep '^NOTES_AUTH_SECRET=' <state>/data/secrets/generated/notes.env | cut -d= -f2-`.

`office up` runs the copy of each package's file it last applied, `<state>/packages/<name>/compose.yaml`, as it runs the versions it last applied:

- When there is no applied copy, plain `office up` applies the package's current file without a backup. This includes adding a package back after sync removed its applied copy.
- When a package's file changes, `office up` says so and keeps running the applied copy; `office check` shows it as pending. `office up --upgrade` stops that package's services, backs up each named volume its applied file declares to `backups/` (printing where each went), then applies the new file.
- If Docker cannot inspect an old backup volume by its exact name, the upgrade stops with the old definition still applied. The Docker CLI cannot distinguish a missing volume from denied access by exit code, so even a genuinely absent volume blocks this upgrade. Check the Docker context, inspect permission and storage driver. If data was lost, recover the original volume from a verified backup before retrying `office up --upgrade`. If the volume never existed, keep the upgrade pending and review the applied definition and storage history with the operator; there is no automatic skip.
- If you remove a package with applied services while the Compose project is running, sync asks you to run `office down`, then `office sync`. Sync removes the deselected package's applied copy. Stopping alone keeps applied copies so restarting still respects the upgrade gate. Its volumes and secrets stay, so adding it back finds its data.
- When a package's `servicesSetting` turns off, the next plain `office up` stops its services and removes its applied copy; a change waiting for `--upgrade` is dropped with it, and nothing is backed up.
- `office down`, `office check` and every other command use the same applied files as `office up`.

Only the compose file is snapshotted, and a changed `spawns` label waits with a pending compose file: a package that builds from files in its own folder builds from the current files whenever Compose rebuilds. Packages can enforce a downgrade guard in `requireResolved`, as Executor does. Settings aren't gated: `office up` passes the current ones. `office sync` says when a pulled-in package's copy adds or changes a `compose.yaml`, because its services run on this machine's Docker.

### Host services

With the official `systemd` package selected, a package can run a service under the host's systemd user manager. Supply the unit text with its `ExecStart`, restart policy and any other directives. List `"systemd"` in `requires` and register the unit in `setup`:

```ts
import { Effect } from "effect";
import { Package } from "@office/core/sdk";
import { systemd } from "@office/core/systemd/handles";
import { tools } from "@office/core/tools/handles";

export default Package.define({
  setup: ctx => Effect.gen(function* () {
    const cli = yield* tools.require(ctx, { name: "npm:greeter", minimum: "1.2.0", bin: "greeter" });

    // A unit file shipped in the package, restarted when the applied greeter changes.
    yield* systemd.userUnits.add(ctx, { id: "greeter", file: "units/greeter.service", restartWhenChanged: cli });

    // A unit rendered at office up from this office's and machine's facts, restarted when its script or bundle changes.
    yield* systemd.userUnits.add(ctx, {
      id: "bridge",
      render: facts => `[Unit]\nDescription=Bridge\n\n[Service]\nType=exec\n${facts.launch("bridge/start.sh")}\nRestart=on-failure\n\n[Install]\nWantedBy=default.target\n`,
      restartWhenChanged: ["bridge/start.sh", "bridge/dist/main.js"],
      ready: async ({ pid, facts }) => /* a local, authenticated request to the process */ pid > 0 && facts.dir !== "",
    });
  }),
});
```

`render(facts, entries)` returns the unit's text directly or as an Effect with FileSystem. It can use the same registry entries as a lifecycle hook, for example to fingerprint the code of a service’s contributors. `ready` returns a boolean or a promise of one.

The unit is installed as `office-<office>-pkg-<package>.<id>.service`. `render` runs at `office up`: `facts.office` and `facts.dir` describe the office and the package's folder, `facts.machineData` is the package's machine data directory, `facts.launch(script)` gives `Environment=` and `ExecStart=` lines for a script in that folder, and `facts.executable(cli)` gives a stable path to an executable of a tool in `restartWhenChanged`. Each tool must come from a handle the package requires or provides. The text can't include `Also=` or `Alias=`, which would enable other units or link this unit under other names.

`facts.launch(script)` captures the office name, directory and profile paths, puts the launcher directory, `~/.local/bin`, mise's shims and Bun's bin ahead of the user manager's PATH, and disables mise auto-install. At startup the recorded machine environment is sourced only if the recorded office name and directory match and the file's digest is correct. Office requires machine consent before bringing up package units. For units using `facts.launch`, the verified environment digest is part of the launch revision.

Office keeps one receipt per unit in `<state>/systemd/<unit>.json`, and nothing else may be in that folder: a file named for another office's or the kernel's unit, or a link, stops `up` and `down` before any unit is touched. A receipt holds its owning package, the SHA-256 of the bytes it wrote, and the revision last verified ready, which combines those bytes with the applied identity of each tool and the SHA-256 of each file in `restartWhenChanged`, with the systemd invocation that served it.

- **Plain `office up`** installs, enables and starts a missing or stopped unit. It leaves a running unit whose definition and launch inputs are unchanged alone, without a reload or restart, and checks that it is still ready; a running unit whose definition or inputs changed, or whose process isn't the invocation office verified (systemd's `Restart=`, a reboot or a manual restart started it), is reported as `pending:`, not ready. So is a verified unit whose file is still office's bytes but whose systemd view is stale (the file touched, or a drop-in removed since office refused it): `office up --upgrade` reloads the user manager, checks the unit again (a drop-in or shadowing file the reload brings in is refused) and verifies the same process, without restarting it.
- **`office up --upgrade`** writes a changed definition and reloads the user manager before restarting the unit. A change to launch inputs alone restarts only that unit, without rewriting it or reloading, unless systemd still needs a reload, such as after one that failed. Shared tools stage before any unit changes, so a failed stage leaves the running unit on its old executable. A unit whose tool isn't the verified applied release is held while running, and isn't started otherwise.
- **Ready** means systemd runs a new main process from exactly the recorded file, with no drop-in or pending reload, and the package's `ready` probe, if any, answers for that PID, which is still the main process of the same invocation afterwards; a probe that throws or returns false is not ready, and `office up` fails naming the unit, even when nothing changed. The receipt drops its verified revision before office starts or restarts the unit, and only a ready unit's receipt takes the new revision and invocation, so a unit that didn't serve stays pending, even after its inputs go back to the last verified ones. A failure stops `office up` after it records the versions the containers now run, before the managed OpenCode server and the packages' `up` functions.
- **Ownership.** Office refuses, naming it, a destination whose file it didn't write, a file changed since office wrote it, a unit systemd loads from another file and a unit with drop-ins (except drop-ins systemd still lists after they were deleted, which its next reload drops); it checks every destination before changing any, and again, after any reload, just before it starts or restarts one, as a reload can bring in a drop-in or a file that shadows it.
- **Removal.** A unit no package declares any more, and every recorded unit on `office down` or `office sync --release-machine`, is stopped, disabled and deleted, unless its file changed, or is gone while systemd still has the unit loaded or running: office then keeps its receipt and says so. Once a missing unit is stopped and unloaded, office removes the enablement links `systemctl enable` made for it in the unit folder's `.wants`, `.requires` and `.upholds` folders, and refuses, keeping the receipt, a link of its name that points anywhere else. `office down` still stops managed OpenCode when it refuses a unit, then fails.

`office check` reports each unit, whether or not any containers run: installed as office wrote it, active, ready by the same look `office up` takes, or with a pending definition, launch change or unverified process.

See [Applied package commands](docs/applied-commands.md) for restarting one running unit from a package upgrade command.

### Office's plumbing stays out of Git

Git holds what you author: `office.ts`, optional `packages.ts`, `config/`, project manifests, `pnpm-lock.yaml`, `skills.lock` when present, `office.lock`, `packages/<name>/`, `executor-apps/`, `skills/`, docs, your OpenCode config and plugins and skills you manage yourself. It also holds folders that packages declare `committed`, such as `.office/seeds/` (receipts and seed bytes).

Sync keeps rebuildable plumbing out of Git with a block in `info/exclude`: `.office/` state except committed folders, `packages/node_modules/`, and the exact paths of Office's plugin and skill deliveries. The plugin receipt records copied folders; the skills receipt records copies and links. Each copy is excluded before its first file. Sync leaves your `.gitignore`, other `info/exclude` lines and Git index alone.

The template's `.gitignore` ignores `repos/` and `scratch/`; check requires each of these folders to be ignored and untracked when it exists or its package is selected. Check warns about missing or changed seed bytes; restore them from Git or copy the original seed into `.office/seeds/<sha256>`. A fresh clone needs installation and sync to rebuild its deliveries. See [OpenCode sources](docs/opencode-sources.md#who-owns-each-source).

## Git and GitHub

An office can set who it commits as and how its HTTPS remotes authenticate. Offices without the block keep git's own configuration.

For example, use this identity as the first argument of `Office.define`:

```ts
const identity = {
  name: "studio",
  git: { name: "Studio Bot", email: "bot@example.org", credentials: "gh" },
} as const;
```

- **Identity.** The host's global git identity never changes, since several offices share the host. Each cron timer's service runs with `GIT_CONFIG_GLOBAL` set to the generated `cron-gitconfig` in the state folder, which includes your global git config and then sets the office's identity; a repository's own config still overrides it. `upgrade-tools` passes the identity itself with `git -c`. The host OpenCode server's agents don't get it: they run with the server's environment and your global identity. To give them the office's identity too, add an `includeIf "gitdir:<office>/"` section to your global git config yourself.
- **GitHub, one login.** With `credentials: "gh"`, setup requires a supported gh even without Workspace, checks the host login and can configure the global HTTPS helper with `gh auth setup-git`. Without that option, use native Git credentials. The host server's agents use the host configuration. This is separate from GitHub MCP: select `GitHub` from `@office/core/github` and store its encrypted token with `office secrets set github GITHUB_TOKEN` in your own terminal.
- **Several offices.** Offices on one machine share the same login while each keeps its own `git` identity.
- **Pushing.** Agents and cron jobs can push once credentials exist; `upgrade-tools` still never pushes.

Set both `name` and `email` or omit both. Setup checks credentials and declared sources; edit the identity in `office.ts` yourself. For private project dependencies, arrange [bootstrap access](#acquisition-and-authentication) separately.

## First run

Follow [Quick start](#quick-start) through installation and pinning. `office setup` checks Git and host tools, plus Docker (including Compose and Buildx) when there are Compose files to run. With no files, `office up` stops any previously recorded project; otherwise both `up` and `down` skip Docker when there is nothing to run or stop. It offers dependency installation (`--install-deps`), creation of a missing age identity (`--generate-age-key`) and machine management (`--manage-machine`). For a fresh Executor, answer the package's dashboard email prompt or set `EXECUTOR_OWNER_EMAIL` for unattended setup. System setup recipes may still need interactive approval. Fix the reported stage and rerun setup to resume.

Setup can activate schedules and start services. Review cron overrides before running it. On a clone, use the existing recipients and an authorized identity.

With `Executor()` selected, package onboarding preserves existing accounts and working instance-local tokens. Before creating an owner it proves SOPS encryption/recovery and saves the generated strong password encrypted in `secrets/executor-owner.enc.json`. The owner name is `<office name> owner`, and the organization name is the office name. Interrupted account creation resumes with that same record, never a new password. A different fresh Executor can reuse this encrypted owner record, but gets its own local API token. Existing instances without a valid token need the existing owner's encrypted login or an existing organization-bound token; setup never resets them.

Keep the encrypted owner file and public `.sops.yaml` rules in Git. Keep private age keys and decrypted credentials outside the office. In your own terminal, `office executor credentials` reveals the stored login; `--password-only` writes just the password for a pipe. This does not verify the live password.

**Model authentication remains human-controlled.** Log Claude Code in, then connect Claude Agent in OpenCode (or use `/connect` and `/models` for another provider):

```sh
claude auth login
P=$(grep OPENCODE_PASSWORD ~/.local/share/office/mine/secrets.env | cut -d= -f2)
curl -u "opencode:$P" -X POST -H 'content-type: application/json' \
  -H "x-opencode-directory: $HOME/my-office" -d '{"methodID":"claude-login"}' \
  http://127.0.0.1:49374/api/integration/claude-agent/connect/external
```

Use the address in `Standard`'s `opencode.server.url` and your actual state and office directories.

`office setup` deploys apps (through `office up`, with the `executor` package) and runs checks. It makes no model request and does not verify a provider's billing or model access. `office opencode pair` prints the next-step link for the desktop app or a browser.

OpenCode's API picks a session's folder from the `x-opencode-directory` header or the `location[directory]` query parameter; it ignores `?directory=` and falls back to its start folder.

## Executor apps

The `executor` package validates app folders and manifests during `office sync`, before delivery completes. Without it, `office` doesn't discover, deploy or describe apps, and `apps` is an unknown command. It has three sources, checked together before deployment (a contribution outside its package or without `package.json`, and two sources with one slug, stop the command naming them):

- The office's own: `executor-apps/<slug>/`, each folder with a `package.json`. If the app includes `office.ts`, deploy requires a renderer for it; selecting an OpenCode server supplies one. Deploy sets the folder's `apps` dependency to the version Executor serves.
- Apps packages offer: a package's adapter imports `executor` from `@office/core/executor/handles` and adds a folder of its own with `executor.apps.add(ctx, { directory: "executor-app" })`. Office attaches the package's namespace, which is the app's slug, and its settings; deploy sends a `package.ts` generated from those settings and the package's `package.json` with the served `apps` version, and leaves the package's files alone. It also prints a link for each account of the app's own that has none linked.
- Catalog apps, by catalog ID, in the package's settings:

```ts
yield* Office.Executor({ catalog_apps: ["github"] });
```

`office up` (and so `office setup`) and `office apps deploy` reconcile all three: an app whose upload matches its active version is left alone and not type-checked, so an `office up` with nothing changed deploys nothing; it can still link an app's OpenCode account or print a link to connect any unlinked app-scope account of an authored app. `up` waits for `/health`, then reuses a working key or mints one from the encrypted login. If neither is available it reports how to run `office executor setup [--owner-email <email>]` and skips deployment. Removing a source doesn't uninstall an app or delete its accounts or data. `office check` makes a single health probe, verifies the key at `/api/context` and checks deployments and `apps` versions with GET requests only. The package's OpenCode plugin also registers the `executor` skill, on changing, deploying and adopting apps, offering one from a package and calling Executor from a service, and lists the apps in every OpenCode session under "Executor apps", read again on each prompt and sent again only when the list changes: the office's as they are then, the packages' as the last `office sync` recorded them (in `.office/executor/`), and the catalog's. Claude Code sessions don't get the list.

For catalog apps, deploy installs missing entries and recognizes existing apps by slug **and catalog package**. It does not refresh an existing app from the catalog. Removing a stock entry stops checking it; the app and its accounts remain in Executor. `office check` reports missing apps and name conflicts. Connect the app's accounts in Executor.

To customize an installed Executor app, run `office apps adopt github`. Commit `executor-apps/github/`, including `.office-catalog`, and keep `github` in `catalog_apps`. Edit its tools, schedules or workflows there and run `office apps deploy`. Deployment uses the existing app ID, retaining compatible account links. On a fresh instance it installs the template first, then deploys your committed version. The marker is office metadata and is not uploaded. The adopted manifest and `office.ts` remain yours; if your tools import extra dependencies directly, install them in the app folder for local type-checking. Adoption refuses to overwrite an existing folder or silently omit assets whose bytes Executor's source API does not return.

To describe an Executor app in session instructions, set `description` in its `package.json`.

## The office's Executor key

`office setup` keeps one Executor key for the office in `<state>/data/executor/office-executor.env`: `EXECUTOR_TOKEN` and the organization's ID as `EXECUTOR_ORGANIZATION`. A working key is reused whatever its name in Executor; when the file is missing or Executor refuses its token, setup signs in as the stored owner and creates an organization-bound key named `office`. It never deletes a key: a key whose file was lost still works until you delete it under Tokens in Executor's dashboard. The package writes the gitignored `.office/executor/connection.json` on `up`, onboarding and `office executor setup`. Programs can read `url` and use `envFile` to locate the mode-0600 key file outside the office. A nonblank `EXECUTOR_TOKEN` overrides the package client's local key for that invocation. A refused override stops setup; unset it to use or recover the local key.

OpenCode reaches Executor with this key, and so may a service in the office's own `compose.yaml`, such as a dashboard's API:

```yaml
services:
  api:
    env_file:
      - path: ${OFFICE_STATE}/data/executor/office-executor.env
        required: false
    environment:
      EXECUTOR_URL: http://executor:4400
```

Every Executor API key acts with the owner's full authority in its organization, so a key per service would separate nothing but revocation.

## Portable secrets

`office setup` installs host mise and the office's [SOPS](https://getsops.io/docs/installation/) and [age](https://github.com/FiloSottile/age/releases), with gh, as "The office CLI's tools" describes. Office reads the GitHub release of the mise version the office runs (see "The office CLI's tools") and verifies the downloaded executable against `office.lock`'s SHA-256 digest (on linux-x64; elsewhere the asset's own); mise verifies the tools' downloads. Every release lookup (setup's, `office up --upgrade`'s, `office upgrade-tools`' and `office update`'s) asks `https://api.github.com`; `OFFICE_GITHUB_API_URL` points them at another server that answers GitHub's REST API in its place, such as a mirror. Release files still download from github.com. Setup shows installed and proposed versions and asks permission before changes; declining keeps working installed tools, and a missing SOPS or age stops setup with instructions. No command updates these in the background: `office upgrade-tools` bumps the office's pins, the next `office up` installs the tools' releases, and `office up --upgrade` a bumped mise.

System and package-manager executables are never overwritten, global mise selections and shell profiles do not change, and the CLI needs no shell activation or terminal restart. To run the office's SOPS yourself, `sops` works in any folder once the office's links are in place; otherwise `mise exec sops@<version> -- sops` runs the office's copy.

You can instead install standalone releases with their published integrity checks, or use your package manager: the CLI uses them until the pinned versions are installed. Tested releases are mise **2026.11.8** (2026-11-13), SOPS **3.13.3** (2026-07-23), age **1.3.2** (2026-08-29) and gh **2.104.0** (2026-11-12). Automated host installation supports Linux and macOS on x64 and arm64; on Windows, use WSL.

The default Executor owner store is `secrets/executor-owner.enc.json`. Override it with `Office.Executor({ owner_store: "secrets/owner.enc.json" })` in the selection. Choose an office-relative path outside `secrets/provided/`, `.office/` and `.git/`, distinct from `secrets.server`. Packages claim encrypted stores with `secrets.stores.add(ctx, { path })`; two claims for the same normalized path fail when packages load. Environment consumers can import `environment` from `@office/core/secrets/handles` and call `environment(entries)` for the configured file and declared variable names, without reading secret values.

The host identity normally lives at `~/.config/sops/age/keys.txt` (`$XDG_CONFIG_HOME` is honored). Standard SOPS identity selection, including `SOPS_AGE_KEY_FILE`, also works. `office setup --generate-age-key` creates a missing identity only with explicit consent, shows **only its public recipient**, and preserves any existing `.sops.yaml`. Multiple recipients are supported by normal SOPS rules:

```yaml
creation_rules:
  - path_regex: secrets/.*\.enc\.json$
    age: >-
      age1<first-public-recipient>,
      age1<second-public-recipient>
```

On a new computer, a newly generated identity **cannot** decrypt an existing office. Send its public recipient to an already-authorized host. There, add it to `.sops.yaml`, run `sops updatekeys` on each encrypted file in `secrets/`, review/commit those encrypted files, and sync them to the new host. Use ordinary `sops <file>` for later edits; `updatekeys` changes enrollment, not the secret values. Keep authorized recovery identities backed up.

For a managed OpenCode server, optionally add `server: "secrets/server.enc.json"` (or a `.enc.yaml` path) under `Standard`’s `secrets` option: a flat SOPS file whose values the server gets as environment variables. The `.sops.yaml` rule `office setup` writes, `secrets/.*\.enc\.(json|yaml)$`, covers it. Each variable is an environment secret: declare it with `env: true`, as an office entry of the `secrets` package or a package's `secrets.add`, and set it with `office secrets set`:

```ts
yield* Office.Standard({
  opencode: { server: { url: "http://127.0.0.1:49374" } },
  secrets: {
    server: "secrets/server.enc.json",
    entries: [{ name: "HA_MCP_SECRET_PATH", label: "Home Assistant MCP secret path", env: true }],
  },
});
```

```text
$ office secrets set office HA_MCP_SECRET_PATH
Home Assistant MCP secret path (shared environment secret)
Value:
Stored in secrets/server.enc.json. Run office up --upgrade to apply the environment change.
```

`set` creates the file when it is missing and fails, writing nothing, when `secrets.server` is unset. It doesn't restart the server, which would cut off every running session: run `office up --upgrade` when you're ready. `remove` takes a value out and leaves the file a valid empty map, so the server still starts. An environment secret's name must be one the server may take (not `PATH`, `HOME`, the service password or an `OFFICE_`, `XDG_`, `SOPS_` or `LD_` name) and not one `env_commands` sets, and only one owner may declare it; packages fail to load otherwise, naming the entry. Edit the file with `sops` itself only to recover it.

An environment secret is in the server's environment, so every session's shell, and anything it runs, can read it. A plugin that can read its secret on demand should use a provided secret and `readSecret` instead (see "Declaring a provided secret").

`office up` and `office check` validate that the server file decrypts and has the expected shape, withholding values on failure. The unit uses `sops exec-env --same-process` and an absolute age key path to pass plaintext to the server and its children, not a file or container. A changed file shows `restart pending` in `office up` and `office check`; `office up --upgrade` applies it. When there is no server file, the unit runs without SOPS. The Executor owner plaintext stays in host memory.

### Provided secrets

A secret a person provides, such as a service's API key, is kept in the office, encrypted, in one flat SOPS file per owner: `secrets/provided/<package>.enc.json` for a package's, `secrets/provided/office.enc.json` for the office's own. Every file in `secrets/provided/` is such a store, so none is confused with a SOPS file you keep in `secrets/` yourself, such as `office.ts`'s `secrets.server` and `executor.owner_store`, whatever a package is called. The `.sops.yaml` rule `office setup` writes, `secrets/.*\.enc\.(json|yaml)$`, covers the folder. The office's own entries and those the `office` package declares share one owner, `office`, and one store; a name both give is refused when packages load. A package declares the ones it needs (see "Declaring a provided secret"); the office declares its own in the `secrets` package's settings:

```ts
yield* Office.Standard({
  secrets: { entries: [{ name: "ROUTER_ADMIN_PASSWORD", label: "Router admin password" }] },
});
```

Each entry has a `name` in capitals, a `label`, and optionally a `guide` (where to get it), a `pattern` (a regular expression the value must match) and `env: true`, which makes it an environment secret, kept in the server's file instead (see the managed server's secrets above). In your own terminal:

```text
$ office secrets set design DOOP_AGENT_KEY       # prints the label and guide; a hidden prompt, or one line on standard input
$ office secrets set office ROUTER_ADMIN_PASSWORD
$ office secrets get office ROUTER_ADMIN_PASSWORD # exactly as stored, without a trailing newline
$ office secrets remove design DOOP_AGENT_KEY
```

`set` refuses a name nothing declares and a value that doesn't match the pattern, and never takes the value as an argument or echoes it. On a terminal it asks with echo off; otherwise it reads one line from standard input (`pass show doop | office secrets set design DOOP_AGENT_KEY`); with neither it fails. It changes one value with `sops set`, which leaves the others' ciphertext as it was, so two machines changing different values don't conflict on the rest; an owner's first value creates the file with the recipients of `.sops.yaml`'s creation rule, and `set` fails, writing nothing, when no rule covers it. `remove` uses `sops unset`, and deletes the file when it held nothing else. Commit the files. On a terminal, echo goes off before the prompt shows and comes back however `set` ends, Ctrl-C included; without `stty` it asks nothing and wants the value on standard input. The value travels only on SOPS's standard input and output: never a command's arguments or environment, a log, the trace (`OFFICE_TRACE`), the applied settings or a unit file.

`office secrets list` shows every secret, its owner, kind and state, from the files' plain key names and the generated values' files; it decrypts a file only to tell whether this machine can, and never prints a value, so an agent may run it. `--env` keeps only the environment secrets:

```text
$ office secrets list
OWNER         NAME                     KIND         STATE
office        HA_MCP_SECRET_PATH       environment  set
office        UNIFI_NETWORK_HOST       environment  missing     office secrets set office UNIFI_NETWORK_HOST
design        DOOP_AGENT_KEY           provided     missing     office secrets set design DOOP_AGENT_KEY
chatgpt-apps  CHATGPT_APPS_BRIDGE_KEY  generated    set
—             LEGACY_THING             environment  undeclared  office secrets remove office LEGACY_THING
```

A state is `set`, `missing`, `undeclared` (a stored value nothing declares; a server key nothing declares has owner `—`) or `locked` (this machine can't decrypt the file).

`office check` reports, from the files' plain key names, never a value:

```text
WARN package secrets: package design's secret DOOP_AGENT_KEY is not provided; run: office secrets set design DOOP_AGENT_KEY
WARN package secrets: package design's secret DOOP_AGENT_KEY is stored but nothing declares it; run: office secrets remove design DOOP_AGENT_KEY
FAIL package secrets: package design's secrets in secrets/provided/design.enc.json can't be decrypted here: this machine has no age identity for it; on a machine that can decrypt it, add this machine's recipient (age-keygen -y <identity>) to .sops.yaml and run: sops updatekeys secrets/provided/design.enc.json
```

It reports environment secrets the same way, against the server's file: one not in it is not provided, and a key there nothing declares is named for removal (`secrets/server.enc.json holds LEGACY_THING, which nothing declares; run: office secrets remove office LEGACY_THING, or declare it with env: true`); a declaration with no `secrets.server` is a warning too. A declared secret that isn't provided is a warning: `office setup` doesn't ask for it, since a key such as Doop's can only be made once the service runs. It covers every owner that declares something, `office`, and every store in `secrets/provided/`, so a package removed from `office.ts` leaves its values named for removal; a file there that isn't `<owner>.enc.json` is a warning too. A provided secret reaches its package's plugin or script only on demand, through `readSecret`, and is never put in a process's environment, so an accidental `env` or log doesn't show it; one declared `service: true` is also written to a private file its package's services mount while the office is up (see "Declaring a provided secret"). A same-user session can still read it on purpose, with `office secrets get` or the age identity: keep a credential sessions must not reach in Executor.

An earlier `office` had a Claude gateway (a `claude:` block feeding Claude Code a gateway token and base URL). It is gone: delete the `claude:` block and retire its credential and settings. Check for the old plaintext `<state>/runtime/claude/gateway.json` and remove it if no other installation uses it.

## Not yet

- Apps share one Executor token; scoped connections per app need a browser sign-in.
- Containers aren't blocked from the LAN.
