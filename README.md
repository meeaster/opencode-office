# opencode-office: the `office` tool

An **office** is a source-controlled folder of work for OpenCode and Claude Code. Every session in it loads the office root's instructions, config and skills; one started inside a working repository under `repos/` also loads that repository's own.

## Quick start

You need Linux x64, Docker with Compose and Buildx, and Git.

**With an AI agent** that can run terminal commands, such as Claude Code, OpenCode or Codex, paste this:

> Install the `office` tool and set up an office for me by following https://raw.githubusercontent.com/meeaster/opencode-office/main/INSTALL.md. Ask me the questions it lists before you run anything.

**By hand:**

```sh
curl -fsSL https://raw.githubusercontent.com/meeaster/opencode-office/main/install.sh | sh
office init ~/office --name <name>
cd ~/office    # edit office.yaml: add a git: identity, and the repos package for your working repositories
office setup
git add -A && git commit -m "Set up the office"   # setup never commits; on a fresh machine set a git identity first
```

[INSTALL.md](INSTALL.md) goes through the same steps with the decisions spelled out, and "First run" below covers setup's options.

This repository holds the `office` command, the template `office init` copies, the built-in packages (the `office` package every office runs among them) and the compose file for Executor:

- **Executor** holds every service account and runs the office's schedules, webhooks and approvals. It runs in a Docker container.
- **OpenCode** serves the office from this machine: office runs it as a systemd user service (Linux with systemd) at the URL `office.yaml` names. An office without `opencode:` has no OpenCode server.

  ```yaml
  opencode:
    url: http://127.0.0.1:49374
  ```

An office keeps its own content: instructions, skills, plugins, Executor apps, cron jobs and any extra services. It also pins the versions of Executor, mise and Socket Firewall, which every package download goes through, and how old a release must be before package managers, mise or the upgrade job take it; see "Versions" and "Socket Firewall".

## Install

`office` is one executable carrying the template, the built-in packages and the compose file. Put it on your PATH, such as at `~/.local/bin/office`. Docker with Compose, Git and an OpenCode server are host prerequisites. Portable encrypted secrets also need host SOPS and age, and an office with private GitHub sources gh; no Node/npm runtime is needed. `office --version` prints its version and build commit.

Every commit to `main` publishes a pre-release named `0.1.0-<UTC date and time>` on the [releases page](https://github.com/meeaster/opencode-office/releases), for Linux x64; the newest ten are kept. Since they are all pre-releases, GitHub has no `releases/latest`. [`install.sh`](install.sh) chooses one and installs it as `~/.local/bin/office`:

```sh
curl -fsSL https://raw.githubusercontent.com/meeaster/opencode-office/main/install.sh | sh
curl -fsSL https://raw.githubusercontent.com/meeaster/opencode-office/main/install.sh | OFFICE_VERSION=0.1.0-20261116T163238Z sh   # exactly this release
```

It installs the newest release that publishes the Linux x64 executable and a `SHA256SUMS`, whatever its age, and prints which; `office update` is what applies a minimum age, to later updates. It checks the download against the release's `SHA256SUMS` and runs it once with `--version` before it replaces an existing `office`. It never uses sudo, and it never edits shell startup files: if `~/.local/bin` isn't on your PATH, it prints the line to add. It is safe to rerun.

To install a release by hand instead, take its name from the releases page:

```sh
release=0.1.0-20261116T163238Z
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
office update --version 0.1.0-20261116T163238Z   # exactly this release, whatever its age
```

- It reads the releases page without a login and only considers releases that publish this machine's executable (`office-<platform>-<arch>`) and a `SHA256SUMS` for it. The age comes from the option, not from any `office.yaml`, because one executable serves every office. `--check` prints the command that installs what it found, including the age it used, and the `--version` command for exactly that release.
- Without `--version` it never installs an older release than the one it runs. A build from a checkout isn't a release: it compares against the release built from the same commit, and a build of an unreleased commit, or one with uncommitted changes, is left alone (`--version` replaces it deliberately). `--version` can also go back to an older release.
- It downloads beside the executable, checks the file against the release's `SHA256SUMS`, runs it once to confirm it reports the release's version and commit, and only then renames it over the old one. Any failure leaves the old executable as it was. When `office` is a symlink, it replaces the file the link points to. It needs write access to that folder and never uses sudo.
- `office` run from a checkout (`bin/office`) refuses: update the checkout instead.

Updating `office` changes no office. Each office picks the new one up when you run, in it, `office sync` (updates the office's copies of the built-in packages, which stay out of Git), `office up` and `office check`. `office up` keeps the Executor and sfw versions the office last applied; only `office up --upgrade` applies newer ones from `office.yaml` (see "Versions"). The cron timers run the executable itself, so they use the new `office` straight away.

**Updating an office that already has packages:** retain the working executable until package sync and a representative package command succeed. `office --version` identifies the build. If the new executable rejects the candidate, the installed packages stay in `.office/packages/` and continue to load while they pass its checks. Fix the reported candidate and retry with the new executable. An application failure after install leaves the new packages in place: fix the external delivery problem and run `office sync --packages` again.

A file or link where a real package folder belongs stops sync, which names the conflict. Move the entry aside and run `office sync --packages`.

### Building from source

To build it from this checkout, with Bun, pnpm and pre-commit from `mise.toml`:

```sh
mise install
pnpm install
pnpm run install-office   # builds target/office and installs it as ~/.local/bin/office
```

Before your first commit, install the gitleaks hook once per clone; it blocks commits that contain secrets:

```sh
pre-commit install
```

`pnpm run build` only builds `target/office`. `bin/office` runs the CLI from the checkout with Bun, without building. `pnpm run typecheck` checks the CLI and package definitions against Office’s Effect and the plugins against OpenCode’s. Shared modules are checked twice, with Effect diagnostics in both programs (a dropped Effect fails the check). `pnpm test` runs the unit tests (with an executable it builds once for their workers), `pnpm test:e2e` the end-to-end tests (`*.e2e.test.ts`, which run a compiled executable), and `pnpm test:all` both (launcher behavior tests also use host `jq`, and the secrets tests host SOPS and age). Full runs save file durations in `target/test-timings.json` so the next full run starts the slowest files first. For individual files use `./bin/test ./src/features/machine/test/machine.test.ts` from the checkout root. The runner starts Bun with a temporary home, an offline fixture mise and isolated service addresses, and gives each test file a module registry and machine state of its own.

## Commands

`office --help` lists them, with the selected packages' commands in an office, and `office <command> --help` describes one: its flags and arguments. Every command except `init` and `update` acts on the office in the current folder or above it, or on `--office <dir>`, which can come anywhere on the line. A command line `office` can't read (an unknown command or flag, a missing argument) gets one message on standard error and the command's help to read: status 2 for an unknown command, 1 otherwise. `office --completions <bash|zsh|fish|powershell>` prints a completion script for the shell, covering the CLI's own commands.

| Command | Does |
|---|---|
| `office init <dir> [--name <name>]` | Creates an office from `template/`: root files, a starter `office.yaml` at this tool's versions with its `office.lock`, the built-in `office`, `knowledge`, `browser`, `commit-hooks` and `secret-scanning` packages (see "Packages") and a git repository on branch `main` |
| `office setup [--owner-email <email>] [--generate-age-key] [--install-deps] [--manage-machine] [--verbose]` | Resumes onboarding after init or clone: checks prerequisites and secrets, the office's commit identity and GitHub, reads every source, syncs, offers the office's system setup when something is pending (see "Tools"), starts Executor, bootstraps its owner and the office's organization-bound Executor key (see "The office's Executor key"), then starts OpenCode, deploys apps, runs the system setup's verify scripts, offers to restart a managed OpenCode server running with older settings, and checks. Human provider logins remain separate. `--generate-age-key` consents to creating a host identity/public recipient config. `--install-deps` authorizes installing mise and the versions of SOPS, age and gh the office pins (see "The office CLI's tools"). `--manage-machine` lets the office link `machine.toml` and its packages' tools into mise's global conf.d, as interactive setup asks (see "Machine"). The identity and GitHub come from `office.yaml`'s `git` block; see "Git and GitHub" |
| `office executor credentials [--password-only]` | Deliberately decrypts and reveals the stored owner login on the host, even with Executor stopped. Password-only writes exact password bytes, without a newline, for a clipboard pipe; it does not verify the live password |
| `office executor token` | Writes the office's Executor key exactly as stored, without a newline, for a program reading a pipe, such as the `office` package's plugin; refused when standard output is a terminal. It reads only the office's state, so it works while packages fail to load |
| `office sync [--packages \| --release-machine] [--verbose]` | Applies packages, their `sync` functions, mise tools and full-sync work (such as the `references` and `repos` packages' checkouts), and clones and updates declared plugins. Use `--packages` after changing package settings: it installs or restores pinned packages, applies settings, tools, plugins and panels, and skips unrelated Git checkouts. It still fetches a remote package when its pinned copy is needed. `--release-machine` only removes every file the office wrote on this machine, and its consent. |
| `office references list` / `office references update` | The `references` package's commands. `list` loads every selected package and shows the name, URL, ref and claimant of each reference as the package's settings (`office.yaml`) and the other packages declare it now, without fetching; it can differ from what sync last applied until the next sync. `update` clones and updates the references the last sync recorded, as a full sync does. See "References" |
| `office skills list` / `office skills update` | The `skills` package's commands, when selected. `list` prints each offered skill with its source and whether it is enabled; `update` moves each tracked Git source and copies its enabled skills. See "Standalone skills" |
| `office packages update` | Moves each package from another repository that has a `track` to where it points now (a branch's newest commit, or the highest stable SemVer tag matching a pattern such as `v2.*`: of the tags whose name ends in `MAJOR.MINOR.PATCH`, the highest version compared as numbers, read with `git ls-remote`), records the full SHA as its `ref` and in `office.lock`, and applies the packages as `office sync --packages` does. An untracked package whose `ref` is a tag or branch keeps its `ref`; its `office.lock` commit moves to where the ref points now, and the move is reported. A package whose track or ref resolves to nothing or whose new copy fails keeps its pin, lock entry and copy. It touches no reference, working repository or skill pin, and `office sync` applies pins without moving them. See "Packages" |
| `office refresh [--verbose]` | Updates tracked package pins and the `office.lock` commits of untracked package refs, runs `office skills update` when the `skills` package is selected, runs a full sync, starts services with ordinary `office up`, then checks office health; see "Refresh an office" |
| `office seeds diff [<path>]` | The `seeds` package's command. For a seeded file that is pending (its package changed its seed, and the file differs from the seed office laid down), shows what the package changed (the stored seed against the package's seed now) and what you changed (the stored seed against your file), each from `git diff --no-index`, then two lines of guidance and the `office seeds settle` command. Without a path, lists the pending files. For a file that was already there, it compares your file with the package's seed and says this needs manual review; for a path that isn't pending, it says it is current. Paths are relative to the office's folder; quote one that holds a space. Writes nothing in the office. See "Seeds" |
| `office seeds settle <path>` | The `seeds` package's command. Records the package's current seed for a seeded file as dealt with, whether or not the file took its changes: stores the seed in `.office/seeds/`, then records its SHA-256 in `.office/seeds/receipts.json`. The file is left as it is; commit `.office/seeds/`. See "Seeds" |
| `office check` | Reports drift between `office.yaml` and the folders; one line per package (its kind and source, edits to a pulled-in copy, settings, its mise setup, plugin, and the services its `compose.yaml` contributes: their problems, a pending upgrade and, when the office runs, whether they run) and per package panel; the office CLI's tools (whether this host has the shared tools `office up` applied, and a pin of one of them in the office's own files); a warning for a mise `minimum_release_age` setting the office's environment overrides; the versions and whether `office.lock` matches, a Git package whose `office.lock` entry is missing, doesn't match `office.yaml`, or names another commit than its installed copy, and an entry for a package no longer selected (each fixed by `office sync`); each package's own `check` function, such as the `seeds` package's: a receipts file it can't read, a warning for a receipt whose stored seed is missing, isn't a file or doesn't hash to its name, or that sync will drop, and one warning line counting pending seeds, `2 seeds pending; office seeds diff`, which never fails the check (see "Seeds"); warnings for pending upgrades (see "Versions"); when Executor runs, also whether the containers run the applied versions, Executor's health, whether every app is deployed for the `apps` framework Executor serves; for the root, on the OpenCode server, its agents, its plugins (each package's, the `office` package's included, active) and its Executor connection; the cron package's timers; for managed OpenCode, the systemd unit, its server PID, pending restart and secret validation; last, for information and never a failure, what sessions load from outside the office (the global and system config folders, `~/.claude` and `~/.agents` skills, and config, `.opencode/` folders and `AGENTS.md` above the office, in the host's home), one line per item with its path and link target, skills and plugins as the server reports loading them when it runs, a warning for an outside skill or plugin with the name of one the office provides, saying which loads, and a note when a `claude` is on `PATH` but the `claude` package isn't selected |
| `office settings get <package> --office <dir>` | Writes the package's settings the office last applied to standard output as JSON, read from its applied settings snapshot alone: no package is loaded and `office.yaml` isn't read, so `--office` is required; see "Applied settings" |
| `office secrets set <package\|office> <name>` / `get <package\|office> <name>` / `remove <package\|office> <name>` / `decrypt <file>` | The required `secrets` package's commands: `set` stores a secret a package or the office declares, typed at a hidden prompt or given as one line on standard input, encrypted in `secrets/provided/<package>.enc.json` (see "Provided secrets"); `get` writes one declared secret, provided or generated, to standard output; `remove` removes a provided one; `decrypt` decrypts an office-relative SOPS JSON or YAML file to standard output as JSON. Run them in your own terminal, not in an agent transcript. Like every package command they need the office's packages to load; see "Portable secrets" for reading a secret when they don't |
| `office instructions [folder]` | Prints the guidance the `office` package's plugin gives a session started in that folder, from the same code |
| `office opencode inspect [folder]` | Offline inventory of [office-wide and folder-local config and plugin sources](docs/opencode-sources.md), package deliveries, declared plugin clones and observable desktop registration. Does not start OpenCode or check activation. |
| `office instructions --session <id>` | Reads all instruction entries currently stored on that session from the office's running OpenCode server. Prints each key and its full text, including entries written by custom plugins. These entries are one part of the model prompt. From a shell tool in an OpenCode session, use `office instructions --session "$OPENCODE_SESSION_ID"` |
| `office up [--upgrade] [--verbose]` / `office down` | Starts or stops the compose project `office-<name>`: `executor`, the services packages contribute and the office's own `compose.yaml`. `up` runs the versions and package compose files it last applied; `--upgrade` applies pending changes. `up` also installs Socket Firewall, mise tools, the packages' shared tools (see "Shared tools") and cron timers, and starts opted-in managed OpenCode; `--upgrade` queues a managed restart or takeover. `down` removes the timers and stops the managed server without removing its unit. See "OpenCode on the host" |
| `office pin` | Writes `office.lock`'s runtime pins for the versions `office.yaml` pins, looking up any it doesn't already hold on GitHub or Executor's registry, and keeps its `packages:` section |
| `office tools postinstall [<package>] [--force]` | Runs pending host tool postinstall scripts, only `<package>`'s when named; `--force` reruns them; see "Tool postinstall scripts" |
| `office env host-service <name>` | For unit startup, not for people: prints the recorded installer's verified environment, or nothing if this office doesn't own the machine; `--office` must be absolute. A package's host service unit runs it as it starts; see "Host services" |
| `office pair [--origin <url>]` | Prints a one-time link that connects the OpenCode desktop app or a browser to the office's OpenCode server. It works once, within five minutes; the app stays signed in until the password changes. `--origin` replaces the address in the link |
| `office gui dev <package>` | While a local package's panel is being built, installs the bundle on the desktop app's machine each time the build writes it; see "Panels" |
| `office apps deploy [--verbose]` | The `executor` package's (see "Executor apps"): installs missing catalog apps and deploys the office's `executor-apps/` and the apps selected packages offer. It first compares the files it would upload, including generated settings and framework pins, with each app's active version; matching apps report `unchanged`, and only new or changed apps are type-checked against the framework Executor serves. A failed type-check writes nothing; otherwise changed apps get a new version. Account links are checked either way. `--verbose` shows its progress and the type-checker's output |
| `office apps adopt <catalog-id>` | The `executor` package's: copies an installed Executor catalog app's currently deployed source into `executor-apps/<catalog-id>/` for customization. Future deployments target that app in place |
| `office bump` | Selects the release of each mise tool the packages require through `@office/tools` with one native mise dry run, and records it in `office.lock`'s `tools:` section; installs nothing (see "Shared tools" below) |
| `office upgrade-tools [--commit] [--apply]` | Bumps exact pins in the office's `mise.toml` (the root's), `machine.toml` and `office.yaml` to the newest eligible release (`minimum_release_age`, or a runtime's own age). By default it updates your working copy, including files with local edits. `--commit` skips inputs with uncommitted changes and commits only upgraded files as the office's git identity, else `office cron`. Independently, `--apply` runs `office up --upgrade` if the bump succeeded, even if the pins were already current. Run `--apply` from a separate terminal because managed OpenCode can restart. |
| `office update [--check] [--minimum-release-age <age> \| --version <release>]` | Replaces this `office` executable with the newest eligible GitHub release newer than this one (default minimum age: `0d`), or exactly `<release>`. `--check` only reports. It changes no office; see "Updating" |
| `office cron list` / `office cron run <job-id>` | The `cron` package's: lists the ids of the jobs that apply, or runs one now, exiting with its script's status; see "Cron" |
| `office context --model <provider/model#variant>` | Measures the tokens the office adds to the first request of a session started in the current folder on the running OpenCode server. Repeat `--model` to compare models; see "Measuring what the office adds" |

### Measuring what the office adds

Run `office context` in the folder you want to measure. Pass at least one model in OpenCode's `provider/model` notation, optionally followed by `#variant`:

```sh
office context --model 'openai/gpt-6-luna#low' --model claude-agent/haiku
```

For each model, the command sends two real requests: one from a fresh empty folder outside the office and one from the current folder. It prompts each session with `Reply with exactly: OK`, counts input tokens including cache reads and writes, and deletes the session. It prints both totals and the difference, followed by each plugin instruction entry and its size in characters. If your `office.yaml` has a `context.models` setting, remove the `context` block and pass those models with `--model` instead.

A model whose request fails (for example a provider's "Insufficient balance") is reported with the provider's message, the others are still measured, and the command exits non-zero. Every probe session is titled `office context probe`; a run first deletes sessions with exactly that title, which an interrupted run left.

### Native Claude Code in the office

Claude Code gets the office through the [`claude`](packages/claude/README.md) package. Besides installing and updating Claude Code, it delivers a launcher, `.office/packages/claude/bin/claude`, which a [mise-activated shell](https://mise.jdx.dev/cli/activate.html) runs as `claude` once the office root's `mise.toml` puts its folder on `PATH`:

```toml
[env]
_.path = ["{{ config_root }}/.office/packages/claude/bin"]
```

If `[env]` already exists, add only the `_.path` line there; if it already sets `_.path`, add the launcher's folder to the existing list. Review and trust the changed file with `mise trust mise.toml` if mise asks. Office doesn't edit `mise.toml` for you, and `office init` doesn't add the line: while the package is selected and the line is missing, `office check` warns with it. Only that shell gets the launcher: the managed OpenCode server and shells that source the office's `env.sh` keep the installed Claude Code, so OpenCode's Claude Agent provider doesn't run its sessions through the office's hooks on top of the instructions OpenCode already gives them.

Run from the office root or a nested repository, the launcher runs the installed Claude Code in the same folder and adds `CLAUDE.md` and `AGENTS.md` discovery via Claude's built-in instruction plugin, with a settings file of the package's. The extra settings file applies only to that invocation; your normal user and project settings, plugins, and sign-in still apply. If you pass `--settings <file-or-json>` or `--settings=<file-or-json>` before `--`, your explicit settings take precedence: the launcher passes them through without adding the package's file. Outside the office it runs Claude Code unchanged.

The launcher also loads the package's Claude Code plugin. Its session-start hooks give Claude the same repository-scoping guidance the required `office` package supplies to OpenCode (investigate at the root, then move the current session to the target repository before editing). Claude Code sessions don't get the text packages give OpenCode sessions from their own plugins, such as the working repositories and Executor apps.

An office that doesn't select the package gets none of this: among what it reports from outside the office, `office check` notes when a `claude` is on its `PATH` and the package isn't selected, naming `- name: claude` as the entry that brings the office's instructions to Claude Code sessions.

### Refresh an office

Run `office refresh` to update tracked package pins and the `office.lock` commits of untracked packages whose `ref` is a tag or branch, run `office skills update` when the `skills` package is selected (its failure stops refresh), run a full sync (including references), start services with ordinary `office up`, then run `office check`. These stages run in order. Sync applies the package settings and integrations once, using the new pins. If a stage fails, later stages do not run; successful changes already made remain on disk for review. Use `office sync` instead to apply existing pins without moving them. `office refresh` does not upgrade the CLI or imply `office up --upgrade`.

### What progress commands print

`office check` and the final check in `office refresh` show live progress in a terminal: progress by area, totals, and the full warnings and failures. Use `--verbose` for every successful check and the outside-office inventory. When piped, `office check` keeps its original plain lines and exit status: warnings pass, failures exit nonzero.

`office setup`, `office sync` and `office up` show what runs now, in stages. Setup's are, in order: Tools, Secrets, Git and GitHub, This machine, Repositories and packages, System packages, Services, Apps and Checks; `office sync` is the Repositories and packages stage alone and `office up` the Services stage alone. Each stage ends in one line with a short summary and its time.

- **In a terminal** (stdin and stdout both one), a running stage shows a spinner with its elapsed time. A slow command (a mise install, Compose) shows its last three lines under a stationary heading, refreshed at most ten times per second. Success clears the live lines; failure prints the recent output. Up to eight Git operations run at once under one progress line, at most four of them new clones. Successful results print together, while a failure appears immediately and keeps git's last lines. Questions are prompts. A few steps take the terminal for themselves and pause the display: the `gh auth login` browser login, the system packages step, where mise asks for your sudo password, and `office check` at the end of setup. Setup's closing next steps (`office pair`, the Executor dashboard, provider logins, the shell line) come in a box.
- **Without a terminal** (agents, cron, a pipe), it prints one plain line per event, `<stage>: <message>`, with no escape codes: `tools`, `secrets`, `git`, `machine`, `repos`, `system`, `services`, `apps`, `checks`. A command's output appears only when it fails (its last lines, prefixed `| `), or every line with `--verbose`, which also asks git for its progress. Nothing ever prompts: the flags answer, or the command stops naming the flag, as before. The closing steps are `next:` lines. A stop goes to stderr as `office <command>: stopped: <reason>`.

A failure stops the command with exit code 1; Ctrl+C stops it with 130 and stops the commands it started. Rerunning continues: setup skips what is already in place. `office sync` never lets git prompt for a login (it fails that source instead, naming git's error); `office setup` reads every source with your credentials before it syncs.

### Tracing

To see where a command's time goes, set `OFFICE_TRACE`. An absolute file path appends every finished span (the CLI's named operations, each program it runs and each HTTP request) to that file as one JSON line. Times are epoch milliseconds. An `http://` or `https://` URL sends the spans to an OpenTelemetry collector at that base URL instead (OTLP/JSON, `/v1/traces`). The `office` processes a command starts, such as the reader and the admission evaluator a sync runs, join the same trace: the first process passes it on in `OFFICE_TRACEPARENT`. A program a span shows appears with its first two arguments only, URL credentials hidden. In a checkout, `bin/trace-tree <file> [--min <ms>]` prints the newest trace as a tree by process, each span with its total and self time, then the self time by span name, the time spent in each child program and each process's startup. For example: `OFFICE_TRACE=/tmp/sync.jsonl office sync`, then `bin/trace-tree /tmp/sync.jsonl --min 5`. Left unset, no tracer is loaded or installed.

## Layout

| Path | What it is |
|---|---|
| `src/` | The CLI in TypeScript on Bun: `cli.ts` routes a command line (worker flags, package commands, then the CLI's own commands, which `commands/` declares with `effect/cli` beside their handlers and `help.ts` renders help for), `office.ts` reads office configuration, `schema.ts` defines its shape, and `layout.ts` checks the folders. `versions.ts` holds starting pins and edits `office.lock`; `lock-schema.ts` validates the lock. `loader/sources/` selects and copies packages and defines the manifest schema, `loader/definitions/` loads definitions and runs setup, and `loader/lifecycle/shutdown.ts` runs packages' part of `office down`. `commands/` runs office workflows; `report/` renders them on terminals through Effect's `Terminal` and as plain lines elsewhere, and asks questions with `effect/cli`'s prompts; `lib/` holds shared utilities. `tool.ts` locates the tool's own assets and `build.ts` compiles the executable. Runtime dependencies: `effect`, `@effect/platform-bun` and `yaml`. |
| `src/features/` | Features still compiled into the CLI; each keeps the tests it owns in its own `test/` folder. `machine/` owns machine consent, owned files, the host environment and the Git hook. `tools/` owns host tools, Socket Firewall, release lookup, and the runtime pins and `applied.json` used by `office up` and `office check`. `mise-integration/` owns one-time system setup. `opencode/desktop.ts` installs desktop panels. `systemd/user-systemd.ts` is systemd's user manager as a service (`UserSystemd`); `systemd/timers.ts` handles the packages' timers; `systemd/user-units.ts` and `systemd/units.ts` write and reconcile native user units. `compose/package-services.ts` discovers services and generates secrets for the [Compose planner](src/features/compose/README.md). |
| `test/` | Kernel tests, cross-feature end-to-end tests, shared fixtures and repository checks. |
| `bin/office` | Runs the CLI from the checkout with Bun |
| `bin/vendor-artifact-share.ts` | Regenerates the libraries the artifact-share package carries, from pinned devDependencies |
| `template/office/` | What `office init` copies once: `AGENTS.md`, `README.md`, `office.yaml`, `.opencode/opencode.jsonc`, `executor-apps/opencode/`, `mise.toml` (node), `machine.toml` (empty, the office's own), `.gitignore` |
| `packages/` | The packages that ship with the CLI, embedded in the executable (see "Packages"): the required `tools`, `mise-integration`, `opencode`, `office`, `references`, `seeds`, `cron` and `secrets`, and the official packages that an office can select. `packages/office/plugin/` is the source of the `office` package's plugin, with `instructions.ts`, which `office instructions` also runs; offices get it bundled with what it imports into one `plugin/index.js` |
| `compose.yaml` | `executor`, its image from the office's versions. Ports are on `127.0.0.1` only |

The executable embeds `template/`, the built-in packages as offices get them (staged by `src/build.ts` in `target/`, without their tests or panel sources and with their plugins bundled), the licence and `compose.yaml`. Docker can't read files inside it, so `office` unpacks `compose.yaml` into `~/.cache/office/compose-<hash of its content>/` and runs Docker from there.

## Runtime

`office up` names the compose project `office-<name>` and sets:

| Variable | Value |
|---|---|
| `OFFICE_DIR` | The office's folder |
| `OFFICE_STATE` | The office's runtime state: `office.yaml`'s `state`, else `~/.local/share/office/<name>` |
| `OFFICE_EXECUTOR_IMAGE` | `ghcr.io/usefulsoftwareco/executor-selfhost:<version>@<digest>` |
| `OFFICE_OPENCODE_URL` | OpenCode as containers reach it: the configured URL with a loopback host replaced by `host.docker.internal`. The office's own services (a dashboard API) use it |
| `<NAMESPACE>_<SETTING>`, and each secret | Package settings and generated secrets (see "Services") |

The state folder holds:

| Path | Holds |
|---|---|
| `secrets.env` | `OPENCODE_PASSWORD`, the OpenCode server's password, which you put there (see "OpenCode on the host") |
| `office-executor.env` | `EXECUTOR_TOKEN` and `EXECUTOR_ORGANIZATION`, the office's one Executor key, which `office setup` keeps (mode 600). The `executor` package's deploys and the office's own services use it |
| `cron-gitconfig` | With a `git` identity: the global git config the cron timers run with (yours, included, then the office's identity) |
| `applied.json` | The versions `office up` last applied, and the highest Executor the office has run |
| `backups/` | What `office up --upgrade` saved before an upgrade: `<time>-executor-<version>.tar.gz` (Executor's data volume) and `<time>-package-<name>-<volume>.tar.gz` (a package's named volume) |
| `packages/` | Package services (see "Services"), private (mode 700): `<name>/`, a package's applied `compose.yaml` with the `settings.env` and `include.yaml` `office up` writes beside it |
| `data/` | Each package's own folder on this machine, `data/<package>/` (see "Machine folder"). The `secrets` package keeps the packages' generated secrets in `data/secrets/generated/<name>.env` (mode 600, in a folder of mode 700) |

Executor keeps its database and keys in the `office-<name>_executor-data` volume.

| Address | Serves |
|---|---|
| `http://localhost:41440` | Executor's dashboard. Use exactly this address: it must match `BETTER_AUTH_URL` |

Override the port with `EXECUTOR_PORT`. Executor runs with `EXECUTOR_APPS_ALLOW_PRIVATE_FETCH=true`, so app code can reach the host's server; every app in that Executor shares this.

Executor apps reach OpenCode through `opencode.ts`, which reads the server's address, its credential host and the office's folder as the server sees it from the app's `office.ts`. The committed `office.ts` holds the template's example values; `office apps deploy` sends one for the office's server instead. The OpenCode account's label records the host it was connected for (`OpenCode (<name> office at <host>)`), because Executor sends the password only to the hosts an account was connected with; when the server's address changes the host, `office apps deploy` connects a new account and links it to every app.

The `office` package's plugin connects sessions to Executor as the `office-executor` MCP server (`<address>/mcp?elicitation_mode=browser`, with the key as a bearer token and OAuth off). It takes the address from the gitignored `.opencode/office-executor.url`, Executor's published loopback address (`http://localhost:41440`), which `office up` writes and `office down` removes, and the key from `office executor token`, the `office` on the server's PATH, so the key is never in the office folder. It reads both when it loads and again each time the address file changes (every `up` writes it, and so does saving a new key), and has OpenCode load its MCP servers again when either differs, so a new key reaches a running server. Without an address, or when `office executor token` fails, it registers nothing and logs why.

## Versions

`office.yaml`'s `tools` block pins the runtimes the office installs and says how old a release must be before anything takes it. The CLI supplies the versions a new office starts at. These are separate from the `office` executable's own version, which `office update` changes (see "Updating").

```yaml
minimum_release_age: 3d            # top level: package managers, mise and its tools, and every runtime below without its own
tools:
  executor:                        # the block form; { version: …, minimum_release_age: … } is equally valid
    version: 2.0.0-beta.49
    minimum_release_age: 7d
  mise: 2026.11.7                  # just a version: inherits the age above
  sfw: { version: 1.16.0, enabled: false }    # Socket Firewall; only sfw has enabled (default true)
```

- `minimum_release_age`, at the top level of `office.yaml`, is the office's age, `3d` when `office.yaml` sets none. It is an age as mise writes one: hours, days or weeks (`36h`, `1d`, `2w`); `0d` means no wait. It applies to the package managers and mise through the office's environment file (see "Socket Firewall"), and to the pins `office upgrade-tools` bumps in the office's mise files (see "Cron"). A package entry's own `minimum_release_age` replaces it only for the shared tools that package requires (see "Shared tools"); the office's other mise tools have no ages of their own.
- The runtimes are `executor`, `mise` and `sfw`. Each is a version, or a mapping of `version` and `minimum_release_age`, its own age for `office upgrade-tools`; without one it takes the general age. A mapping without `version`, or a runtime left out, runs this tool's default version. Any other key under `tools` or in an entry is an error naming it. Executor's is the version `office up` runs, mise's the one the shared tools run (see "Shared tools"), and sfw's the one `office up` installs. OpenCode, Claude Code and Codex aren't runtimes: each follows its vendor's release channel, unpinned, and its package updates it daily with the vendor's own updater (see "OpenCode on the host").
- An office that pins no runtime's version runs this tool's defaults, `office check` says so, and `office upgrade-tools` leaves them.

- `office.lock` is committed and written only by the tool. Its runtime pins, written by `office pin` (and `upgrade-tools`), hold the SHA-256 of each runtime's release file (mise's and sfw's linux-x64 assets, as GitHub reports them) and Executor's image digest. sfw publishes no checksum file of its own, so its entry holds GitHub's digest of each file, recorded when pinned, and also `platforms`, the digests of the linux-x64, linux-arm64, darwin-x64 and darwin-arm64 files `office up` installs from. An `office.lock` from before sfw was pinned reads with the tool's default sfw, and `office sync` adds `sfw` to an old `versions` block and its entry to the lock once. Change a version by hand, then run `office pin`. A lock that doesn't match `office.yaml` stops `office up --upgrade` and fails `office check`, naming `office pin`. Its `packages:` section, written by `office sync` and `office packages update`, locks each Git package's commit; each writer keeps the other section as it is, and refuses to rewrite a file whose other section it can't read. Every command that reads `office.lock` refuses a top-level key that is neither a runtime pin nor `packages` or `tools` (the desired releases `office bump` records), naming it, and nothing rewrites the file while one is there: a full sync stops before it writes anything. Seed receipts are not in `office.lock`; the `seeds` package keeps them in `.office/seeds/receipts.json` (see "Seeds"). An office whose lock still has the `seeds:` section an earlier release wrote must move it first, with the adoption step that release's notes give.
- `office up` runs what it last applied (`applied.json` in the state folder), so a bump the daily job records changes nothing until someone runs `office up --upgrade`. That prints the changes, refuses an older Executor than the office has run (its data only migrates forward), stops what changes and backs it up into `backups/`, starts the new versions, and, with the `executor` package, deploys every app whose upload changed, so each matches the new `apps` framework (its `up` runs on every `office up`).
- `office check` warns, without failing, when an upgrade is pending. For Executor, it checks the pin against the lock, the running image against the applied pin, service health, and deployed apps against the framework Executor serves.
- `office up` applies the pins of Executor and, while Socket Firewall is on, sfw. `office up --upgrade` also applies a bumped `tools.mise`: before anything stops, it installs that version in host-tools (checked against `office.lock`'s SHA-256 on linux-x64, the release's elsewhere), which needs this machine's consent (see "Machine"), and only then records it as applied; without consent, or when a check fails, it stops there and the shared tools keep running the applied mise. A host mise that already reports the bump is applied as it is. A `tools.mise` moved back to an older version, followed by `office pin`, is applied the same way. The `opencode` package's daily job upgrades OpenCode through its native updater, and the `claude` and `codex` packages' jobs update theirs. `office check` reports the host server's OpenCode version.

## OpenCode on the host

1. Install OpenCode's native launcher if `~/.opencode/bin/opencode` isn't there yet; `office setup` and `office up` need it before the `opencode` package's own install runs:

   ```sh
   curl -fsSL https://opencode.ai/v2/install | bash -s -- --no-modify-path
   ```

   Then put the server's password in the state folder:

   ```sh
   password=$(~/.opencode/bin/opencode service get password) && mkdir -p <state> && (umask 077; echo "OPENCODE_PASSWORD=$password" >> <state>/secrets.env)
   ```

   An office without `opencode:` skips this step.

2. `office setup` once, which asks whether the office may manage this machine (see "Machine"); `--manage-machine` says yes unattended.
3. `office up`. It starts `executor` and the office's own services, writes the MCP files above, installs Socket Firewall (see "Socket Firewall"), runs `mise trust` and `mise install` (through sfw) for the root's `mise.toml`, then `mise install` from `/` for the office's machine-wide files (`.office/mise/` and `machine.toml`, through their links; it says what to run when there are none), and installs the cron timers.
4. `office check`. With the `executor` package, `office up` has deployed the apps for the host's server.
5. Accept the shell startup update during setup, or follow the printed instructions. Open a new terminal to load the changes (see "Socket Firewall").

Containers reach a server on the host's loopback through `host.docker.internal`; with Docker Desktop on WSL that reaches a server listening on `127.0.0.1` in WSL, so nothing listens on another address. Sessions start at the office's own path, so the server also loads its global configuration and every `AGENTS.md` from the office up to your home folder.

### Managed OpenCode (Linux with systemd)

```yaml
opencode:
  url: http://127.0.0.1:49374
  env_commands:
    GITHUB_MCP_TOKEN: gh auth token
secrets:
  server: secrets/server.enc.yaml
```

Use the same loopback address as OpenCode's background service (`opencode service get port`; the default is 49374). Leave its password in OpenCode's service settings and put the same password in `<state>/secrets.env` as above. The service registration and the session database stay where OpenCode keeps them. Leave OpenCode's background service enabled in its own settings (`disabled` makes interactive clients use a separate server), and do not set `opencode service set env` variables: OpenCode gives those precedence over the unit. Leave `opencode:` out for an office with no OpenCode server: office then writes no unit, `office check` skips the server's checks, and an Executor app that needs the server (such as the template's `executor-apps/opencode/`) fails to deploy, so remove it too.

With machine-management consent and after `office sync`, `office up` writes and enables `office-<name>-opencode.service` through the same hash-backed writer as packages' native units (see "Host services"), its hash kept in the machine record: it refuses a file there the record doesn't list, a file changed since office wrote it, a unit systemd loads from another file and a drop-in. It uses `~/.opencode/bin/opencode` if installed there (step 1 above, or later the `opencode` package's install, see below), otherwise looks in the user and system bin directories in the unit's own PATH. It reuses a recorded nonstandard path while that executable is available; the first `up` with a nonstandard installation finds it on PATH. It sources the office's `env.sh` so agents get the same Socket Firewall wrappers, package settings and release ages as the terminal. The unit itself never installs or upgrades OpenCode or Claude Code.

For LAN access, add `listen_host: 0.0.0.0` under `opencode:`, keeping `url: http://127.0.0.1:49374`. Only the managed OpenCode listener binds all IPv4 interfaces; local clients still use loopback and containers still use `host.docker.internal`. From another device connect to `http://<host-LAN-IP>:49374` with the service credentials. On WSL the Windows network must also route or forward the port to WSL. Removing `listen_host` restores the loopback default. Apply a listener change from a separate terminal with `office up --upgrade`.

The required `opencode` package installs OpenCode's native launcher, `~/.opencode/bin/opencode`, when `office up` runs `mise install` and it is missing: `scripts/install.ts` downloads <https://opencode.ai/v2/install> and runs it with `--no-modify-path`, so no shell startup file changes (`mise run opencode:install` repairs an install). It also schedules `package.opencode.upgrade` at **07:30 UTC daily**. In an office without `opencode:` the job prints `office: this office has no OpenCode server; nothing to upgrade` and exits 0; the install and the timer are there all the same, since the package is required. Otherwise it runs the recorded Socket Firewall's `sfw opencode upgrade` on the native launcher. It refuses to upgrade OpenCode without a verified office-installed firewall, and holds a machine-wide lock (`upgrade-opencode.lock` in the machine folder) across the upgrade and its verification. The upgrade follows OpenCode's release channel, not YAML pins or the ordinary dependency minimum age. While the office has `opencode:`, `env.sh` disables OpenCode's background auto-update with `OPENCODE_DISABLE_AUTOUPDATE=1` for terminals that source it and for the managed unit, and, when the office selects the `claude` package, Claude Code's with `DISABLE_AUTOUPDATER=1`; it does not configure independently launched clients.

To run the same job on demand, use `office cron run package.opencode.upgrade` from a separate terminal, not from a terminal owned by the managed server: an upgrade restarts the server. To reschedule or disable it, override it in the cron package's settings, `- { name: cron, settings: { overrides: { package.opencode.upgrade: { schedule: '15 9 * * *' } } } }` or `{ enabled: false }`, and run `office up`. Disabling the job leaves the shared auto-update policy in place, and stops only the scheduled run: `office host-opencode-upgrade`, run directly, still upgrades the office's server.

Claude Code and Codex are packages an office selects: [`claude`](packages/claude/README.md) and [`codex`](packages/codex/README.md). Selecting one is how an office gets the tool installed and kept updated: each installs the vendor's native launcher (`~/.local/bin/claude`, `~/.local/bin/codex`) by running the vendor's own installer when `office up` runs `mise install`, and runs the vendor's updater (`claude update`, `codex update`) in a daily job of its own, `package.claude.update` and `package.codex.update`, at 07:30 UTC, refusing a launcher that isn't the vendor's native one and passing quietly while none is installed. An office that selects neither is left with whatever the machine has: office neither installs nor updates them. Neither package edits a shell startup file: Claude Code's installer only prints the line to add, and the `codex` package runs Codex's installer so that it finds nothing to add (see its README).

Only an OpenCode version mismatch or a verified client takeover triggers reconciliation; the `claude` and `codex` packages' updates leave the server alone. The updater verifies the registered version and systemd PID after a restart. Session records persist, but an active prompt or persistent terminal can be interrupted. A connected client using automatic discovery can compete to start a server; the updater attempts at most one verified takeover and reports a failure if it cannot reclaim the address safely. An explicitly attached client (`opencode --server <managed URL>`, with its normal password environment) does not start a competitor. Check the timer's service journal if a run fails.

- **Start and check.** Plain `office up` starts a stopped service and leaves a running one alone: when the unit, `env.sh`, encrypted secrets or the packages' [OpenCode config entries](docs/opencode-authoring.md#set-opencode-config) have changed, or, while a local package's plugin is linked, the office's SDK copy under `.office/node_modules/@office/sdk` (which that plugin imports and OpenCode keeps until it restarts), it keeps the installed unit and the running server, and reports the change as pending, saying when the SDK is why, never as verified, even when the running server already has the current settings but the installed unit is another one. `office up --upgrade` writes a changed unit and reloads the user manager, then queues the restart; an unchanged server running the current settings isn't restarted or reloaded. The server counts as verified only when its authenticated `/api/info` PID is the unit's main PID and it runs the current settings. `office setup`'s restart offer writes a held unit before restarting. `office down` stops the cron timer and managed service, keeps the unit file, and prevents the installed unit from starting again before `office up`. `office check` compares the unit to what the office would write (matching, pending or different), reports whether it is enabled and active, verifies that the server PID is the unit's PID, and checks encrypted secrets.
- **Take over.** Plain `office up` refuses if a registered service is running outside the unit or the old `opencode-serve.service` is active. Disable any old supervisor and its restart timer yourself: the office does not disable or delete units it didn't write. `office up --upgrade` takes over the verified local OpenCode background service; another listener must be stopped by its owner. Restart is queued in systemd, so it finishes even when called from an OpenCode session that is disconnected. Saved sessions survive; open terminals and in-flight work may not.
- **Recover after an OpenCode client restart or upgrade.** A TUI or desktop client may replace the server outside the unit and that replacement won't get office settings or secrets. `office check` detects it; `office up --upgrade` returns ownership to systemd. Use the same OpenCode version for the server and clients. Use `office down`, not `opencode service stop`, to stop the unit; systemd may restart a process stopped from outside. Remove `opencode:` and `secrets.server`, then `office sync` to stop, disable and remove the unit, or run `office sync --release-machine` to release all machine files; a unit changed by hand, loaded from another file or with a drop-in stays, reported. Use a separate terminal when removing a running unit.

`opencode.env_commands` is optional. Each command runs through `/bin/sh` in the office root before secrets are decrypted. The office's absolute gh is used for direct `gh` calls when available. Trimmed stdout becomes the variable. On failure the variable is left unset and the journal names the variable, not either output stream, so a logged-out gh need not keep OpenCode down. Put commands here, not literal credentials.

## Socket Firewall

[Socket Firewall](https://github.com/SocketDev/sfw-free) (`sfw`) runs a package manager behind a local proxy that refuses packages Socket has confirmed as malicious, at any depth of the dependency tree. Every office uses it unless `office.yaml` turns it off, with `enabled: false` in sfw's entry:

```yaml
tools:
  sfw: { version: 1.16.0, enabled: false }
```

An office selects and installs its shared tools only behind it, so with it off they wait (see "Shared tools").

- **Wrappers.** `npm`, `npx`, `pnpm`, `pip`, `pip3`, `uv`, `uvx` and `cargo` are links to one script in a folder first on PATH. It drops its folder from PATH, so sfw finds the real command, and runs `sfw <command>`; a nested call (an npm script running npm) reaches the real command behind the same proxy, and `OFFICE_BEHIND_SFW=1` keeps a wrapper reached again from starting a second sfw. The folder's `mise` runs `mise install`, `use` and `upgrade` behind sfw, `reshim` without the folder (so mise points its shims at the real mise) and anything else as the real mise under the name it was called by, which mise's shims and `mise activate` rely on. Wrappers, not aliases, so agents' non-interactive shells are covered too. `src/features/tools/sfw.ts` is the one list.
- **Release ages.** The environment file makes package managers and mise take only releases at least `minimum_release_age` old (top-level in `office.yaml`, `3d` by default), with the firewall on or off, each in its own unit. For `3d`: `NPM_CONFIG_MIN_RELEASE_AGE=3`, `pnpm_config_minimum_release_age=4320`, `UV_EXCLUDE_NEWER="3 days"`, `PIP_UPLOADED_PRIOR_TO=P3D` and `MISE_MINIMUM_RELEASE_AGE=3d`. npm and pip count whole days, so an age in hours rounds up to the next day and never waits less (`36h` is `2` and `P2D`); pnpm takes minutes, uv `36 hours`, mise the age as written. With `0d`, npm and pnpm get `0` (pnpm otherwise waits a day of its own), mise `0d` (which turns off its own one-day default), and uv and pip, which wait for nothing unless told, get no variable. mise's variable overrides a `minimum_release_age` under `[settings]` in any mise config file, so the office's age applies wherever the office's environment is loaded; `office check` notes a different one in the office's `machine.toml` or `mise.toml`, and a package can't set any of these variables. A package entry's own `minimum_release_age` (beside its `settings`) applies only to the tools that package requires through `@office/tools`, when `office bump` selects them (see "Shared tools"). Adopting this release in an existing office: move `tools.minimum_release_age` to the top level of `office.yaml` as `minimum_release_age`, with the same value; the runtimes' own ages under `tools` and every other setting stay as they are, and every reader (the environment file, `upgrade-tools`, each runtime without an age) takes the same value as before. The CLI doesn't move it: until it is moved, office.yaml fails with `tools: has an unknown key minimum_release_age`. npm older than about 11.10 ignores its variable with a warning (11.6.2 does, 11.20.0 doesn't), uv before relative durations rejects `3 days` (0.9.5 fails, 0.13.8 works), and pip before 26 has no `PIP_UPLOADED_PRIOR_TO`: pin current ones.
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
| `sfw/sfw` | `office up`, while the firewall is on | Socket Firewall at the applied version, downloaded from GitHub for this platform, checked against `office.lock`'s digest and its own `--version` |

Each is a file in the machine record, with the usual rules: `office check` has a line per file (sfw's names the installed version against the applied and pinned ones), turning the firewall off removes `sfw/`, and `office sync --release-machine` removes everything. These names carry no office name: the folder is the tool's own, a machine has one managing office, and your startup file names one stable path. Until `office up` has installed sfw, the wrappers refuse to run downloads rather than run them unchecked. `office up` installs sfw before the office's tools, whose `mise install` it runs through the mise wrapper.

For an interactive Zsh prompt, select the optional [shell package](packages/shell/README.md). It installs pinned Oh My Zsh, Powerlevel10k and plugins, and seeds editable prompt and personal settings. With this package, setup offers one guarded startup line in Zsh instead of the two ordinary lines below.

Host `office setup` offers to update the detected shell's interactive startup file (`~/.bashrc`, or `.zshrc` in `$ZDOTDIR` or home). It checks for existing mise activation and office environment lines, including literal sourced files. With your confirmation it adds missing activation before the office environment, so the wrappers stay ahead of mise's tool folders. For manual setup, put this after `mise activate`:

```sh
[ -r "$HOME/.local/share/office/env.sh" ] && . "$HOME/.local/share/office/env.sh"
```

`office check` says, as a note, whether your shell has it: the current shell has sourced it (`OFFICE_ENV_FILE`), or a startup file (`.zshenv`, `.zprofile`, `.zshrc`, `.zlogin` in `$ZDOTDIR` or home; `.bashrc`, `.bash_profile`, `.profile`), read through its link, as a dotfiles repository keeps it, or a file one of them sources, names the file. A line built at run time isn't seen.

The OpenCode server doesn't read your startup files, so its agents' commands get the environment only when the server's own environment sources the file: the managed server's unit does (see "Managed OpenCode"). For a server you run yourself, put the wrappers' folder first on the `PATH` of the unit you run it with.

## Cron

Scheduled jobs are the core `cron` package's. Packages declare theirs; the office adds its own and changes packages' in the cron package's settings. A core package need not be listed in `office.yaml`; list it once to configure it:

```yaml
packages:
  - name: cron
    settings:
      jobs:
        daily-report: { schedule: '0 6 * * *', script: cron/daily-report.sh }
      overrides:
        package.office.upgrade-tools: { enabled: false }
        package.references.update: { schedule: '0 5 * * *' }
```

Schedules are five-field UTC cron expressions or time macros such as `@daily`. A script is a regular `.sh` file, given as a plain relative path inside its declaring package (or the office folder, for the office's own jobs), reached through no symlink. Every job runs under `/bin/sh` from the office root, with `OFFICE_CRON_COMMAND` set to the `office` that runs it. `office cron list` prints the ids, one per line: `office.<name>` for the office's own jobs, `package.<package>.<name>` for a package's. `office cron run <job-id>` runs one now and exits with its script's status. Keep a job's name when renaming its script: the id, which names its timer, follows the name.

`jobs` are the office's own; they have no overrides, so edit them. `overrides` are keyed by a package job's id and can set `schedule`, `enabled` or both. An override naming a job no selected package declares (one of a package since deselected, say) is an error, as is one naming the office's own job.

A package declares a job in its `setup` with `cron.jobs.add` from `@office/cron`, listing `@office/cron` under `office.dependencies` in its `package.json`. For example, in `packages/reports/office.ts`, with `printf 'report from %s\n' "$PWD"` in `packages/reports/scripts/report.sh`:

```ts
import { Effect, Schema } from "effect";
import { cron } from "@office/cron";
import { Package } from "@office/sdk";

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

**Where a mistake is found.** The jobs registry checks a declared job's shape, name, schedule and script path. A bad entry or invalid cron settings fail `office sync` before it switches the package set. A script that isn't there, an override for an unknown job, or a host schedule a timer can't express is found by the cron package's `sync`, after the switch: sync exits 1 naming the package and the job. A disabled job is checked all the same.

**When a schedule takes effect.** `office sync` checks every job and changes no timer. `office up` installs, updates and removes timers; until then `office check` reports the difference. A job's eligibility is read when its timer fires, so one disabled since the last `up` doesn't run.

**A broken package stops every job.** `office cron run`, like every package command, loads every selected package, the office's own jobs included: while one fails to load, every scheduled run fails naming it, until it is fixed or removed from `office.yaml`. `office check` names it.

`office up` installs a systemd user timer and service per job, named `office-<name>-cron-<job-id>`, with UTC `OnCalendar` and `Persistent=true`; the service runs `office --office <dir> cron run <job-id>`. An existing timer catches up once after a missed interval; one enabled for the first time waits for its first scheduled time. A schedule can't restrict both the day of the month and the weekday, since a timer can't express cron's either-day rule. `office down` removes them through the cron package's `down`, even with another package broken; if the cron package itself can't load, its timers stay installed, `office down` says so and exits 1, and the office's own shutdown still completes. `office check` names a timer that is missing (a job's service left without its timer included), inactive, on another schedule or no longer wanted, and a leftover service no job wants.

The required `references` package supplies `package.references.update` (06:00 UTC), which runs `office references update`, and the required `opencode` package `package.opencode.upgrade` (07:30 UTC; see "Managed OpenCode"). The required `office` package supplies these daily jobs:

- `package.office.upgrade-tools` (06:30 UTC): `office upgrade-tools --commit`.
  - Up to three runtime release checks run at once. Office caches GitHub release pages under `release-pages/` in the office state directory and checks each page with GitHub on every run. An unchanged page needs no download; if GitHub is unavailable, the lookup still reports a failure. Minimum release ages are evaluated at the time of the run.
  - For the root's `mise.toml` and `machine.toml` (never a clone's), it checks the file's requests together with `mise outdated --bump --json` and the office's `MISE_MINIMUM_RELEASE_AGE`. It leaves ranges alone and installs each eligible upgrade before rewriting its exact pin, keeping the rest of the line (its comment included). A failed install keeps the old pin. `machine.toml` waits while the packages don't load, and its holds of shared tools stay as they are.
  - For the runtimes' versions in `office.yaml`, it reads each project's newest hundred GitHub releases without a login, keeps the line the office runs (`v<semver>` tags for mise and sfw; Executor's `executor@2.…` pre-releases, not its v1 line), drops releases younger than the age, and takes the highest version, never a lower one than the pin. It confirms the release file, or Executor's image on ghcr.io, exists, then rewrites only those version lines in `office.yaml` and `office.lock`. A failed lookup (GitHub's rate limit, no network) skips that tool and is reported. It never rebuilds or restarts anything.
  - A runtime waits its own `minimum_release_age` under `tools`, else the office's top-level `minimum_release_age`; every mise tool waits `minimum_release_age`, the age its package manager waits in the office's environment, so mise never picks an `npm:` or `pipx:` version that pnpm or pip then refuses. pnpm also checks each dependency's age, so a release old enough can still pull in a newer dependency it refuses: that install fails, the job reports it, and the pin stays.
  - It rewrites only the version of each entry, in whichever form it is written (`mise: 2026.11.9`, `{ version: …, minimum_release_age: … }` or the block form), keeping comments, quotes and order; a runtime the block doesn't list yet is added at its end. In an office.yaml from before `tools` it bumps `versions`.
  - It skips a file with uncommitted changes (for the versions, `office.yaml` or `office.lock`). Changed files (and a `mise.lock` beside them, if the office uses one) go into one commit, such as `chore: bump mise 2026.11.7 → 2026.11.9, node 26.13.1 → 26.14.0`, made as the office's git identity from `office.yaml`, else `office cron <office-cron@localhost>`, through `git -c`, so no git config changes. It never pushes, even when the office has GitHub credentials. The job logs upgrades and failures and exits non-zero on a failure, so it counts as missed and runs again at the next start.

## Standalone skills

The official `skills` package delivers **standalone skills** selected by ID to the root's `.agents/skills/<id>`, where every session in the office finds them. Selecting a source offers its skills; only the IDs under `enabled` are delivered. Skills registered by a package's OpenCode plugin are separate (see [registering assets](docs/opencode-authoring.md)).

```yaml
packages:
  - name: skills
    settings:
      sources:
        - folder: skills                     # each child folder holding a SKILL.md, by folder name
        - repo: https://github.com/example/agent-skills.git
          ref: 0123456789abcdef0123456789abcdef01234567  # the full commit sync uses; office skills update moves it
          track: 'v2.*'                      # optional: a branch such as main, or a pattern of stable SemVer tags
          skills:
            - { name: review, path: engineering/review }  # copied to .agents/skills/review
      enabled: [review]
```

A skill comes from one of four sources. Its ID names its destination:

| Source | Offers | ID |
|---|---|---|
| A package's `skills.add(ctx, { directory })`, from `@office/skills` in its `setup` | That one folder of the package; the package declares `@office/skills` as a dependency | The folder's last part |
| A package's `skills.add(ctx, { folder })` | Each child folder with a `SKILL.md` in the office-relative folder the package names | The child's name |
| `{ folder }` | Each child folder of that office folder holding a `SKILL.md`; no folder is scanned unless a source names it | The child's name |
| `{ repo, ref, track?, skills }` | Each named folder of the repository at the commit `ref` | Its `name` |

- For tool-made skills, give `tools.require` a [`postinstall` script](#tool-postinstall-scripts) that writes `<id>/SKILL.md` folders to `$OFFICE_PACKAGE_DATA/skills`, then offer the parent with `skills.add(ctx, { folder: ".office/data/<package>/skills" })`. See [the example package](examples/generated-skills/packages/spec-kit). Tool-made skills aren't pinned like Git skill sources, and the script or CLI may fetch outside Socket Firewall.
- While a package's offered folder is missing, sync and up name it on one line and defer unoffered enabled IDs, keeping earlier copies. Up also defers folder offers from a package whose postinstall failed during that run. When all folders are available, an enabled ID without a source fails. To withdraw a package's copied skills, disable those IDs and sync; the package's output stays in place.
- An ID is lowercase letters and digits joined by single dashes. `office skills list` prints each offer's ID, source and status, flags conflicts and unoffered enabled IDs, and names missing folders or unfetched Git sources on standard error. It reads the settings and packages as they are now, fetching and writing nothing.
- `office sync` fetches each Git source's pinned commit into `.office/skills/git/` once and checks every named skill, including disabled IDs. `office up` reconciles the same deliveries after the tool scripts run, without fetching Git. Skills from Git, package `{ folder }` offers and managed packages are copied as whole folders; office settings' `{ folder }` sources and local packages' `{ directory }` offers are linked. Changed copy files are replaced by rename, so a running OpenCode picks them up and unchanged files stay untouched. A symlink inside a copy source stops delivery and is named.
- `.office/skills/links.json` records the office-relative folder names under `copies` and link targets under `links`. A recorded copy is restored by sync; a recorded link is owned only while its target matches. Sync keeps these exact destinations out of Git and excludes a copy before its first file. A destination it doesn't own stops the skills step before any deliveries change. Sync and `skills update` release exclusions for changed or missing recorded links before fetching. `office check` reports missing or edited copies, missing or stale links, invalid sources and occupied destinations without writing anything.
- `office skills update` checks each tracked Git source's candidate commit before changing its `ref` in `office.yaml`. It follows a branch tip or the highest matching stable tag, preserves comments, then delivers enabled skills without waiting for a sync. It reports the old and new commit and a comparison link for GitHub sources. It stops at the first failure; earlier updates stay applied. `office refresh` runs this step when the skills package is selected. Both require the package to have been synced since selection.
- To stop using standalone skills, empty `enabled` and sync to withdraw the deliveries and exclusions, then remove the package from `office.yaml`. Removing the package first leaves its deliveries on disk for you to remove.

## Packages

A package is a capability an office opts into, where the tool itself holds only what every office needs to run. It is a folder of the same shape, whatever its kind:

```
<name>/
  package.json          # names its definition, the office packages it depends on and what it shares
  office.ts             # package definition, at the path package.json names
  plugin/               # an OpenCode plugin it registers with opencode.plugins.add: everything it gives OpenCode
  skills/<id>/SKILL.md  # skills that plugin registers
  scripts/              # package-owned, for tooling and CI
  gui/                  # a desktop app panel it registers with opencode.panels.add: src/, package.json (build dependencies), dist/gui-experimental.cjs (built, committed)
  compose.yaml          # services it adds to the office's compose project
```

There are three kinds, by where a package comes from:

| Kind | Comes from | `office.yaml` entry | Lives in the office at | Editable |
|---|---|---|---|---|
| Shipped with the CLI (core or official) | Inside the `office` executable | `- name: knowledge` (a core package needs no entry) | `.office/packages/<name>/` | No |
| Remote | Another repository | `name` with `repo`, `path` and `ref` | `.office/packages/<name>/` | No |
| Local | Written in the office | `- name: mine` | `packages/<name>/` | Yes |

- An entry without `repo` names a package shipped with the CLI when this tool ships one of that name, and the office's own otherwise; a local package can't use such a name. The core `references` package needs no entry; list it to declare the office's own references in its settings (see "References").
- A **core package** ships with the CLI and is always on: `tools`, `mise-integration`, `opencode`, `office`, `references`, `seeds`, `cron` and `secrets`. A core package need not be listed; list it once to configure it. An **official package** ships with the CLI and is on when `office.yaml` lists it: `executor` (see "Executor apps"), `knowledge`, `artifact-share`, `design`, `github`, `browser`, `commit-hooks`, `secret-scanning`, `aws-emulator`, `fanout`, `repos` (working repositories, see [its README](packages/repos/README.md)), `skills`, `typescript-lint`, `systemd` (see "Host services"), `desktop`, `claude`, `codex`, `warming`, `workflows` and `worktrees`.
- `office` is a core package: an optional entry may only configure its settings (below). It holds what every office needs from OpenCode, given by its plugin: the guidance for a session's folder (which `office instructions` prints), the `office` skill, the `office-executor` MCP server (see "Runtime"), and the `compact_session` tool, which compacts the calling session once its current reply ends.
- A built-in package follows the `office` executable. If a new executable ships the name of a selected local or Git package, `sync`, `packages update` and `refresh` stop before changing either source, its pin or its links. Rename the package and selection to resolve the collision. Full sync still recognizes the historical untracked first-party entries for the original built-ins.
- A remote package moves when its `ref` changes: a tag, a branch or a full 40-character commit SHA (git can't fetch an abbreviated one). With `track` (a branch, or a tag pattern such as `v1.*`, resolved as `office packages update` describes), `office packages update` moves `ref` to the full SHA it resolves and applies the package; `office sync` installs whatever `ref` pins and never moves it.
- `office.lock`'s `packages:` section records each Git package's `repo`, `path`, `ref` and the full `commit` that `ref` resolved to, sorted by name. While an entry's `repo`, `path` and `ref` match `office.yaml`, sync installs exactly that commit on every machine, whatever the tag or branch points to now. When they differ, or the package is new, sync resolves `ref` again and rewrites the entry; a deselected package's entry goes. A rejected candidate leaves the lockfile as it was. Sync writes the section after installing the package folders; an application failure leaves the new section and folders in place. Run `office sync --packages` again to finish applying. An office without Git packages has no `packages:` section, and one without an `office.lock` gets one holding only that section. To move an untracked tag or branch on purpose, run `office packages update`. Sync reports each entry it adds, moves or removes (`office.lock: locked <name> at <commit>`, `office.lock: removed <name>`); commit `office.lock` after it changes.
- Local packages in `packages/` are committed with the office. Pulled-in ones live in `.office/packages/`, which sync keeps out of Git (see "Office's plumbing stays out of Git"): a fresh clone gets them from its first `office sync`, which restores built-ins from the executable and fetches a remote package at the commit `office.lock` locks (else at its `ref`), and changes are reviewed through `office.lock` and `office.yaml`. A CI workflow should get a pulled-in package's files the same way: install the `office` version the office pins and run `office sync --packages` before using them. For existing Pages workflows that commit the renderer, see [artifact-share migration](packages/artifact-share/README.md#install). A built-in package's `test/` stays in this repository, which runs it with `pnpm test`, and so do its panel's sources: of its `gui/`, an office gets only `gui/dist/`, the committed bundle.

`.office/packages/` is a dot-folder, so searches and a plain `ls` skip what the office pulled in; `packages/` holds only the office's own packages. A pulled-in package is read-only: its `.source.json` records the SHA-256 of each file as installed (and, for a remote package, the repository, path, ref and commit). `office check` fails when a file differs from the record. `office sync` repairs a built-in from the executable. For a remote with the same declared source and ref, it fetches the **locked commit** from `office.lock` (else the recorded one), even if the tag or branch moved. If that commit is unavailable, repair fails, naming it, and leaves the copy and the lock in place. If the record itself is damaged, the lock still names the commit; without a lock entry, restore the record from office history or pin the full commit SHA. To change a package, copy it into `packages/` under a name of your own and list that instead.

Every package has a `package.json`. It is npm's format, but office never fetches anything from a registry and a package is never published:

```json
{
  "name": "@office/notes",
  "description": "Publish office notes",
  "private": true,
  "exports": { "./format": "./format.ts" },
  "office": {
    "definition": "./office.ts",
    "dependencies": ["@office/references"]
  }
}
```

- `name` is `@office/<name>`, the name `office.yaml` selects it under, and `description`, optional, says what it is for. The definition states neither. No package can be called `sdk`: that name is `@office/sdk`'s.
- `office.definition` is the path of its definition module inside the package. Office looks for no file by name; a package without a `package.json`, or whose `office.definition` is missing or leads outside the package, doesn't load, and the error says what to add.
- `exports` is its public API: what another package may import, as `@office/notes` (the `"."` entry) or `@office/notes/format`. An import of a path it doesn't list fails with Bun's own error. `"exports": {}` shares nothing; a package that leaves `exports` out makes no promise, and its files can be imported by path.
- `office.access`, optional, is the path of the package's access declaration inside the package: the repositories it reads or pushes to, which `office setup` reads before it clones anything. See "Full-sync work and access".
- `office.dependencies` lists the `@office/<name>` packages it requires: each that its definition or the modules it shares import, type-only imports included. A provider imported only from an integration module is optional and goes in `office.integrations` instead; see "Optional integrations". Each dependency must be selected (the core packages always are); a missing one stops sync and every package command before any package loads, naming both and saying to add it to `office.yaml`. Declaring a dependency doesn't select it, and an import that isn't declared isn't checked yet. `@office/sdk` is always available and is never listed: listing it is a problem that stops sync and every package command. Package managers ignore the `office` key, so nothing asks a registry for an `@office` name.
- A package may keep its own `devDependencies` and `node_modules` for its tests, plugin and tools. Its definition and the modules it shares import only `@office/…` packages, `effect`, `effect/process`, Node's built-ins and its own files: a library pnpm installs doesn't resolve its own dependencies when a definition loads. The executable supplies `effect` and `effect/process`, its own copies whatever is on disk; it supplies no other `effect/*` module, so a definition that imports one, such as `effect/http`, doesn't load in an installed `office`.

Sync links each package it loads as `node_modules/@office/<name>` in the package set it publishes, and the compiled `office` loads every definition through that link, so a package's `@office/…` imports resolve inside the set it belongs to: on the first sync, while sync checks a new set, and afterwards. Beside the links it writes `node_modules/@office/sdk`, the SDK's own source, as types for editors and `tsc`: its root entry throws at runtime, since a package office loads always gets the executable's SDK. Its `@office/sdk/applied-settings` entry runs: a package's Bun script reads its applied settings through it (see "Applied settings"). For editors it links `packages/node_modules/@office` to the published set (kept out of Git; a real folder there is yours and is left alone), so TypeScript follows the same imports with no generated configuration: the template's `tsconfig.json` just includes `packages`. Running from source (`bin/office`) resolves a local package's imports through that editor link, against the published set rather than the one being checked; offices run the compiled `office`.

The SDK's types and `@office/sdk/applied-settings` import `effect`, which sync doesn't write. So for `tsc`, the editor and the scripts Bun runs from the office, an office needs `effect` installed in its root at the exact version the executable carries, the `effect` pin in this repository's `package.json` (4.2.1 for this release): `pnpm add --save-dev --save-exact effect@4.2.1` writes the office's `package.json` and a `node_modules/` the template's `.gitignore` already ignores. `office init` doesn't do this yet. `office check` warns when the copy at the root is another version than the executable's, or missing while the office has packages of its own, and names the command that installs the right one. A definition never loads this copy, and a plugin gets OpenCode's.

A module definition's default export is `Package.define({...})` from `@office/sdk`, the one thing a package imports to be a package. Anything else fails to load, naming the package and saying to use `Package.define`; so does a key or a `setup` call the SDK doesn't have. `@office/sdk` is the executable's own copy whatever is on disk, in every process that loads a definition, and has named exports only: `Package`, `Registry`, `PackageError`, `ExecutorRequestError` and the types.

```ts
// packages/notes/office.ts
import { Effect, Schema } from "effect";
import { Package } from "@office/sdk";
import { defaultTitle } from "./defaults.ts"; // a sibling exporting a string

export default Package.define({
  settings: Schema.Struct({
    title: Schema.String.annotate({ description: "Page title" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(defaultTitle))),
  }),
  commands: {
    "notes title": { summary: "Print the page title", aliases: ["notes heading"], result: ({ settings }) => Effect.succeed(settings.title) },
  },
});
```

Office loads the module synchronously as trusted code when it reads the package, including during `check`. Ship its relative imports in the package; consumers need no build step or dependency install.

#### Functions return Effects

Every function a definition gives Office returns an [Effect](https://effect.website/docs): `setup`, `sync`, `fullSync` and each of its items' `run`, `check`, `up`, `down`, a command's handler and an integration's `setup`. Office runs it with three platform services, `FileSystem`, `Path` and `ChildProcessSpawner` (the SDK calls them `PackageServices`), so a package reads and writes files through `FileSystem` and runs processes with `ChildProcess` from `effect/process`, never through `node:fs` or `node:child_process`.

Each capability on a function's inputs that does work returns an Effect too: `exclude`, `updateExcluded`, `replaceSetting`, `host.timers`' calls, `executor.request` and `executor.linkOpenCode`, and in `setup` `ctx.registry`, `ctx.providers.require` and every handle's `add`, such as `seeds.add`, `cron.jobs.add` and `tools.require`. `yield*` each one. An Effect only describes work, so one that isn't yielded never runs: a `seeds.add(ctx, …)` statement without `yield*` typechecks and adds nothing. In `setup` and an integration's `setup`, office notices: a setup that built such an Effect and never ran it fails its package, naming each one, such as `its setup built Effects it never ran: add to seeds; each needs yield* to take effect`. What only reads stays a plain value: `office`, `settings`, `args`, `entries(handle)` and `providers.selected(name)`.

Write a definition's own functions as arrows that return an Effect, as `sync` below, or pass a function of the package's whose parameters are typed. The arrow takes the types of its inputs, the decoded settings included, from the definition. `Effect.fn("…")(function* (inputs) { … })` in that place doesn't: its inputs are silently `any`. Keep `Effect.fn("<package>.<operation>")` for the package's own exported functions, whose parameters you declare.

A function fails with an error that has a `message`: `PackageError` from `@office/sdk` for a package that needs no error of its own, or a `Schema.TaggedError` of the package's. Office prints the message as the failure's one line, such as `office: <message>` for a command, so fail rather than throw. An Executor request fails with `ExecutorRequestError`, whose `status` holds Executor's error status when it answered. A file or process failure is the platform's error, whose message is Effect's wording, such as `PermissionDenied: FileSystem.writeFile (<path>)`.

```ts
// packages/notes/office.ts
import { Effect, FileSystem, Path, Schema } from "effect";
import { Package, PackageError } from "@office/sdk";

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
| `commands` | Its CLI commands by name: `{ summary, usage?, aliases? }` and exactly one handler, `result` or `run` (see below). The handler receives `{ office, machineData, entries, settings, args, executor, replaceSetting, updateExcluded }`: `office`, the office's folder (`dir`), its `name`, the `launcher` that runs office here and `serverSecrets`, the office-relative file `secrets.server` names, when it names one; `machineData`, the package's machine folder (see "Machine folder" below); `entries`, which reads a registry; the package's settings as `office.yaml` has them in that run; `args`, the words typed after the command's name; `executor`, the office's Executor (see "Executor access" below); `replaceSetting(path, value)`, which rewrites one scalar that already exists in the package's own settings in `office.yaml`, keeping every other character of the file; and `updateExcluded` (see `up`). `usage`, such as `<path>`, follows the name in help. A package with only `commands` works |
| `sync(inputs)` | Optional. Runs at each sync that switches and applies the package set with every selected package loaded, after every `setup`, with `{ office, machineData, entries, settings, exclude, updateExcluded }`. Succeeds with the lines to print, which sync shows under the package's name. See "Sync and check functions" |
| `fullSync(inputs)` | Optional. Work only a full `office sync` does, as a list of items `{ item, run(output) }`, each shown as a part of sync's progress; see "Full-sync work and access" |
| `check(inputs)` | Optional. Runs at `office check` with every selected package loaded, with the same inputs, `host`, whose timers it can only read: `host.timers.set` and `clear` fail there, and `executor`, which only reads: anything but a GET, and `linkOpenCode`, fail. Succeeds with problems, each `{ level: "warning" \| "failed", message }`. It only reports: it must write nothing |
| `committed` | Optional. Folders directly under `.office/` that are committed, such as `.office/seeds/`: sync leaves each out of the block that keeps `.office/` out of Git |
| `setup(ctx)` | Optional. `ctx.settings` (decoded, defaults applied), `ctx.registry(handle)` to register a registry the package owns, and `handle.add(ctx, value)` to add to one. `ctx.providers.selected(name)` tests selection without loading the unscoped package name (such as `executor`); `ctx.providers.require(name, what)` fails when it isn't selected. See "Optional integrations" |
| `up(inputs)` | Optional. Runs at the end of `office up`, after the office's own work, with every selected package loaded, in loading order, with `{ office, machineData, entries, settings, host, executor, updateExcluded, toolPostinstallFailed }`. `updateExcluded` fails when the exclude block can't be edited; `toolPostinstallFailed(packageName)` says whether a package's tool hook failed in this run. Succeeds with the lines to print. One that fails stops the later ones and `office up` exits 1; what started stays up. See "Up, down and host timers" |
| `down(inputs)` | Optional. Runs at the start of `office down`, in a shutdown process of its own, with `{ office, machineData, settings, host }` and no `entries`: no `setup` runs. It undoes what the package itself installed. The office's own shutdown runs after it in the `office down` process, whatever happened there |
| `namespace`, `secrets`, `spawns` | See "Services" |
| `host.path` | Folders to add to PATH |
| `host.env` | Variables to set in the environment file, each a value or `{ value, when }` (see "Mise fragments") |

Select `notes`, run `office sync --packages`, then `office --help` and `office notes title`. Names and aliases are sequences of lowercase words (digits and dashes allowed). The longest declared name or alias the words given start with runs, and every word after it reaches its handler, `result` or `run`, as `args`, exactly as typed, in order, flags and words with spaces included: `office notes show "my notes/a b.md" --raw` gives `notes show` the two arguments `my notes/a b.md` and `--raw`. Only `--office <dir>`, `--help` and `-h` before `--` stay the CLI's; `--verbose` and any other flag after the name are the command's. `--help` or `-h` prints a command's usage and summary, and for the first words of names, such as `office notes --help` or `office notes` alone, the commands under them, without running a handler. A command parses its own words; one that takes none says so, as `references list` does. A name or alias whose first word is one of the CLI's own commands (such as `sync`, `apps` or `check`), or `opencode inspect` and names under it, is reserved; each name has one owner, and `notes` and `notes show` from two packages are both allowed, the longer winning. [The built-in listing](packages/references/office.ts) declares an imported handler directly.

A command has one handler, and the type and the definition's check refuse both or neither:

- **`result`** succeeds with text, for a command whose output is data: a list, a file another program reads. That text, with a final newline added when it has none, is all the command writes on standard output (succeed with `{ exact: text }` to write the text exactly as it is, as `office secrets get` does with a value a caller reads whole), and only if the command succeeds: nothing for `""`, and nothing when the handler fails, sets a nonzero `process.exitCode`, or anything fails before the process exits. Whatever the package set prints while it loads (definitions, `setup`s, the processes they start) and what the handler prints itself go to standard error. The `cron` and `references` packages' listings are `result` commands; `office cron list > jobs` gets only the listing.
- **`run`** acts, for a command that runs a script, prompts or streams: its standard output, standard error and terminal are the caller's while it runs, and its exit status is the command's (`process.exitCode`), as `office cron run` passes on its script's. What the package set prints while it loads still goes to standard error.

Human-facing progress and messages from a `result` command, Clack's included, belong on standard error: print them with `console.error`, or give Clack `process.stderr` as its output, never the returned text.

A handler that fails, such as with `yield* new PackageError({ message })`, prints `office: <message>` on standard error and exits 1.

A package command, `office --help` and bare `office` load every package `office.yaml` selects on each run, in two phases. First every definition is read and every package's settings decoded with its schema; with any invalid setting no `setup` runs: a package command fails naming each package and setting, and help lists the built-in commands, every command the definitions declare, and each problem. Otherwise every `setup` runs with the entry's current settings, every `setup` finishes before any entry is validated, and the command runs on what was registered in that run. Nothing is read from an earlier run, so an edit to a package, a setting, a name or an alias shows at once, and a command can differ from what sync last applied until the next sync. Imports between packages still follow the last sync: definitions load through the published set's `node_modules/@office/<name>` links, so a newly selected package, local ones included, loads only after `office sync`. Keep `setup` to registrations and actions inside the handler. Before importing any package, every run that reads definitions (package commands and help, `office check`, `office up` and the others; not `office gui dev`, which reads the registrations the last sync applied and runs no package code, see "Panels") checks the whole selection: every built-in or Git copy against its record (`office sync` restores an edited one), every `package.json`, every declared dependency, that the published set links every selected package to its folder, and that no selected package is one the last sync rejected or has no copy yet. With any problem, no package's code runs: a package command fails naming each problem (and saying the command may be unknown, since no package loaded to tell), help lists the built-in commands and the problems, `office check` reports each problem as a failure, and `office up` fails naming them; `office down` instead leaves those packages out of its packages' part (see "Up, down and host timers"). A local package loads as it is. Past that check, one package that fails to load fails every package command, naming it; help still lists what the definitions that loaded declare, and adds a line per failed package and per reserved or duplicate name, which never runs. Sync checks the same names and settings and rejects the whole candidate on a problem, references included: with an invalid setting it sets up nothing and publishes no package set.

Packages load once sync has installed a package set and written `.office/selection.json`. In a fresh clone, or after a first sync that stopped before publishing, help shows the built-in commands and a package command says to run `office sync`; commands such as `office check` that run without a set report the required built-ins as not synced yet and load no package. This only checks that a set is available; it doesn't show that this machine trusts the office, since a copied office passes it too.

To contribute a reference from `packages/notes/office.ts`:

```ts
import { references } from "@office/references";
import { Package } from "@office/sdk";

export default Package.define({
  setup: ctx => references.add(ctx, {
    name: "notes-manual", url: "https://example.org/notes.git", ref: "main",
    description: "Notes format and examples.",
  }),
});
```

A `setup` that adds one entry can return the `add` itself; one that adds several, or decides from its settings, yields each in an `Effect.gen`, as the example under "Cron" does. So that `office setup` reads the reference before the first clone, the package declares it in its access declaration too (see "References").

`references` is itself the handle: the provider registers it with `yield* ctx.registry(references)`, and a reader calls `entries(references)`. Each entry has a typed `value`, its `owner` (the adding package's name), that package's `namespace` and resolved `settings`, the `folder` its definition loaded from and its stable delivery folder `root`. Office supplies every field but `value` from the adding package.

Define a handle with `Registry.define({ id, schema, key?, keyScope? })` from `@office/sdk`, whose `schema` is a `Schema.Struct` of an entry. The entry type readers get is the schema's decoded `Type`; the handle's `add(ctx, value)` takes its encoded side, so an adder can leave out a field the schema gives a default. Put a rule across fields in a check on the struct, `.check(Schema.makeFilter(entry => …))` returning `true` or the message, which is reported alone (`seeds: source or text: give exactly one`); declare a field that holds a function with `Schema.declare((value): value is Render => typeof value === "function")`. A rule across fields is checked when entries are gathered, not by `tsc` at the adder, even when `Schema.refine` narrows the type readers get. If an entry needs normalization, do it in a helper before adding.

```ts
// packages/notes/handles.ts
import { Effect, Schema } from "effect";
import { Registry } from "@office/sdk";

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

Export one object from `"."` in `package.json` and import it from `@office/<package>`. Use the package name as the ID when the object is the registry (`seeds.add`); otherwise use `<package>.<things>` in kebab case (`cron.jobs.add`, `systemd.userUnits.add`). A runtime-only API can have its own export (such as `@office/tools/applied`). A provider can use relative imports and read assets beside its modules. Importing a provider does not select it; see "Optional integrations".

Earlier releases wrote `.office/tsconfig.contracts.json` for editors; an office `tsconfig.json` that extends it replaces that line with `"include": ["packages"]`, and a leftover `.office/tsconfig.contracts.json` link can be deleted.

Sync stages and checks the candidate and installs managed packages as real folders in `.office/packages/`. Local `packages/` stay editable. `.office/node_modules/@office/` holds relative links to both kinds of packages and a copy of the SDK; `packages/node_modules/@office` points there for editors. Built-in plugins read assets from the installed folders. A package command overlapping an install can see a mixture of copies or a missing folder. After an interrupted install, run `office sync` again to reconcile the installed packages and their deliveries with the recorded pins.

`setup` receives the package's decoded `settings` and returns an Effect. Commands and help, sync, `office check`, and the reader that finishes `office setup` or `office refresh` all gather registrations this way. Nothing a package registers is saved between runs. Sync keeps `.office/` out of Git through `info/exclude`, all but the folders packages declare `committed`, such as the `seeds` package's `.office/seeds/`; a fresh clone recreates the rest with `office sync --packages`.

**What a failure stops.** A selected package that fails to load, whose `setup` fails or whose entry is refused fails package sync, naming it: no package set is published, and nothing a set applies changes, fragments, machine links, plugin links, what packages' `sync` functions write (seeded files and the references package's record) included. A full sync runs packages' full-sync work, such as the `repos` package's checkouts, only after its own package set was published and applied whole. A local package is linked live into the published set, so a broken edit there also fails its commands until fixed; a pulled-in package's last good copy stays usable when its replacement is refused. A package that can't be fetched doesn't stop the others: the rest publishes, sync exits 1 naming it, and its commands fail with "rejected by the last sync" until a sync fetches it. While a selected package is unread that way, what it claims and registers is unknown, so that sync reconciles no package's tools or machine files, runs no package's `sync` function (so no seeded file or receipt changes), leaves the exclude block as it is, and says so; its plugin link stays.

**Sync and check functions.** A definition's `sync` and `check` take part in the office's own sync and check. They run in the order packages load: the core packages, then `office.yaml`'s order; every `setup` has finished first, so `entries` returns what every package added. `sync` runs only when every selected package loaded: not after a rejected candidate, not while a package is unread, and once per tracked update (`office refresh`'s deferred publish runs them in its full sync). A `sync` that fails stops the sync there, exit 1 naming the package: the lines earlier packages returned are still printed, later packages' functions and a full sync's later steps don't run, and the new packages stay installed. Run `office sync` again once fixed. A `check` that fails is a failed line naming the package, and the other packages' checks still run; with any package that doesn't load, no `check` runs, and the line saying which checks were skipped says so. Office can't stop a `check` from writing; that it only reports is the package author's rule.

**Full-sync work and access.** A package that keeps something outside the office up to date, such as checkouts it fetches, uses two parts of the package API, each shown by [examples/package-work](examples/package-work/) (`mirrors`, which checks repositories at each full sync; copy it into an office's `packages/` to try it). A package that gives every session text, such as the inventory of what it keeps, does it from its own OpenCode plugin, as `repos`, `executor` and `knowledge` do: the plugin reads the applied settings and attaches an instruction entry on each prompt.

- **`fullSync(inputs)`** gets `{ office, machineData, settings, verbose }`, `verbose` true when the sync runs with `--verbose` (show progress such as Git's meter then, and only what went wrong otherwise), and succeeds with a list of items, each `{ item, run(output) }` with `item` unique in the list. Only a full `office sync` runs them (and the syncs `office setup` and `office refresh` run), after the plugin clones are cloned and updated, and only when that same sync admitted and applied the package set with every selected package loaded and no step of it failed (an owner's folder where a package's plugin belongs, say): never at `office sync --packages` or `office packages update`, not after a rejected candidate, not while a package is unread, and not after a `sync` function fails, which still stops the sync there. The reader loads the installed packages and refuses to run if their recorded selection differs from `office.yaml`; when no package of the applied set has a `fullSync`, sync checks the selection itself and starts no reader. Items run alongside each other, each a part of sync's progress; `output(line)` shows a line of progress under it as it comes. An item the work stopped before it settled, or anything else that leaves the work incomplete, is a FAILED line too. `run` is an Effect that succeeds with `{ ok: true, summary? }` or `{ ok: false, reason }`; a failed item, either way, is named with its package and reason, makes sync exit 1, and every other item, of this package or another, still runs. A `fullSync` that fails is named the same way and runs none of its items.
- **`office.access`** in package.json names a module whose default export is `Package.access(settings => [{ name, url, access: "read" | "read-write" }])`. `office setup` reads every declared repository anonymously to plan the GitHub login (a `read-write` one is planned for pushing), then with this machine's credentials, before it clones anything; `office check` checks the login for their hosts. It runs before any package set exists, on a fresh clone of an office included, with office.yaml's settings as written: it imports only `effect`, `@office/sdk` and the package's own files and reads each setting only when it has the expected type (the example decodes the fields it reads with `Schema.decodeUnknownResult`), since decoding with the settings schema comes later, in sync. It is the one function of a package that is pure: it returns the list itself, not an Effect. Built-in and local packages' declarations are read; a Git package's code isn't fetched before the first sync, so its declaration isn't. A declaration that throws or returns anything else stops setup, naming the package, before any clone, and so does a local package whose package.json names `office.access` but doesn't read. The `skills` package declares its Git sources this way, the `references` package its own entries, and `aws-emulator` the Floci reference it adds.

**Up, down and host timers.** A definition's `up` runs at the end of `office up`, `office setup` and `office refresh`'s finishing step and `office upgrade-tools --apply`, once every selected package has loaded: `office up` gathers every package before it starts anything, and with one that doesn't load it starts nothing and names it. `down` runs at the start of `office down`, in a process of its own that checks the selection without running anything, leaves out each package that fails a check and every package that depends on one, imports the rest, and calls each `down` with its settings decoded with its own schema; no `setup` runs, so a `setup` that would fail isn't seen. Each package left out, and each `down` that fails, is named, and `office down` exits 1; what a package left out installed, such as its timers, stays installed. The office's own shutdown runs whatever happens there, even when that process can't start. With no published package set, no package takes part. An `up` that fails stops `office up` with a failing status, naming the package; the `up` functions of packages after it don't run. An `up` gets `updateExcluded`, as a command does, to exclude a path it places, such as a link, before it appears, and to release one it gives up; unlike a command's, it fails when the exclude block can't be edited (an office outside Git has nothing to edit), so the `up` stops before placing the path.

`check`, `up` and `down` get `host.timers`, the office's systemd user timer code, scoped to the calling package, each call an Effect: `set([{ id, calendar, run }])` makes the package's timers equal the list, `clear()` removes them all, and `status()` reports what is installed for it, a service left without its timer included (`{ id, files, active, calendar, persistent, next?, last? }`, where `files` is `pair`, `timer` or `service`: with only the service there is no timer, so it is never active and has no calendar). A timer is named `office-<office>-<package>-<id>`, is persistent, and its service runs `office --office <dir>` and the words in `run`, with the environment and Git identity an unattended run needs. A package can't reach another package's timers or any other unit; a same-named file office didn't write, or a unit systemd loaded from elsewhere, is refused, naming it, by `status()` too. `check` can only read. The `cron` package's `up` and `down` use it for its jobs.

Host timers use a fixed PATH that includes the office's Socket Firewall wrappers when enabled, applied tools, paths from packages, the launcher, and the user and system bin directories. Explicit directory and port overrides still describe which profile and ports the timer should use.

**Executor access.** A command, `check` and `up` get `executor`, the office's Executor reached through the runtime, which keeps the Executor token and the OpenCode server password: a package never reads either. It is absent when the state's `office-executor.env` holds no Executor token; a package that needs it fails naming Executor. `executor.request(method, path, body?)` is an Effect of an authenticated request to that Executor, succeeding with the parsed JSON answer: `path` starts with `/`, such as `/api/context`, and never names another address. It fails with an `ExecutorRequestError` that names the method and path, never the token, and whose `status` holds Executor's error status when it answered with one. `executor.opencode` is `{ url, directory }`: the OpenCode server as Executor reaches it and its session folder, for an app's generated modules. `executor.linkOpenCode(slug)` links a deployed app that declares an `opencode` app account to the account for the server's current host: it reuses one another app already links, and connects one with the office's server password only when none exists. It succeeds with `{ outcome }`: `not-required`, or `unchanged`, `linked` or `connected` with the `account` ID.

**Machine folder.** Each of a package's own functions and commands gets `machineData`, the package's folder on this machine: `data/<package>/` in the office's state folder, outside the office's folder and never committed. It is for what the package keeps for this machine only, such as values it generates. Office doesn't create it, and a package never gets another package's folder or any other part of the state folder.

**References.** The core `references` package keeps read-only checkouts at `references/<name>/`: the office's own, under its settings, and those other packages add to its registry with `references.add`. Each entry has a `name`, a `url`, an optional `ref` (a branch or tag, not starting with `-`; the remote's default branch without one) and an optional `description`:

```yaml
packages:
  - name: references
    settings:
      entries:
        - { name: opencode, url: https://github.com/anomalyco/opencode.git, ref: dev, description: OpenCode's source and docs }
```

Its `sync` writes `.office/data/references/resolved.json`, listing each reference with its owner: `office.yaml` for the settings' own, first, then each package's in the order they were set up; a name given twice fails that sync, naming both. Its `fullSync` reads that file and makes one item per reference: a missing checkout is cloned shallow at its ref into a staging folder beside it and moved into place; a present one is checked against its declared origin, then fetched shallow at its ref, into no ref of its own whatever its fetch configuration maps, and checked out detached. A folder that isn't a checkout of its own, a link, a checkout whose origin isn't the declared URL (a local path compared as Git reaches it), or one without a commit that holds files is named and left alone; move it aside yourself to adopt a different source. As with Git, a relative file remote is relative to the checkout. `office references update`, which its daily job `package.references.update` runs, does the same work from the same file. Its OpenCode plugin lists the file's references in every session, as the `references` instruction entry, read again at each prompt. Its `check` reports a record that doesn't read, a missing checkout, a folder that isn't a checkout and an origin that isn't the declared one, offline. Git runs in a process group of its own, so an interrupted update stops its transport too. Its access declaration declares each of its own entries `read`; a package that adds a reference declares that reference in its own access declaration, as `aws-emulator` does for Floci. Empty contributions and deselection withdraw listings but keep the checkouts. No lock keeps two updates of one checkout apart.

`aws-emulator` contributes `floci` by default. If the office already declares it, keep your declaration with `settings: { source_reference: false }` on the package, or remove your declaration to adopt the built-in reference, then sync.

A missing copy of a Git package is installed again at the commit `office.lock` locks for it, never at a moved tag; without a lock entry, a copy whose source record matches the selection is kept, and with no copy at all the ref is resolved and installed as a new package would be. An existing copy that is damaged, such as one whose source record doesn't read, is repaired at the locked commit; with no lock entry and a ref that can move (a branch or tag), sync refuses to repair it, names the package and leaves the copy as it is: restore its record or `office.lock`, or pin a full commit SHA.

`office check` with a package that fails to load reports it as failed, by name, and carries on: the checks whose expected state depends on every package's claims (the shared tool file, fragments and machine destinations) and every package's own `check` function, the `references` package's included, are skipped, with one line saying so, and the rest still run.

Office reads a managed replacement in a staging directory with the consuming office's settings. A broken definition, invalid registry entry or invalid Compose declaration leaves the installed files and tracked pin in place. A job whose script the new commit lacks is found only by the cron package's `sync`, so that commit is published, and sync then exits 1 naming the job; fix the package and update again. A failed initial sync makes `office init` exit nonzero. Repair uses the executable or pinned repository rather than importing an edited installed definition. An exact Git SHA takes precedence over a contradictory source record.

On a managed host, the machine record keeps each package's applied environment entries. A package that failed to load changes nothing, so every entry, fragment and link stays; once sync loads every package, deselecting one withdraws its entries, fragment and link. `office down`'s own shutdown reads applied Compose files and office-owned units without loading selected definitions; only its packages' part, in a process of its own, loads them to run each `down`.

### Optional integrations

A package can use another package only when the office selects it: an **optional provider**. `office.integrations` in its `package.json` maps each one to a module inside the package, which office imports and runs whenever the office selects that provider; the base definition never imports the provider. A provider is either required (`office.dependencies`) or optional, never both, and neither the package itself nor `@office/sdk` can be one. A module path outside the package, or a link leading out of it, is refused when the `package.json` is read, as for `office.definition`, and so is a module that is the same file as the definition or as another provider's module, under another path or through a link: that file would load whether or not its provider is selected. Modules may still import shared helpers of the package; the manifest is not an import sandbox. [examples/optional-integrations](examples/optional-integrations/) holds the packages below; copy them into an office's `packages/` to try them.

```json
{
  "name": "@office/chatgpt-routing",
  "private": true,
  "exports": {},
  "office": {
    "definition": "./office.ts",
    "integrations": { "@office/mock-executor": "./executor.ts" }
  }
}
```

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
import { mockExecutor } from "@office/mock-executor";
import { Package } from "@office/sdk";
import type definition from "./office.ts";

export default Package.integration<typeof definition>()({
  setup: ctx => {
    const { routes, executor } = ctx.settings;

    return executor.app ? mockExecutor.apps.add(ctx, { app: executor.name, tools: routes.gmail === "executor" || routes.gmail === "both" ? [{ name: "gmail.search", readOnly: true }] : [] }) : Effect.void;
  },
});
```

- **When it runs.** Declaring the module is enough: office runs it once per gathering whenever the provider is selected, and never imports it otherwise. Running it enables nothing by itself: its `setup` reads the package's settings and adds only what they ask for, possibly nothing. The package decides its routes: additive (both offered, as `gmail: both`), exclusive (only through the provider, as `executor.app: true`, whose base `setup` fails naming both packages when the provider isn't selected, rather than using another route) or automatic (a setting with no default, `Schema.optionalKey`, as `review-kit`'s `skills`: left out, the skill is offered exactly while `skills` is selected; `true` requires `skills`; `false` turns the offer off). Cross-field rules, such as a route that needs the app, belong in the schema, so they fail before any setup. An old definition with an `integrations` key fails with the ordinary unknown-key error.
- **What runs.** Every selected package's settings are checked first, a dormant integration's options included: a typo fails, naming the setting, before any integration module loads. Then each package's `setup` runs followed by its selected providers' integrations, which get `ctx.settings` (the package's settings) and `ctx.add`, and add entries as the package: office attaches the package's `owner`, `namespace`, `settings` and `folder` to each, whatever order `office.yaml` lists the packages in. Selection is that of the gathering (`office.yaml` for commands and check, the candidate for sync), never the links an earlier package set left, so a deselected provider's stale link runs nothing, before or after sync. `office down` loads no integration module, and `office gui dev` runs no package code: it reads the registrations the last sync applied, so a panel an integration adds shows there only after a sync.
- **Diagnostics.** Two kinds, at two stages. Before any package's code runs, the whole selection is checked as for any package: a selected provider's copy, its `package.json` and the consumer's (a module outside the package or shared with another, a provider also listed as required), and the required dependencies. A problem there names its package and stops every package's code from running, so no integration module is reached. Past that, the integration's own diagnostics name the consumer, `integration @office/<provider> (<module>)` and what went wrong: a selected provider whose definition didn't load, whatever the consumer's settings would add, which is also named by its own error and never treated as absent; and a module that fails to import, isn't made with `Package.integration`, or whose `setup` fails, with the original cause. A base `setup` that rejects a missing provider fails like any setup, naming its package. Any of them fails the command, or sync, which then publishes nothing.
- **Dependencies.** A selected optional provider counts as a dependency for updates that move packages together, for checking a replaced package before it is published, and for `office down`, whatever the consumer's settings: if the provider is left out of shutdown, an ownership conflict included, so is its consumer. Selection is what `office.yaml` lists, not what resolved or loaded. An unselected one counts for none of them.
- **Withdrawal.** When settings stop asking an integration for something, or its provider is deselected, what it added is gone from the next gathering; the provider's own sync reconciles what it delivered. A skill offer is one: with `skills` selected, turn `review-kit`'s offer off and remove `review-checklist` from `skills`'s `enabled` in the same edit; sync then removes its link. Turning only the offer off leaves an enabled ID no source offers, which the skills package refuses.
- **Types.** `Package.integration<typeof definition>()` types `ctx.settings` from the definition through a type-only import, so the module imports nothing of it at runtime. Its provider import needs the provider's types where the package is written, such as an office selecting it or a `tsconfig.json` `paths` entry to its sources, as [the example's](examples/optional-integrations/tsconfig.json) has; that is independent of whether an office using the package selects the provider. The CLI reads none of it.

### Settings

A package declares the settings it accepts as one `Schema.Struct` from `effect` under `settings`, and `office.yaml` keeps them under the package's entry:

```ts
import { Effect, Schema } from "effect";
import { Package } from "@office/sdk";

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

- **Defaults.** A field with `Schema.withDecodingDefaultKey(Effect.succeed(value))` is filled in when `office.yaml` leaves it out; `Schema.optionalKey` makes one that may stay absent; any other field is required. Annotate the type with its description, then add the default, as these examples do. A list or a nested struct takes a default the same way, such as `Effect.succeed([])`.
- **Decoded before any setup.** Every selected package's settings are decoded with its schema, defaults applied, before any package's `setup` runs; `office sync`, `office check` and every package command decode them. Decoding is strict: a value is checked against its type and never coerced (a quoted `"4600"` for a number is refused), and every problem is reported, each with its path in `office.yaml`. Office words two of them itself, `packages.<name>.settings.<key>: the package declares no such setting; remove it from office.yaml` for an undeclared key and `packages.<name>.settings.<key>: is required; add it to office.yaml` for a missing one; the rest are Effect Schema's messages, or the package's own where its schema gives one (`.annotate({ message })` on a type, or the text a check returns). Put a rule across settings in a check on the struct, as [the routing example](examples/optional-integrations/packages/chatgpt-routing/office.ts) does. A `settings` in `office.yaml` that isn't a mapping (`null` included) is a settings problem too: no package is set up, and help still lists the commands. Decoded settings must be JSON values, as the applied settings hold them.
- **Typed.** `ctx.settings` and a command's `settings` are the struct's decoded `Type`, with no annotation or `as const`: here `{ readonly port: number; readonly storage: "memory" | "persistent"; readonly source_reference: boolean; readonly region?: string }`. A package that declares no settings has none to read.
- **Delivered.** Sync publishes the resolved settings, booleans included, in the office's applied settings snapshot (see "Applied settings"). Each top-level setting whose value is text, a number or true/false reaches the package's compose file as `<NAMESPACE>_<NAME>` (here `FLOCI_PORT`), in capitals with other characters as `_`; lists, objects and null don't. A value holding a single quote or a line feed fails, naming the package and the setting.
- **System setup opt-in.** A system recipe's setting must be a `Schema.Boolean` field whose default is `false`. Only `true` set in `office.yaml` turns the recipe on.
- A secret can't have the variable of a setting the schema declares, whether `office.yaml` sets it or not.

`office.yaml` lists the packages, each with its settings:

```yaml
packages:
  - name: knowledge              # official
  - name: artifact-share         # official, with a setting
    settings:
      url: https://example.github.io/my-office
  - name: reports                # remote
    repo: https://github.com/example/office-packages.git
    path: packages/reports
    ref: <commit or tag>
    track: 'v1.*'                # optional: what office packages update moves ref along
  - name: something-local        # this office's own, in packages/something-local/
    minimum_release_age: 7d      # optional: for the tools it requires (see "Shared tools")
```

`office sync` applies the packages in this order:

1. For each package, installs a package shipped with the CLI (core or official) from the executable, or copies a remote one at its locked commit (at `ref` when `office.lock` has no matching entry), with the repository's licence when the folder has none, into `.office/packages/<name>/`, and writes its `.source.json`. It replaces a copy of a package shipped with the CLI that differs from the executable's, a remote copy whose record differs from the entry's repository, path or ref, and any pulled-in copy whose files were edited, saying which.
2. With every selected package loaded, publishes their settings, with defaults applied, in `.office/runtime/settings.json` (see "Applied settings"). A setting the package doesn't declare, or a required one left out, is an error naming the field, and nothing is published.
3. Runs each package's `sync` function, in the order packages load, the `seeds` package's among them, which lays down the files packages declare (see "Seeds"). This and the next step run only with every selected package loaded; a `sync` function that fails stops the sync here (see "Sync and check functions").
4. Writes each package's mise setup (its host install, its tasks, and its system setup where it applies) into `.office/mise/<name>.toml` (see "Tools").
5. Delivers every [registered server plugin directory](docs/opencode-authoring.md) to `.opencode/plugins/<name>`: copies for built-in packages, a bundle of each part OpenCode loads for Git packages, relative links for local packages. OpenCode discovers it office-wide without a config entry and reloads changed copies in place. Sync records copied and bundled folders in `.office/opencode/copies.json`, and what each bundle was made from in `.office/opencode/bundles.json`, so it bundles again only when that changed, preserves deliveries of unread packages, refuses destinations the owner holds, and installs panels registered with `opencode.panels.add` separately. See [OpenCode sources, scope and upgrade recovery](docs/opencode-sources.md).

A package's registered plugin is how it reaches OpenCode. The plugin registers skills with `ctx.skill.transform` and MCP servers with `ctx.mcp.transform`, as well as tools, hooks and instructions. To offer skills the office enables separately, use `skills.add` (see "Standalone skills").

A plugin runs with nothing installed beside it but what the runtime provides (Node's and Bun's built-ins, and `effect` and `@opencode/plugin` with every subpath, which OpenCode supplies). It may import the package's own files, inside or outside its registered directory, and `@office/…` exports: a local package's link resolves them through `packages/node_modules/@office`, sync bundles a Git package's plugin with them (an import that resolves to nothing fails that package's delivery, naming it), and the build bundles the built-ins' (`office`, `knowledge`, `browser`, `design`, `github`, `aws-emulator`, `artifact-share`, `fanout`, `repos`, `executor`, `typescript-lint`, `warming`, `workflows` and `worktrees`). OpenCode discovers entrypoints from `package.json` exports or conventional `server` and `index` files, and reloads changes in the entrypoints and their imports.

A plugin is written against OpenCode's Effect plugin API, `Plugin.define({ id, effect })` from `@opencode/plugin/effect`, and touches Office only through `@office/sdk/applied-settings`: it finds the office from its own folder with `officeRootOf`, and reads or watches its applied settings. A managed plugin reads its other package assets from `.office/packages/<name>/`; a local plugin uses `packages/<name>/`. [Register a package's OpenCode assets](docs/opencode-authoring.md#write-the-plugin) shows a whole plugin and the rules OpenCode's runtime sets.

To uninstall a built-in or remote package, delete its entry from `office.yaml` and run `office sync`. Sync removes the copied plugin, its receipt entry and `.office/packages/<name>/`. Seeded files remain, and the `seeds` package keeps their seed bytes in `.office/seeds/`. A local package's plugin link is withdrawn, but `packages/<name>/` remains.

`.source.json` is the office's record, so it is left out of the file hashes; any other file in a pulled-in copy, a `.settings.json` an earlier sync wrote included, is package content, so sync restores the copy without it. Sync writes no settings into a package folder, and leaves one in a local package's folder for its owner to delete. `office check` reports a folder in `packages/` that `office.yaml` doesn't list (sync never removes one) and one that has the name of a package shipped with the CLI, and a folder in `.office/packages/` that no entry wants, which sync removes.

A receipt marking a file as already there (`existing: true`) has no stored seed, so that file is never offered updates. To bring one in, run `office seeds settle <path>` on it: the receipt then names the package's current seed, so later changes are offered. Do this for each file that still equals its package's seed, and commit `.office/seeds/`. A receipt with a hash whose seed is missing from the store makes `office check` warn: copying the office's unchanged file to `.office/seeds/<sha256>` repairs it.

There is no package registry and no version range. The official packages that ship with the CLI:

| Package | Does |
|---|---|
| `office` | A core package, in every office: folder guidance, the `office-executor` MCP server, the `compact_session` tool, and the `office`, `office-package-creator`, `openai-skill-creator`, `opencode-sessions` and `opencode-plugin` skills |
| `executor` | Executor apps: deploys the office's `executor-apps/`, the apps other packages offer and the catalog apps it lists, on `office up` and with `office apps deploy`, reports their problems in `office check`, and lists them in every OpenCode session from its plugin; see "Executor apps". `office init` adds it |
| [`knowledge`](packages/knowledge/README.md) | Lists the office's `knowledge/` articles, with their descriptions, in every session, refreshed on each prompt. `office init` adds it |
| [`artifact-share`](packages/artifact-share/README.md) | The user asks an agent to share something; it goes in the office's `artifacts/`, which a workflow publishes as a GitHub Pages site with an index page. The site may be public, even for a private repository |
| [`design`](packages/design/README.md) | The office runs its own [Doop](https://github.com/kgoedecke/doop) design canvas as package services, and every session reaches it as the `doop` MCP server, with an agent key a person creates once; with `executor_app: true` and the `executor` package selected, sessions reach it through Executor instead, as the `doop` app the package offers |
| [`github`](packages/github/README.md) | Every session reaches GitHub's remote MCP server as the `github` MCP server, with a token the owner stores encrypted in the office, optionally with only GitHub's read tools; with `executor_app: true` and the `executor` package selected, sessions also reach GitHub through the `github` Executor app the package offers |
| [`browser`](packages/browser/README.md) | Browser automation: agent-browser (a shared tool the package requires) drives a headless Chromium, and Browse drives the user's own Chrome, installed once and self-updating; each an MCP server where it applies, with a skill saying which to use when. `office init` adds it |
| [`commit-hooks`](packages/commit-hooks/README.md) | pre-commit (a shared tool the package requires) and git's pre-commit hook in the office's clone, which `office up` installs, so commits run the hooks in `.pre-commit-config.yaml`; `office check` warns when the hook isn't working. `office init` adds it |
| [`secret-scanning`](packages/secret-scanning/README.md) | gitleaks (a shared tool the package requires) wherever agents work; with `commit-hooks` selected, it seeds a `.pre-commit-config.yaml` whose gitleaks hook blocks commits that contain secrets. `office init` adds it |
| [`aws-emulator`](packages/aws-emulator/README.md) | The office runs [Floci](https://github.com/floci-io/floci), a local AWS emulator, and its web console as package services, and every session gets the `floci` skill and the AWS CLI (a shared tool the package requires) to test against AWS APIs without a real account |
| [`fanout`](packages/fanout/README.md) | Sessions fan work out to many subagents from one Code Mode script and get one compact result back: sets OpenCode's `experimental.codemode_agents` flag for the managed server, which gives `execute` scripts `agent()` and `llm()`, and its plugin registers the `fanout` skill, the office's pattern for a batch of workers |
| `skills` | Standalone skills, enabled by ID and delivered into `.agents/skills/`; see "Standalone skills" |
| [`typescript-lint`](packages/typescript-lint/README.md) | Its OpenCode plugin registers the `typescript-lint` skill: a read-only checkpoint after JavaScript or TypeScript edits that runs oxlint with Cloudflare's preset, type-aware through tsrs, against any project; oxlint and tsrs are shared tools the package requires |
| `systemd` | Native systemd user units that packages ship or render with `systemd.userUnits.add`, installed, held, upgraded and removed by `office up` and `office down`; see "Host services" |
| [`desktop`](packages/desktop/README.md) | Compiles a native Windows application from selected packages’ Rune pages, installs it for the current Windows user and hosts their API on WSL with `systemd`. Workflows contributes a page when both packages are selected. |
| [`claude`](packages/claude/README.md) | Claude Code in the office: its native launcher, `~/.local/bin/claude`, installed by Anthropic's own installer and updated daily by `claude update`, and the office launcher whose settings and session hooks give Claude Code sessions the office's instructions (see "Native Claude Code in the office") |
| [`codex`](packages/codex/README.md) | Codex's standalone launcher, `~/.local/bin/codex`, installed by OpenAI's own installer, and updated daily by `codex update` |
| [`warming`](packages/warming/README.md) | Keeps the prompt cache of idle main sessions on the models it lists warm: just before the cache would expire, a short keep-alive turn, within a window after the owner's last prompt |
| [`workflows`](packages/workflows/README.md) | Keeps the office's repeatable procedures as workflows in `workflows/<id>/skill/SKILL.md`: skills left out of the model's skill list, found with its `workflow_search` tool and loaded with the `skill` tool, which asks the owner first unless the workflow says `metadata.office/approval: allow`; its plugin also scopes typed tools to the active workflow, orchestrates model calls, writes per-run usage and compaction metrics, registers `write-workflow` and seeds `workflows/AGENTS.md` |
| [`worktrees`](packages/worktrees/README.md) | Puts the office's Git worktrees in `worktrees/` at its root: sets OpenCode's `worktree.directory` there, tells every session where they go and how to name them, and `office check` warns about leftovers and an unignored `worktrees/` |

The `office` package has two settings for skills outside the office that its sessions shouldn't get: `ignore_claude_synced_skills`, on by default, and `ignore_skill_folders`, a list of more folders. OpenCode loads every skill under `~/.config/opencode/skills`, `~/.claude/skills` and `~/.agents/skills` into every session, and its permission rules can only deny a skill by ID, so a folder another program fills, such as the one the Claude desktop app syncs account skills into, has no switch of its own. These are one. `ignore_claude_synced_skills` covers that folder, `~/.claude/skills/synced`, and is on in every office without setting anything; `false` lets those skills load. `ignore_skill_folders` adds folders of your own and never replaces it:

```yaml
packages:
  - name: office
    settings:
      ignore_skill_folders:
        - ~/.agents/skills/unwanted
      # ignore_claude_synced_skills: false   # to load the Claude app's synced skills
```

Each folder is an absolute path, one starting with `~` (the home of the server the sessions run on), or one relative to the office root; a folder that doesn't exist hides nothing. After `office sync`, the package's plugin removes every loaded skill whose file is inside one of them, at any depth, from the sessions of the root and every folder below it, while skills beside the folder still load. Nothing lists skill IDs: OpenCode reloads its skills when a folder changes and the plugin removes them again on each load, so a skill added to the folder later never appears, and removing a folder from the settings brings its skills back on the next sync, without a restart either way. A removed skill is gone from the server's skill list for the office's folders, so it is neither offered to the model nor loadable by ID there; sessions outside the office are unaffected.

The removal goes by folder alone: a skill in an ignored folder is removed whatever skill of the office or of a package has its ID. Which of two skills with one ID OpenCode keeps is its own; `office check` says which loads while OpenCode runs.

### Applied settings

Sync publishes every selected package's resolved settings, defaults included and `{}` for a package without any, in one file per office, `.office/runtime/settings.json`: `{ "packages": { "<name>": { ... } } }`, with every object's keys sorted, so the same settings always give the same bytes. Settings are not secrets, and the file holds nothing else. It is the office's runtime state, never committed: a new office's `.gitignore` lists `.office/runtime/`, sync's exclude block lists it too (before publishing it, so a first sync that stops in a package's `sync` function still keeps it out), and no package may declare it `committed`. Before publishing, sync asks Git whether it ignores the file, in the office's repository or a repository whose worktree holds the office: when a rule of yours re-includes it (Git's last matching rule, such as `!/.office/runtime/` in `.gitignore`, outranks the exclude block) or the file is tracked, sync names the rule or says it is tracked, fails and leaves your files, the index and any earlier snapshot as they were. When Git can't answer (it isn't installed, or fails) and the office's folder or one above it holds a `.git` (a repository folder or a linked worktree's file), sync fails the same way; an office with no `.git` above it publishes without Git. It is read and written only in the office's own `.office/runtime/`: a `.office` or `.office/runtime` that is a link, or a snapshot that isn't a regular file, is refused, by sync and by every reader.

- **When.** Sync publishes it while applying a complete package set, holding the package application lock: after the set is admitted and published, before any package's `sync` function runs and before plugins are linked, so each sees the settings it is applied with. It replaces the file by rename, and only when its bytes change. A candidate that is refused (a setting that doesn't validate, a definition that doesn't load) leaves the previous file; so does a sync that couldn't fetch a selected package, which still switches the package set, and an update that doesn't apply (`office refresh`'s first step). A `sync` function that fails afterwards leaves the new file published. A deselected package's entry goes with the next complete sync. Every application makes `.office/runtime/` before it links plugins, so a plugin can watch it before anything is published there.
- **Office.** A reader names its office explicitly: a plugin or script from its own package folder's real location (`officeRootOf(packageDir)` finds the nearest folder above it holding an `office.yaml`, which it doesn't read), a launcher from what started it. Never the working folder, which can be inside a repository with its own `office.yaml`.
- **Shell.** `office settings get <package> --office <dir>` (or `office --office <dir> settings get <package>`; `--office=<dir>` too) prints the package's entry as JSON on standard output. It reads only the file: no package is loaded, `office.yaml` isn't read and nothing is repaired, so it works while a definition doesn't load or `office.yaml` doesn't parse. A missing file, a malformed one, a redirected one and a package without an entry each fail with a message on standard error naming the file or the package, and nothing on standard output; a malformed file's message doesn't quote it.

  ```sh
  port=$(office settings get aws-emulator --office "$office" | jq -r .port)
  ```

- **Code.** `@office/sdk/applied-settings` is TypeScript on `effect` and Node's built-ins, and needs no Effect services: OpenCode supplies `effect` to a plugin, which leaves it out of its bundle, and a Bun script resolves the `effect` installed in the office's root (see "Packages" for the version). Node doesn't strip types under `node_modules`, so a plain Node reader bundles it or runs `office settings get`. `readAppliedSettings(officeRoot, name)` is an `Effect` of the entry, failing with an `AppliedSettingsError` whose `problem` is `missing-snapshot`, `malformed-snapshot`, `missing-package`, `redirected-snapshot` or `unreadable-snapshot`; `readAppliedSettingsAs(officeRoot, name, schema)` decodes it with the package's own Effect Schema, failing with a `SchemaError` that names every mismatch. `watchAppliedSettings(officeRoot, name)` is a `Stream` whose watcher of `.office/runtime/` (so a replacement by rename is seen) opens when the stream starts and closes with its scope. Its first element is the entry read once the watch is on, then one each time the entry differs from the last one read, by value, whatever the order of its keys: the first sync that applies it, then each change; another package's change emits nothing. Each element is a `Result`: a failed read is a failure element that keeps the last value and the watch, so a plugin keeps serving its last good settings. The stream fails only when `.office/runtime/` can't be watched or is reached through a link. It never writes. `watchAppliedSettingsAs(officeRoot, name, schema)` is the same watch with each entry decoded with the package's schema, an entry that doesn't match being a `SchemaError` failure element; entries are still compared before decoding. `canonicalJson(value)` is the text it compares: keys sorted, arrays in order. `officeRootOf(packageDir)` is an Effect failing with a `PackageFolderError` when no office is above the folder, `packageFolderOf(pluginDir, name)` the package's folder a plugin belongs to (`packages/<name>` when the plugin's real folder is inside it, as sync's link for a local package makes it, otherwise `.office/packages/<name>`), failing with one too when that folder isn't there, and `watchPackageFolder(officeRoot, name)` a stream of the package folder's replacements. A package's Bun script imports it from the package set sync installed (run it with `bun --no-install`, so a missing module fails rather than being fetched).

  A script in a local package, `packages/notes/scripts/settings.ts`, run from anywhere with `bun --no-install packages/notes/scripts/settings.ts`:

  ```ts
  import { dirname } from "node:path";
  import { Effect } from "effect";
  import { officeRootOf, readAppliedSettings } from "@office/sdk/applied-settings";

  const settings = Effect.gen(function* () {
    return yield* readAppliedSettings(yield* officeRootOf(dirname(import.meta.dir)), "notes");
  });

  console.log(await Effect.runPromise(settings));
  ```

  The same package following its settings until interrupted, as a plugin does:

  ```ts
  import { dirname } from "node:path";
  import { Effect, Result, Schema, Stream } from "effect";
  import { officeRootOf, watchAppliedSettingsAs } from "@office/sdk/applied-settings";

  const Settings = Schema.Struct({ title: Schema.String });

  const follow = Effect.gen(function* () {
    const office = yield* officeRootOf(dirname(import.meta.dir));

    yield* watchAppliedSettingsAs(office, "notes", Settings).pipe(
      Stream.runForEach(Result.match({
        onSuccess: settings => Effect.log("applied", settings),
        onFailure: error => Effect.logWarning(error.message),
      })),
    );
  });

  await Effect.runPromise(follow);
  ```

`office check` reads the file once and compares each package's settings with its entry, reporting a missing, malformed or redirected file, an entry that differs and one for a package `office.yaml` no longer selects; what it says sessions hide (the `office` package's skill folders) is from the file too, as the plugin sees it. Package `check` functions and commands still get the settings `office.yaml` has now. Check never writes the file: run `office sync` to publish it.

### Seeds

A seed is a file a package lays down once in the office, which is the owner's from then on, such as a folder's `AGENTS.md` or a workflow. The core `seeds` package does it, and a package declares each seed in its `setup`:

```ts
import { Effect } from "effect";
import { Package } from "@office/sdk";
import { seeds } from "@office/seeds";

export default Package.define({
  setup: ctx => Effect.gen(function* () {
    yield* seeds.add(ctx, { destination: "notes/AGENTS.md", source: "guidance/notes.md" }); // a file
    yield* seeds.add(ctx, { destination: "notes/examples", source: "starter/examples" });   // a folder, like cp -r
    yield* seeds.add(ctx, { destination: "notes/active/.gitkeep", text: "" });              // text
  }),
});
```

- `destination` is a path relative to the office, outside `.office/`, and may come from a setting. Each seed has exactly one of `source`, a file or folder in the package (a folder lays down every file under it, hidden ones included, below `destination`), or `text`. Both or neither is refused when the packages load, with `seeds: source or text: give exactly one`; `tsc` doesn't catch it at the `add`. A file keeps its mode and text is written 0644, whatever the umask; a file that was already there keeps its own.
- Nothing is found by folder name: a package that calls `seeds.add` for nothing has no seeds, whatever folders it has. List `"@office/seeds"` in `office.dependencies`.
- Sync lays each declared file down once. Before writing, it stores the seed's bytes as `.office/seeds/<sha256>`, and after, it records a receipt in `.office/seeds/receipts.json`: the package and the SHA-256 it wrote, or `"existing": true` for a file that was already there, which is kept. Sync never creates a file for a path with a receipt again, so a file the office deletes stays deleted, on a fresh clone too. Receipts are sorted by path, one per line, so a commit's diff shows one line per changed receipt. The store keeps a `.gitattributes`, `* -text -filter -ident -working-tree-encoding`, so Git never converts a stored seed or the receipts. Commit `.office/seeds/`; office never deletes a stored seed.
- **Every declaration is checked first.** A source that doesn't exist, leads outside its package or through a link below the package's folder, a destination in `.office/`, outside the office or through a linked folder, two declarations of one file (from two packages or one), or a file where another declaration needs a folder: any of these stops sync, naming the package and the path, before a single seed file, stored seed or receipt is written. Each declared destination is checked even when its folder holds no file, and a path with a line break or NUL is refused; a clash is named even where the office's own files also stand in the way. A declaration of the wrong shape (both or neither of `source` and `text`, or an unknown key) is refused when the packages load, so no new package set is published; the others are found once the files can be read, after the set has switched, which stays switched. A receipts file that isn't valid JSON of the right shape, or isn't a file (a link, dangling or not, included), stops sync, `office check` and both commands, naming it, and is never replaced: restore it from Git.
- **A write that fails** part-way (disk, permissions) keeps the receipts of the files already written and stops sync naming the path; the next sync carries on. If the receipts file can't be written either, sync gives that error too, after the path's.
- **Nothing is deleted.** When no selected package declares a path that has a receipt any more, because its package dropped the seed or was removed from `office.yaml`, sync leaves whatever is at the path, without looking, says `left in place: <path> (package <name> no longer seeds it)`, and drops the receipt. Cleaning up is the owner's. A package selected again finds its files without receipts and marks each as already there; settle the ones you want updates for. A file you deleted before deselecting it is created again.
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

A package that needs a secret a person provides, such as an API key it can't generate, declares it in its `setup`, so it can depend on settings, with `secrets.add` from `@office/secrets` (list `"@office/secrets"` in `office.dependencies`):

```ts
import { secrets } from "@office/secrets";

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

A plugin or script reads it with `readSecret(officeRoot, { package, name })` from `@office/secrets/applied` (`effect`, Node's built-ins and `@office/tools/applied` only, so a plugin bundle carries it). It runs the office's applied SOPS directly, with the process's age identity, and never fails: it succeeds with `{ state: "ready", value }`, a `Redacted` value exactly as stored; `{ state: "missing" }`, from the file's plain key names, without decrypting; or `{ state: "locked", reason }` when the office's SOPS isn't ready or this machine can't decrypt the file. It waits for SOPS, so it can't run in a transform's synchronous callback: decrypt in the plugin's effect, again for each element of `watchSecret(officeRoot, package)`, which follows the file through a write in place, a replacement, a removal and the creation of `secrets/` and `secrets/provided/`, and serve the value it holds. The `design` package's plugin does this with Doop's agent key.

### Tools

`machine.toml` and `.office/mise/` are machine-wide; every `mise.toml` is folder-scoped:

| File | Applies | Who changes it |
|---|---|---|
| `machine.toml` at the office root | The whole machine | The office, freely: tools, versions and mise settings (except `minimum_release_age`, which the office's environment sets from `minimum_release_age` and so overrides; see "Socket Firewall"). Sync never rewrites it |
| `.office/mise/<package>.toml` | The whole machine | Sync alone: a package's mise setup (host install, tasks, system setup), rewritten on every sync |
| `mise.toml` at the office root | The office folder | The office: what the office repository itself needs |
| `repos/<name>/mise.toml` | That working repository | The repository |
| A repository's `mise.toml` | That repository | The project |

`.office/` is the tool's; what you edit is at the root. Each file's header comment says which kind it is, `machine.toml`'s and the root `mise.toml`'s each naming the other. `office init` writes a starter `machine.toml`.

mise loads neither `machine.toml` nor `.office/mise/` where they are (it reads `mise.toml`, `mise.<env>.toml` and a few other names in a folder, not these), so the machine-wide files apply only through links in mise's global conf.d: `office sync` makes them, once you agreed in `office setup` (see "Machine"). Without the links the files apply nowhere, so `office check` fails without consent. Through the links they are global config, in every folder alike, the office's included: `machine.toml` wins over the packages' fragments everywhere, and a `mise.toml` (the office's, a working repository's) wins over both in its folder, as project config wins over global. mise does load `mise/config.toml` and `mise.toml` in place below `.office/`, so `config` and `mise`, like `machine`, are reserved package names.

A package that needs a CLI requires it with `tools.require` from `@office/tools`: a shared tool (below). A requirement gives the exact version the package was tested with; that is a floor, while newer versions are the office's choice (`office bump`). There is no maximum: a package can't cap a tool's version, and an exact pin in `machine.toml` holds a shared tool at `office bump`'s selection.

**Shared tools.** A shared tool is declared through the required `tools` package, which keeps the release a package needs apart from the one installed: `import { tools } from "@office/tools"`, then `tools.require(ctx, { name: "npm:@fission-ai/openspec", minimum: "2.1.0", bin: "openspec" })` in `setup` for a tool mise installs by its own backend, by a mise registry short name such as `bun`, an alias, or a backend-qualified name, at the exact version the package was tested with, naming each executable it exposes. No package registers an npm release or an installer for it. A package that installs a tool itself declares it once with `tools.provide(ctx, { name, versionSetting, install: mise.task("stage-cli"), releases, bin })` (`mise` from `@office/mise-integration`): its setting `versionSetting` holds the exact version, `install` names a task in its own `mise.toml`, and `releases` is a function returning its trusted release list, `[{ version, published, digests: { <bin>: "sha256:<hex>" } }]`, `published` an ISO 8601 time with a zone. Office calls the function from the entry when it checks or applies the tool. In a `setup`, `yield*` each: it adds the declaration and succeeds with a handle naming the tool, which has an installed path only once a version is activated on this machine. A `tools.require` statement without `yield*` requires nothing, and still typechecks unless its handle is used. For example, a package that needs a CLI, Bun only while an optional feature is on, and a tool it stages itself:

```ts
import { Effect, Schema } from "effect";
import { mise } from "@office/mise-integration";
import { Package } from "@office/sdk";
import { tools } from "@office/tools";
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
- Before anything is published, sync refuses, naming everyone involved: a name the registry doesn't know, a tool two packages provide, a provider's version below a minimum, an executable a consumer requires of a provided tool its provider doesn't stage, and one executable claimed by two tools. For a required tool, it also refuses a `machine.toml` entry under any of its names that isn't one exact version (`latest`, a list, `prefix:…`), has fewer release parts than a minimum (mise reads `1.4` as a prefix of several releases), names the tool twice, or pins it below a minimum. A hold must be written in a form office can leave out of what mise loads line by line, such as `bun = "1.4.5"`, `'bun' = …`, `"core:bun" = { version = … }`, a dotted key or a `[tools.bun]` table. Any short-name entry is refused while mise's registry can't be read, since it might hold a required tool. `office up` starts nothing while such a problem stands. The owner's other `machine.toml` entries are left alone.
- `office bump` selects one release per tool and records it in `office.lock`'s `tools:` section by backend, such as `core:bun: { version: 1.4.4 }`. It writes one planning `mise.toml` in a throwaway folder, with the office's `minimum_release_age` under `[settings]` and, on a tool's line, its consumers' strictest age where that differs: a package entry's own `minimum_release_age` in `office.yaml` replaces the office's for that package. mise's config, data and cache folders are beside it and none of the caller's `MISE_` variables apply, so no global or project config, tool or install of the machine reaches the plan. One `mise upgrade --bump --dry-run` there, behind the office's Socket Firewall, decides every release, including what a missing publication date means; its warnings are printed. A tool `machine.toml` pins exactly is held at that pin, once mise lists that release; exact pins aren't age-filtered. A selection meets every minimum or records nothing, never lowers a recorded release, and installs nothing. `office.lock` records the exact version alone: mise verifies the artifact itself when `office up` installs it.
- Before `office sync` publishes a package set, a tool whose recorded release no longer serves it (none yet, below a raised minimum, or off the owner's hold) gets an eligible one recorded in `office.lock` the same way, for those tools only; nothing is installed or activated, and a sync whose tools are all served asks mise nothing. When none can be selected, nothing is published and `office.lock` stays as it was. Until `office up` has installed Socket Firewall, a tool with no release yet is left for `office up` to record, and a recorded release that no longer serves stops the sync.
- `office up` first checks, before it starts any service, what it would refuse from this machine's files and the providers' lists alone (below). After Socket Firewall and the machine-wide mise files, it records what is still missing the same way, then installs and activates (`src/features/tools/apply.ts`), working from `office.lock` and the providers' settings. Every step of one command (registry, planning and staging) runs the office's private mise in `host-tools/bin/mise` when installed, otherwise the first mise on PATH outside the office's wrappers and mise's shims. It runs the selected binary by its real absolute path and reports it (`shared tools: mise <version> at <path>; runtimes from …`). The selected binary must report exactly the mise the office applied (`applied.json`'s, which `office up --upgrade` moves to `tools.mise`; before anything is applied, `tools.mise`, else the release's default); a different version is refused without trying another copy, so a bump of `tools.mise` waits, reported as pending, until `office up --upgrade` applies it. Sync, check, bump and plain `office up` don't install, replace or repin a mise for the shared tools; `office setup --install-deps` and `office up --upgrade` install the office's own copy in host-tools (see "The office CLI's tools"). Planning and staging run it only behind the office's own Socket Firewall, never bare: while sfw is turned off in `office.yaml`, missing, or not the copy office installed (changed, or a file the machine record doesn't list), sync leaves a tool with no release yet unselected and refuses to publish against a recorded release that no longer serves, `office bump` and `upgrade-tools` ask mise nothing, and `office up` fails when it has anything to select or stage, saying why; an isolated run gets the folders of the node and pnpm the host's own toolchain resolves (mise's choice in the office's folder, else PATH outside the shims and the office's Socket Firewall wrappers) first on its PATH. A mise tool installs fresh into a new data folder of its own under the state folder (`tools/managed/<tool>/<version>-…/`), never one an earlier install used, from a throwaway folder with no other config, its downloads and pnpm store throwaway too, behind Socket Firewall: mise installs the exact release and verifies it as its backend does (checksums, signatures or attestations where the backend has them); office adds no checksum, signature or publisher check of its own and switches none of mise's off. Any failure of mise's, its verification or a missing prerequisite such as a runtime an npm tool needs included, fails the stage with mise's own error, and nothing else is tried. An npm tool installs with pnpm, which waits its consumers' age for every dependency. Every path mise names for the install and its executables must be inside that new folder. A provided release installs only when its provider's list states a publication time that parses and isn't in the future, at least as old as the strictest age of the provider's package entry and every package requiring the tool (each its entry's `minimum_release_age`, else the office's); this holds for the owner's explicit version too, since a provider's list is the only publication metadata there is. A provided tool's task must be its own package's (`mise tasks info` names a file in that folder); it runs behind Socket Firewall in that package's real folder, the only config mise reads there, with the applied tools first on PATH, with `OFFICE_TOOL_NAME`, `OFFICE_TOOL_VERSION` and an empty `OFFICE_STAGE_DIR`; each executable it leaves must be a regular file matching the release list's digest before the folder becomes `tools/provided/<tool>/<version>/`, the tool's name encoded so that no two tools share a folder. A version's folder already there is used only while it still matches; anything else there, or a link on the way, is refused, never replaced. Plain `office up` installs a tool with nothing applied, or an executable a consumer now names that its applied version doesn't expose yet, and leaves one applied at another version as it is, reported as pending; `office up --upgrade` switches it. A tool no selected package requires any more leaves PATH; its highest applied version stays recorded. Before anything is staged, a release missing from `office.lock`, below a minimum, off the owner's hold or older than the highest version ever applied refuses the whole run. Versions compare as SemVer does, except that a prerelease identifier of letters then digits orders by its number after its letters, so tsrs's daily `7.1.0-beta.tsrs10` comes after `7.1.0-beta.tsrs9`. A requirement whose minimum is a prerelease, such as `7.1.0-beta`, lets mise select prereleases of that tool (mise's `prerelease = true`); mise itself picks the newest by SemVer, which puts `tsrs9` above `tsrs10`, so to move past that, hold the release in `machine.toml`. Every change is staged first; one failure activates nothing. Activation prepares a generation, `tools/generations/<id>/`, with `applied.json` (each tool's version, its identity, the names its consumers require it by, and each executable's path and SHA-256 as staged, beside the highest version ever applied of every tool) and `bin/`, a link per applied executable, then switches the one link `tools/current` to it, so the record and PATH change together; the generation it replaced is removed, and nothing else. Those SHA-256 sums identify what was activated and show drift; they don't show who published it. Every `office up` checks each applied executable that stays active: one that is missing, changed or, by its real path, outside the tools folder refuses the run, naming it with what was activated, and nothing is switched or replaced; restore the file, or move the tools folder aside for `office up` to install afresh. The CLI's own lookups (`office check`, setup, gh) refuse such an executable the same way rather than run another copy. A refusal or failed stage switches nothing and stops `office up` with a failing status: a refusal before any service starts; a failed stage after the containers started, recording their versions as applied, and before mise's install of the machine-wide files, the host timers, the managed server and the packages' `up` functions. Nothing is rolled back.
- A handle resolves through the applied record: a package's script or plugin yields `resolveTool(officeRoot, { name, minimum, bin })` from `@office/tools/applied` (`effect` and Node built-ins only, so Bun runs it as delivered and a plugin bundle leaves `effect` to OpenCode), which finds the office's tools folder through `.office/runtime/tools.json`, written by sync. It needs no services and never waits, so a plugin's synchronous callback can run it with `Effect.runSync`. It succeeds with `missing` before activation, `upgrade-pending` with the applied version when that is below the caller's minimum, whatever else is on PATH, `ready` with the applied path, version and identity, `drifted` with the identity activation recorded and a message when that executable is missing, changed or outside the tools folder (never another copy in its place); only `ready` holds an executable. It fails with an `AppliedToolsError` naming the file when the office's records can't be read.
- What runs is only what is applied: the environment file puts `tools/current/bin` before mise's shims, and a package's tasks and install hooks in its fragment put it first on their PATH. The required `office` package requires the CLI's own tools (SOPS, age with age-keygen, gh) this way, so the CLI runs them from there once applied, and `office setup` then neither proposes nor installs them; on a new machine, before `office up` has applied any, `office setup --install-deps` still installs `packages/office/floors.ts`'s versions with mise so the office can start. `office up` installs the shared tools before it runs `mise install` for the machine-wide files, so a package's install hook finds the applied Bun. Shared tools never go in a fragment, and while `machine.toml` holds some of them, sync links not the file but writes a copy into mise's global conf.d without those entries, checked to parse as the owner's file without them, so mise never activates a desired version; `machine.toml` itself is left as it is. `office upgrade-tools` (and its daily job) leaves those holds alone and bumps the shared tools' desired releases as `office bump` does, installing nothing, and prints what the selection said, mise's warnings included, whether or not it succeeded; with `--commit` it commits `office.lock` with the rest, unless `office.lock` has uncommitted changes.

#### Tool postinstall scripts

A `tools.require` declaration can include `postinstall: "scripts/collect-skills.sh"`. `office up` runs it after applying and installing tools, before package `up` hooks. It runs from the office root with `bash` for `.sh`, or the applied `bun` for `.ts` (the package also requires `bun`). A `.ts` script that imports `effect`, as [the example's](examples/generated-skills/packages/spec-kit/scripts/spec-review.ts) does, gets the office's own install of it, at the version office pins.

The applied tools go first on `PATH`; `OFFICE_TOOL` is the applied path of the first executable named in `bin`, and `OFFICE_ROOT` is the office root. `HOME` is unchanged. The script chooses where to write; the recommended `OFFICE_PACKAGE_DATA` is `.office/data/<package>/`, reserved from Git and left alone by sync.

Office records a successful run in `.office/data/<package>/.postinstall.json`, per tool. A changed applied tool release or executable identity, changed script contents, or settings applied by `office sync` make it run again. Without a receipt it runs even if the tool was already installed. A failed script warns and is eligible to retry; `office up` continues. `office tools postinstall [<package>] [--force]` runs the same scripts on demand, with `--force` ignoring the receipt. Run `office up` or `office sync` afterward to deliver any new skill folders.

#### Mise fragments

A package's mise setup, when it has one, goes in its own fragment, `.office/mise/<name>.toml`, which stays out of Git and which the office never edits: sync writes it whole and rewrites it on every sync, and deletes it when the package has no setup in this office or leaves `office.yaml`. The file's first line names the package; sync never touches a file in that folder whose first line doesn't name one of its packages, refuses to write a package's setup over such a file, and links only its own (`office check` reports any other file there: move its tools to `machine.toml`).

The required `mise-integration` package exports tasks, install-once hooks and native bootstrap recipes. Import `mise` at module scope with `import { mise } from "@office/mise-integration"`. The import resolves from the office, including for local and pinned Git packages. See `packages/browser/office.ts` for a settings-gated install and independent Chrome recipe. A task-only package can `yield* mise.tasks.add(ctx, { name: "audit", description: "Run audit", script: "scripts/audit.sh" })` without a tool requirement. Each task runs as `<package>:<name>`. Installs claim the `destination` they manage, independently of their readiness marker. Native `bootstrap.files` entries also claim their paths. Conflicting destinations stop publication; Office does not infer what a shell script writes.

A selected package's `host: { path: ["bin"] }` adds those folders to PATH in the environment file (see "Socket Firewall"). A `~/…` path is relative to the home folder, `/…` is absolute, and other paths are relative to the package. Folder names hold letters, digits and `. _ @ + -`; `..` cannot be a path segment.

Its `host: { env: { TOOL_HOME: "/opt/tool" } }` sets those variables there, after the release ages, as single-quoted text without expansion; a value is text, a number or true/false. Names office sets itself or that change how a shell runs (`PATH`, `HOME`, the release ages, `OPENCODE_DISABLE_AUTOUPDATE`, `OFFICE_*` and others) are refused. A variable has one setter: two packages that would both set one, through `host.env` or an applying system recipe's `env`, stop publication with a line naming the variable and both packages, and `office check` reports it under machine destinations. Both `path` and `env` reach what sources the environment file: terminals, the managed OpenCode server and the packages' host services. Cron jobs' timers get the packages' PATH folders but not their variables.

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

In an office that manages its machine, after consent and sync, `office setup` asks mise what the office's own files would still change: each applying block's `prepare --check`, its `ready` paths, and `mise bootstrap plan` over the packages' fragments and `machine.toml` alone (a scratch `MISE_CONFIG_DIR` whose `conf.d` links only those, an empty system config folder, run from `/`), so `[bootstrap]` resources of your own mise config, another tool or a project are never planned or applied. `machine.toml`'s `[bootstrap.packages]`, such as the headers a tool builds against, count without any package's block.

- Nothing pending: it says so and asks nothing, with no sudo.
- Something pending, in a terminal: it lists it and asks; on yes it runs `mise bootstrap --only packages,files --yes` in the same scope from your terminal, where mise and the prepare scripts ask for sudo themselves, then checks again and fails setup unless nothing is left. On no it goes on and says to rerun `office setup`.
- Without a terminal it applies nothing, even when the machine record holds consent from `office setup --manage-machine`: consent to manage the machine's links isn't consent to sudo.

This runs before `office up`, so tools that build against the system packages find them. After `office up`, setup runs each applying block's `verify` in a fresh shell that has sourced only the office's environment file (`env -i` with `HOME`, `USER`, `LOGNAME`, `LANG` and `PATH=/usr/bin:/bin`), and fails if one fails. `office check` fails the package's line while a `ready` path is missing, naming `office setup`, and notes (without failing) a setting that is on where the block doesn't apply. Turning the setting off removes the setup from the fragment (and the fragment, when nothing is left) and its variables from the environment file; what it installed stays, as mise removes no packages, files or sources.

On a new machine `office setup` (with `--install-deps` on a machine without mise) does it in one run: consent, sync, the system step, Executor, `office up` (tools, then the managed OpenCode server's first start, with the environment file already complete), the verify scripts, and `office check`. On a machine whose office already runs, enabling a package's system setup is: change `office.yaml`, then `office setup`. Its `office up` rewrites the managed unit but restarts nothing; when the running server predates the current settings (its environment file, unit or secrets), setup offers to restart that unit alone (never `office up --upgrade`, never another process, never a pin) and waits until a new process serves the current settings. Declined, or without a terminal, the server keeps serving as before, and `office check` shows the restart as pending, a warning rather than a failure; rerun `office setup` to restart it. From a terminal inside the managed server, such as an OpenCode session's, the restart is queued in a job of its own as setup's last step, and that terminal closes with the server.

### The office CLI's tools

A tool the CLI itself runs belongs to the CLI; `machine.toml` is for your own choices. The required `office` package requires the minimum versions from `packages/office/floors.ts` for SOPS and age (encrypted secrets), and gh (GitHub logins and sources) through `tools.require`. They are shared tools: `office bump` (and `office upgrade-tools`) records their desired releases in `office.lock` and `office up` applies them (see "Shared tools").

The CLI runs the shared tool applied on this machine that exposes the command (see "Shared tools"). Until one is applied, the newest copy mise installed (found with `mise ls` and `mise which --tool`, run from `/` without config files: no shims, PATH entry, link or consent needed, so it works the same from your terminal, cron jobs, systemd timers and CI), on PATH or left in host-tools by an earlier release serves, and `office check` says which.

| Program | Installed by | Where | Version |
|---|---|---|---|
| mise, for the CLI | `office setup`, using a mise on PATH that reports the version only if no office copy is installed; `office up --upgrade` for a bumped `tools.mise` | `$XDG_DATA_HOME/office/host-tools/bin/mise` (`~/.local/share/office/…`) | The version the shared tools run: the applied one, else `tools.mise` (see "Shared tools"), checked against `office.lock`'s SHA-256 on linux-x64 and the release's elsewhere |
| SOPS, age, gh | `office up`, as shared tools, and `office setup` before any is applied | The office's state folder (`tools/`), which the CLI and, through the environment file, agents share; `office setup`'s, mise's own install folder | `office.lock`'s `tools:` section; `office setup`'s, the package's starting versions |
| `host-tools/bin/gh` | `office setup` | A link to that gh | The path `gh auth setup-git` writes into git's credential helper, which stays the same across versions |
| sfw | `office up` | See "Socket Firewall" | `office.yaml` |

Without a managed mise, the CLI and the wrapper look in `~/.local/bin`, standard system directories, then absolute PATH directories in sorted order. They skip the office's own wrappers and mise's shims, and prefer native binaries to scripts.

`office setup` asks first (`--install-deps` says yes unattended; one yes covers mise and the tools), then installs the tools with one `mise install sops@… age@… gh@…`, from `/` without config files and behind Socket Firewall once sfw is installed. That selects nothing anywhere: the tools apply in a folder only through the office's links. The very first setup needs SOPS and age before you have agreed to the machine links, and has them, since the CLI finds them without links. Once the office's copies are installed, setup removes what earlier releases installed privately in host-tools (their `sops`, `age` and `age-keygen`, and `host-tools/mise/`) and points `host-tools/bin/gh` at the office's gh.

A pin of one of these tools in the office's own files (the root's `mise.toml`, or `machine.toml`) is yours, so office never edits it. Where the root's `mise.toml` applies, agents can run another version than the CLI does: `office check` names each such pin, with its file, so you can remove it unless it holds the tool back on purpose.

### Machine

An office manages the machine it runs on, so there is one per machine. What it writes outside its folder and its state follows these rules:

1. **Whole files only.** The office writes files it owns and never edits yours (the one exception is the `plugins` list for desktop panels, see "Panels"). It never replaces a path it didn't write: sync reports it instead.
2. **Named.** Each file is named `office-<name>-…`; a real file starts with a marker line.
3. **Recorded.** The machine record, `$XDG_DATA_HOME/office/machine.json` (`~/.local/share/office/machine.json`), lists each file: its path, its kind (a link, or a file with its SHA-256), the package it belongs to (or the office itself) and what it points at. It names the office that manages the machine, by name and folder. An office in another folder is refused, naming the owner; an office with the same name whose recorded folder no longer holds it is the same office moved, and sync moves the record and relinks.
4. **Consented.** The record exists only after you say yes: `office setup` asks, and `--manage-machine` says yes unattended. Until then sync writes nothing outside the office and says what to run, and `office check` fails, since the office's machine-wide tools apply nowhere without their links.
5. **Undone.** Sync removes a link when its file goes (a package's fragment removed, or `machine.toml` deleted), and stops and removes the OpenCode unit when `managed` goes. `office sync --release-machine` removes every file with the record, so setup asks again before the next write. `office down` stops what runs and leaves installed files. A file changed since the office wrote it stays, reported.
6. **Checked.** `office check` has a line per file: present and correct, changed, missing, or a dangling link (mise skips one silently, and every shim then fails with "No version is set"); a failure when another office manages the machine.
7. **No root, no apt.**

| Machine files | Written by |
|---|---|
| Links in mise's global `conf.d` | `office sync` |
| `env.sh` and the Socket Firewall wrappers in the office tool's data folder | `office sync` |
| The applied Socket Firewall binary in the same data folder | `office up` |
| `~/.config/systemd/user/office-<name>-opencode.service` (or under `$XDG_CONFIG_HOME`) | `office up` with `opencode:` in `office.yaml`; systemd creates the enablement link |

Sync links each package's fragment in `.office/mise/` and `machine.toml` into mise's global conf.d (`$MISE_CONFIG_DIR/conf.d`, else `$XDG_CONFIG_HOME/mise/conf.d` or `~/.config/mise/conf.d`) as `office-<name>-1-<package>.toml` (a package's setup) and `office-<name>-2-machine.toml`. mise loads that folder by name and the last wins, so these come after ordinary fragments such as `10-….toml`, and `machine.toml` after the packages' files, so it wins over them; a global `config.toml` still wins over every fragment, and a project's config over everything global. Links, not copies, so an edit or a bump applies at once. Linked files load from any folder with no trust step, as global config; that trusts only the linked files, not the office folder, whose own `mise.toml` files `office up` trusts. A `mise.lock` in the office doesn't apply through the links: global tools use mise's one global lock, and the office pins exact versions. Never set `MISE_GLOBAL_CONFIG_FILE` where agents or the office's tools run: it switches global fragments off, and `office check` warns when it is set.

`OFFICE_MACHINE_RECORD` (the record's path), `OFFICE_MISE_CONFIG_DIR` (the mise config folder whose conf.d gets the links) and `OFFICE_MACHINE_DIR` (the office tool's data folder, for the environment file and sfw) replace those locations for tests and scratch offices; a scratch office that runs mise also sets `MISE_CONFIG_DIR` to that folder.

### Modes

OpenCode runs on the machine itself (a workstation, WSL, a VPS) and has what that machine has, the user's desktop Chrome through Browse among it. Services (Executor, package services) run in Docker containers.

### Panels

A package can add a tab to the OpenCode desktop app's session side panel. Its `gui/` holds the source, a `package.json` with its build dependencies and the built bundle, such as `gui/dist/gui-experimental.cjs`, which is committed; the package registers that bundle in `setup` with `opencode.panels.add(ctx, { file })` from `@office/opencode` ([registering assets](docs/opencode-authoring.md)), and a bundle it doesn't register gives it no panel. Building is the package's own script, typically Vite with `@opencode/plugin/gui/vite`. A panel can also add to the app's own views, such as the warming package's button in the session header (a `Slot` at `session.header`). The panel shows for sessions on any server and reads its data over RPC from the package's plugin on the session's own server (`props.session.server.client.rpc(...)`), so the plugin registers the RPC and the panel and plugin share its definition.

The app loads a panel only from its own sidecar server, which reads the config of the machine the app runs on. So for each package with a panel, `office sync`:

1. Works out that machine: this one on Linux or macOS; Windows when it runs in WSL (recognised by the kernel or its interop entry, with Windows' folders asked of `cmd.exe` and mapped with `wslpath`). When Windows can't be reached it says why and goes on.
2. Copies the bundle into the panel's own folder there, `%LOCALAPPDATA%\office\gui\<name>\` on Windows or `~/.local/share/office/gui/<name>/` (`$XDG_DATA_HOME`) on Linux and macOS. Windows sees no file changes under `\\wsl.localhost`, so the folder is on Windows' own disk. Beside it go a generated `package.json` that names the plugin `office-<name>` and exports only `./gui-experimental`, so the sidecar never runs the package's server half, and `office-panel.json`, recording the bundle's SHA-256 and the office that installed it.
3. Adds the folder's `file://` URL to `plugins` in that machine's `opencode.json` (`%USERPROFILE%\.config\opencode\`, or `~/.config/opencode/`; `opencode.jsonc` when that is the file there), changing nothing else in it, comments included, or nothing at all when the result wouldn't parse to the same configuration plus that entry. The sidecar watches the bundle and its config and reloads open windows within seconds.

`office check` reports each panel: installed, registered and this office's build. The install is per machine, so offices that share a panel replace each other's copy and the last sync wins; check names the office that installed a different build. When a package leaves `office.yaml`, its panel stays installed, since other offices may use it: sync (for a pulled-in package) and check say how to delete the folder and its `plugins` entry.

While building a local package's panel, `office gui dev <name>` watches the bundle the last sync applied for it and installs each new build, beside the package's own watch build; it runs no package code. `OFFICE_APP_CONFIG_DIR` and `OFFICE_APP_PANELS_DIR` together replace the app machine's config and panels folders, for tests and scratch offices.

### Services

A package can add containers with a `compose.yaml` at its root. `office up` adds each package's file to the compose project `office-<name>`, after the tool's file and before the office's own `compose.yaml`, in package-name order, so the office's file can override a package's service.

```ts
// packages/notes/office.ts
import { Effect, Schema } from "effect";
import { Package } from "@office/sdk";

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

- **Names.** Every service, volume, network, config and secret the file defines is named after the package's namespace, `<namespace>` or `<namespace>-*`. The namespace defaults to the package's name. For example, `design` sets `namespace` to `doop` in its package definition, so its services are `doop` and `doop-db`. Namespaces use lowercase letters, digits and dashes. So packages can't define or change `executor`, `opencode` or each other's services: a namespace can't be `executor` or `opencode`, and two packages in an office can't claim the same one, which `office check` reports on both packages' lines and `office up` refuses, naming both.
- **Ports.** Every published port binds `127.0.0.1`: `"127.0.0.1:<port>:<port>"`, or `host_ip: 127.0.0.1` in the long syntax. `network_mode: host` is refused. `office check` reports a file that breaks these rules on the package's line, and `office up` refuses to apply it, naming each problem.
- **Paths.** Relative paths (a `build` context, a bind mount, an `env_file`) are the package's folder: `office up` includes each package's file with that folder as its project directory, since Compose would otherwise resolve them against the tool's own `compose.yaml`.
- **Variables.** Besides the office's variables (see "Runtime"), a package's file gets its settings as `<NAMESPACE>_<SETTING>` (the names in capitals, any character but letters and digits as `_`; `title` in `notes` is `NOTES_TITLE`) and its secrets. The applied settings are authoritative: the Compose launcher reads the generated `settings.env` into its environment, overriding shell variables and making the same values available to the office's compose file. Secrets remain scoped to the package's include; shell variables can override them.
- **Resources the services create.** A service given the Docker socket (an emulator starting containers, a CI runner) creates containers, networks and volumes that aren't part of the compose project, so `docker compose down` leaves them. If it labels them, declare the label in the definition as `spawns: { label: "<key>=<value>" }`: one label, letters, digits and `. _ -`, not a `com.docker.` key, its value holding `${OFFICE_NAME}` once (the only variable, replaced with the office's name) and the namespace as a part between `-`, `_` or `.`, such as `floci_namespace=office-${OFFICE_NAME}-floci`, so it can't match another office's or package's resources. `office down` then removes every container with the label, running or stopped, before stopping the services, so none keeps Compose from removing the office's network, and every network with the label after. Volumes with the label stay, as the package's own volumes do. The same happens on the `office up` that stops the services of a package that left `office.yaml`. `office check` warns about containers and networks with the label while the package's services are stopped.
- **Secrets.** Any installed package can declare `secrets` in its definition, with or without `compose.yaml`: values office generates. (A secret a person provides, such as an API key, is declared with `secrets.add`; see "Provided secrets".) Each variable declares `bytes` random bytes (16 to 1024) as `hex` or `base64`, with an optional fixed `prefix`. Its name starts with the namespace in capitals with `_` for `-` (`NOTES_`) and can't be a setting's variable. `office up` generates only missing values, before it starts any service, in the `secrets` package's machine folder, `<state>/data/secrets/generated/<name>.env` (mode 600), which Compose reads; it never prints them. To rotate one, delete its line and run `office up`. Consumers opt in: `office secrets get notes NOTES_AUTH_SECRET` writes just that declared value, without a trailing newline, for a pipe or a service. It does not generate a missing value.

To decrypt a SOPS file instead, `office secrets decrypt secrets/example.enc.yaml` writes the full document as JSON using the host's age identity. Run secret-display commands in your own terminal, not in an agent transcript. `office executor credentials` remains the dedicated owner-login command.

They are the `secrets` package's commands, so they run only while the office's packages load (see "What a failure stops"). In a fresh clone before `office sync`, or while a package fails to load, read a secret without office: run SOPS with the office's age identity, `SOPS_AGE_KEY_FILE=~/.config/sops/age/keys.txt sops decrypt --output-type json secrets/example.enc.yaml` (leave out `SOPS_AGE_KEY_FILE` for SOPS's standard identity; a provided secret is in `secrets/provided/<package>.enc.json`), and read a generated value from its file, `grep '^NOTES_AUTH_SECRET=' <state>/data/secrets/generated/notes.env | cut -d= -f2-`.

`office up` runs the copy of each package's file it last applied, `<state>/packages/<name>/compose.yaml`, as it runs the versions it last applied:

- A package the office hasn't run before is applied on a plain `office up`.
- When a package's file changes, `office up` says so and keeps running the applied copy; `office check` shows it as pending. `office up --upgrade` stops that package's services, backs up each named volume its applied file declares to `backups/` (printing where each went), then applies the new file.
- If Docker cannot inspect an old backup volume by its exact name, the upgrade stops with the old definition still applied. The Docker CLI cannot distinguish a missing volume from denied access by exit code, so even a genuinely absent volume blocks this upgrade. Check the Docker context, inspect permission and storage driver. If data was lost, recover the original volume from a verified backup before retrying `office up --upgrade`. If the volume never existed, keep the upgrade pending and review the applied definition and storage history with the operator; there is no automatic skip.
- A package that leaves `office.yaml` stops contributing on the next `office up`, which removes its applied copy; its containers go as orphans, and what they created with its `spawns` label, kept beside the applied copy as `spawns.label`, goes too. Its volumes and secrets stay, so adding it back finds its data.
- `office down`, `office check` and every other command use the same applied files as `office up`.

Only the compose file is snapshotted, and a changed `spawns` label waits with a pending compose file: a package that builds from files in its own folder builds from the current files whenever Compose rebuilds. Package services have no downgrade guard. Settings aren't gated either: `office up` passes the current ones. `office sync` says when a pulled-in package's copy adds or changes a `compose.yaml`, because its services run on this machine's Docker.

### Host services

With the official `systemd` package selected, a package can run a service under the host's systemd user manager. Supply the unit text with its `ExecStart`, restart policy and any other directives. List `"@office/systemd"` in `office.dependencies` and register the unit in `setup`:

```ts
import { Effect } from "effect";
import { Package } from "@office/sdk";
import { systemd } from "@office/systemd";
import { tools } from "@office/tools";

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

The unit is installed as `office-<office>-pkg-<package>.<id>.service`. `render` runs at `office up`: `facts.office` and `facts.dir` describe the office and the package's folder, `facts.launch(script)` gives `Environment=` and `ExecStart=` lines for a script in that folder, and `facts.executable(cli)` gives a stable path to an executable of a tool in `restartWhenChanged`. Each tool must come from a handle the package requires or provides. The text can't include `Also=` or `Alias=`, which would enable other units or link this unit under other names.

`facts.launch(script)` captures the office name, directory and profile paths, puts the launcher directory, `~/.local/bin`, mise's shims and Bun's bin ahead of the user manager's PATH, and disables mise auto-install. At startup the recorded machine environment is sourced only if the recorded office name and directory match and the file's digest is correct. An unclaimed host needs no `env.sh`.

Office keeps one receipt per unit in `<state>/systemd/<unit>.json`, and nothing else may be in that folder: a file named for another office's or the kernel's unit, or a link, stops `up` and `down` before any unit is touched. A receipt holds its owning package, the SHA-256 of the bytes it wrote, and the revision last verified ready, which combines those bytes with the applied identity of each tool and the SHA-256 of each file in `restartWhenChanged`, with the systemd invocation that served it.

- **Plain `office up`** installs, enables and starts a missing or stopped unit. It leaves a running unit whose definition and launch inputs are unchanged alone, without a reload or restart, and checks that it is still ready; a running unit whose definition or inputs changed, or whose process isn't the invocation office verified (systemd's `Restart=`, a reboot or a manual restart started it), is reported as `pending:`, not ready. So is a verified unit whose file is still office's bytes but whose systemd view is stale (the file touched, or a drop-in removed since office refused it): `office up --upgrade` reloads the user manager, checks the unit again (a drop-in or shadowing file the reload brings in is refused) and verifies the same process, without restarting it.
- **`office up --upgrade`** writes a changed definition and reloads the user manager before restarting the unit. A change to launch inputs alone restarts only that unit, without rewriting it or reloading, unless systemd still needs a reload, such as after one that failed. Shared tools stage before any unit changes, so a failed stage leaves the running unit on its old executable. A unit whose tool isn't the verified applied release is held while running, and isn't started otherwise.
- **Ready** means systemd runs a new main process from exactly the recorded file, with no drop-in or pending reload, and the package's `ready` probe, if any, answers for that PID, which is still the main process of the same invocation afterwards; a probe that throws or returns false is not ready, and `office up` fails naming the unit, even when nothing changed. The receipt drops its verified revision before office starts or restarts the unit, and only a ready unit's receipt takes the new revision and invocation, so a unit that didn't serve stays pending, even after its inputs go back to the last verified ones. A failure stops `office up` after it records the versions the containers now run, before the managed OpenCode server and the packages' `up` functions.
- **Ownership.** Office refuses, naming it, a destination whose file it didn't write, a file changed since office wrote it, a unit systemd loads from another file and a unit with drop-ins (except drop-ins systemd still lists after they were deleted, which its next reload drops); it checks every destination before changing any, and again, after any reload, just before it starts or restarts one, as a reload can bring in a drop-in or a file that shadows it.
- **Removal.** A unit no package declares any more, and every unit on `office down`, is stopped, disabled and deleted, unless its file changed, or is gone while systemd still has the unit loaded or running: office then keeps its receipt and says so. Once a missing unit is stopped and unloaded, office removes the enablement links `systemctl enable` made for it in the unit folder's `.wants`, `.requires` and `.upholds` folders, and refuses, keeping the receipt, a link of its name that points anywhere else. `office down` still stops managed OpenCode when it refuses a unit, then fails.

`office check` reports each unit, whether or not Executor runs: installed as office wrote it, active, ready by the same look `office up` takes, or with a pending definition, launch change or unverified process.

### Office's plumbing stays out of Git

Git holds what you author: `office.yaml`, `office.lock`, `packages/<name>/`, `executor-apps/`, `skills/`, docs, your OpenCode config and plugins and skills you manage yourself. It also holds folders that packages declare `committed`, such as `.office/seeds/` (receipts and seed bytes).

Sync keeps rebuildable plumbing out of Git with a block in `info/exclude`: `.office/` state except committed folders, `packages/node_modules/`, and the exact paths of Office's plugin and skill deliveries. The plugin receipt records copied folders; the skills receipt records copies and links. Plugin links to local packages and `plugins:` clones are recognized by target. Each copy is excluded before its first file. Sync leaves your `.gitignore`, other `info/exclude` lines and Git index alone.

The template's `.gitignore` ignores `repos/` and `scratch/`; check fails if either becomes tracked or unignored. Check warns about missing or changed seed bytes; restore them from Git or copy the original seed into `.office/seeds/<sha256>`. A fresh clone needs `office sync` to rebuild its deliveries. See [OpenCode sources](docs/opencode-sources.md#who-owns-each-source).

## Git and GitHub

An office can set who it commits as and how its HTTPS remotes authenticate. Offices without the block keep git's own configuration.

```yaml
git:
  name: Some Name
  email: name@example.com
  credentials: gh   # authenticate HTTPS remotes with the host's gh login
```

- **Identity.** The host's global git identity never changes, since several offices share the host. Each cron timer's service runs with `GIT_CONFIG_GLOBAL` set to the generated `cron-gitconfig` in the state folder, which includes your global git config and then sets the office's identity; a repository's own config still overrides it. `upgrade-tools` passes the identity itself with `git -c`. The host OpenCode server's agents don't get it: they run with the server's environment and your global identity. To give them the office's identity too, add an `includeIf "gitdir:<office>/"` section to your global git config yourself.
- **GitHub, one login.** Everything authenticates through gh with one login made on the host. Nothing is mounted or copied: the host server's agents use your host gh and git configuration directly.
- **Several offices.** Offices on one machine share the same login while each keeps its own `git` identity.
- **Pushing.** Agents and cron jobs can push once credentials exist; `upgrade-tools` still never pushes.

`office setup` sets this up, resuming from whatever is already in place:

`office.yaml` is the only place these choices are declared: setup reads them and, when interactive, offers to write them.

1. **gh on the host**: one of the office package's tools, so every office has it at the release `office.lock` records, installed with SOPS and age in the same confirmation and under `--install-deps` (see "The office CLI's tools"). A gh on PATH serves only until that version is installed.
2. **The commit identity**, when `office.yaml` has none: it offers your global `user.name` and `user.email` for confirmation and saves the answer to `office.yaml`. Unattended, it continues with a note naming the fields to add. It never invents one.
3. **GitHub**, when `office.yaml` has `credentials: gh`, which both declares that the office uses the host's gh login and authorizes what that needs, so unattended setup needs nothing more. It reuses a working `gh auth status` login; otherwise it runs `gh auth login --web --git-protocol https` in your terminal, and unattended it stops with that command, since a browser login needs you. It runs `gh auth setup-git` when git doesn't use gh for the host (this writes your global git config, so setup says so; for an office-installed gh it records the stable `host-tools/bin/gh` link through `GH_PATH`). Without the key there is no GitHub step. If a source on a GitHub host doesn't read without a login (checked with no credentials), interactive setup offers to set GitHub up and writes `credentials: gh` when you accept; unattended setup stops before cloning, naming the key. A repository a package declares read-write, such as a working repository, that reads without a login only gets a one-line note naming the key, never a prompt. SSH remotes are left to your own SSH setup.
4. **Every source is read** (plugins, packages, and the repositories packages declare, such as the `references` package's references, the `skills` package's Git sources and the `repos` package's working repositories) with this host's git credentials before anything is cloned, and any that doesn't read stops setup with the likely cause: not logged in, no access, or organization SSO authorization.

`office check` reports the identity and, with `credentials: gh`, whether gh is logged in on the host, and whether git there uses it. An office without `credentials: gh` isn't failed for it.

## First run

```sh
office init ~/my-office --name mine
cd ~/my-office
office setup
```

Setup offers host dependency installation before age identity or encryption work, then the office's commit identity and GitHub before cloning (see "Git and GitHub"), and asks whether it may manage the machine (see "Machine"). It asks before creating an age identity and asks for your Executor owner email; it never invents an email. For unattended setup, supply `--owner-email <email>`, `--install-deps` to authorize dependency changes, `--generate-age-key` if a new identity is needed and `--manage-machine` to let it write outside its folder (see "Machine"); declare the identity and GitHub in `office.yaml`'s `git` block. Without `--install-deps`, unattended setup keeps working installed tools, reports available updates, and stops if a required tool is missing. Missing required input stops with guidance instead of waiting on stdin. Docker with a working daemon, Compose and Buildx, and Git remain separately installed prerequisites.

Cron activation follows the existing `up` behavior without another approval prompt: starting a template office runs its missed jobs, including jobs never run, which can update references and commit tool pin changes. `init` still creates files only; `up` still starts services only.

Setup preserves existing accounts and working instance-local tokens. Before creating an owner it proves SOPS encryption/recovery and saves the generated strong password encrypted in `secrets/executor-owner.enc.json`. The owner name is `<office name> owner`, and the organization name is the office name. Interrupted account creation resumes with that same record, never a new password. A different fresh Executor can reuse this encrypted owner record, but gets its own local API token. Existing instances without a valid token need the existing owner's encrypted login or an existing organization-bound token; setup never resets them.

In an interactive terminal the newly generated password is deliberately displayed once. Redirected/noninteractive setup output withholds it. Retrieve it explicitly later:

```sh
office executor credentials
office executor credentials --password-only | <clipboard-command>
```

Review and commit `.sops.yaml`, `office.yaml` and encrypted credentials yourself; setup never commits or pushes. Back up the age identity separately. With the `commit-hooks` package, setup's `office up` installs git's pre-commit hook in the office, so commits run the gitleaks hook that `secret-scanning` seeds; in another clone, run `pre-commit install` there.

**Model authentication remains human-controlled.** Log Claude Code in, then connect Claude Agent in OpenCode (or use `/connect` and `/models` for another provider):

```sh
claude auth login
P=$(grep OPENCODE_PASSWORD ~/.local/share/office/mine/secrets.env | cut -d= -f2)
curl -u "opencode:$P" -X POST -H 'content-type: application/json' \
  -H "x-opencode-directory: $HOME/my-office" -d '{"methodID":"claude-login"}' \
  http://127.0.0.1:49374/api/integration/claude-agent/connect/external
```

The address is `opencode.url` in `office.yaml`.

`office setup` deploys apps (through `office up`, with the `executor` package) and runs checks. It makes no model request and does not verify a provider's billing or model access. `office pair` prints the next-step link for the desktop app or a browser.

OpenCode's API picks a session's folder from the `x-opencode-directory` header or the `location[directory]` query parameter; it ignores `?directory=` and falls back to its start folder.

## Executor apps

The `executor` package manages the office's Executor apps against the Executor the office already runs. Without it, `office` doesn't discover, deploy or describe apps, and `apps` is an unknown command. It has three sources, checked together before any request to Executor (a contribution outside its package or without `package.json`, and two sources with one slug, stop the command naming them):

- The office's own: `executor-apps/<slug>/`, each folder with a `package.json`. Deploy sends `office.ts` generated for the office's OpenCode server and sets the folder's `apps` dependency to the version Executor serves.
- Apps packages offer: a package's adapter imports `executor` from `@office/executor` and adds a folder of its own with `executor.apps.add(ctx, { directory: "executor-app" })`. Office attaches the package's namespace, which is the app's slug, and its settings; deploy sends a `package.ts` generated from those settings and the package's `package.json` with the served `apps` version, and leaves the package's files alone. It also prints a link for each account of the app's own that has none linked.
- Catalog apps, by catalog ID, in the package's settings:

```yaml
packages:
  - name: executor
    settings:
      catalog_apps: [github]
```

`office up` (and so `office setup`) and `office apps deploy` reconcile all three: an app whose upload matches its active version is left alone and not type-checked, so an `office up` with nothing changed deploys nothing; it can still link an app's OpenCode account or print a link to connect another of its accounts. `up` fails when the office has no Executor token yet; `office setup` saves one. Removing a source doesn't uninstall an app or delete its accounts or data. `office check` reports problems only: a missing catalog app, an app not deployed or one on another `apps` version. The package's OpenCode plugin lists the apps in every OpenCode session under "Executor apps", read again on each prompt and sent again only when the list changes: the office's as they are then, the packages' as the last `office sync` recorded them (in `.office/executor/`), and the catalog's. Claude Code sessions don't get the list.

An office from before this package keeps its apps; to manage them again, add `- name: executor` to `office.yaml`, move `executor.catalog_apps` under its `settings`, and run `office sync`.

For catalog apps, deploy installs missing entries and recognizes existing apps by slug **and catalog package**. It does not refresh an existing app from the catalog. Removing a stock entry stops checking it; the app and its accounts remain in Executor. `office check` reports missing apps and name conflicts. Connect the app's accounts in Executor.

To customize an installed Executor app, run `office apps adopt github`. Commit `executor-apps/github/`, including `.office-catalog`, and keep `github` in `catalog_apps`. Edit its tools, schedules or workflows there and run `office apps deploy`. Deployment uses the existing app ID, retaining compatible account links. On a fresh instance it installs the template first, then deploys your committed version. The marker is office metadata and is not uploaded. The adopted manifest and `office.ts` remain yours; if your tools import extra dependencies directly, install them in the app folder for local type-checking. Adoption refuses to overwrite an existing folder or silently omit assets whose bytes Executor's source API does not return.

To describe an Executor app in session instructions, set `description` in its `package.json`.

## The office's Executor key

`office setup` keeps one Executor key for the office in `<state>/office-executor.env`: `EXECUTOR_TOKEN` and the organization's ID as `EXECUTOR_ORGANIZATION`. A working key is reused whatever its name in Executor; when the file is missing or Executor refuses its token, setup signs in as the stored owner and creates an organization-bound key named `office`. It never deletes a key: a key whose file was lost still works until you delete it under Tokens in Executor's dashboard. Saving a key writes `.opencode/office-executor.url` again, so the `office` plugin asks `office executor token` for the new one.

OpenCode reaches Executor with this key, and so may a service in the office's own `compose.yaml`, such as a dashboard's API:

```yaml
services:
  api:
    env_file:
      - path: ${OFFICE_STATE}/office-executor.env
        required: false
    environment:
      EXECUTOR_URL: http://executor:4400
```

Every Executor API key acts with the owner's full authority in its organization, so a key per service would separate nothing but revocation.

## Portable secrets

`office setup` installs host mise and the office's [SOPS](https://getsops.io/docs/installation/) and [age](https://github.com/FiloSottile/age/releases), with gh, as "The office CLI's tools" describes. Office reads the GitHub release of the mise version the office runs (see "The office CLI's tools") and verifies the downloaded executable against `office.lock`'s SHA-256 digest (on linux-x64; elsewhere the asset's own); mise verifies the tools' downloads. Every release lookup (setup's, `office up --upgrade`'s, `office upgrade-tools`' and `office update`'s) asks `https://api.github.com`; `OFFICE_GITHUB_API_URL` points them at another server that answers GitHub's REST API in its place, such as a mirror. Release files still download from github.com. Setup shows installed and proposed versions and asks permission before changes; declining keeps working installed tools, and a missing SOPS or age stops setup with instructions. No command updates these in the background: `office upgrade-tools` bumps the office's pins, the next `office up` installs the tools' releases, and `office up --upgrade` a bumped mise.

System and package-manager executables are never overwritten, global mise selections and shell profiles do not change, and the CLI needs no shell activation or terminal restart. To run the office's SOPS yourself, `sops` works in any folder once the office's links are in place; otherwise `mise exec sops@<version> -- sops` runs the office's copy.

You can instead install standalone releases with their published integrity checks, or use your package manager: the CLI uses them until the pinned versions are installed. Tested releases are mise **2026.11.8** (2026-11-13), SOPS **3.13.3** (2026-07-23), age **1.3.2** (2026-08-29) and gh **2.104.0** (2026-11-12). Automated host installation supports Linux and macOS on x64 and arm64; on Windows, use WSL.

The Executor owner's source in `office.yaml`, relative to the office root and written by `office setup`:

```yaml
secrets:
  executor_owner: secrets/executor-owner.enc.json
```

The host identity normally lives at `~/.config/sops/age/keys.txt` (`$XDG_CONFIG_HOME` is honored). Standard SOPS identity selection, including `SOPS_AGE_KEY_FILE`, also works. `office setup --generate-age-key` creates a missing identity only with explicit consent, shows **only its public recipient**, and preserves any existing `.sops.yaml`. Multiple recipients are supported by normal SOPS rules:

```yaml
creation_rules:
  - path_regex: secrets/.*\.enc\.json$
    age: >-
      age1<first-public-recipient>,
      age1<second-public-recipient>
```

On a new computer, a newly generated identity **cannot** decrypt an existing office. Send its public recipient to an already-authorized host. There, add it to `.sops.yaml`, run `sops updatekeys` on each encrypted file in `secrets/`, review/commit those encrypted files, and sync them to the new host. Use ordinary `sops <file>` for later edits; `updatekeys` changes enrollment, not the secret values. Keep authorized recovery identities backed up.

For a managed OpenCode server, optionally add `server: secrets/server.enc.json` (or `.enc.yaml`) under `secrets:`: a flat SOPS file whose values the server gets as environment variables. The `.sops.yaml` rule `office setup` writes, `secrets/.*\.enc\.(json|yaml)$`, covers it. Each variable is an environment secret: declare it with `env: true`, as an office entry of the `secrets` package or a package's `secrets.add`, and set it with `office secrets set`:

```yaml
secrets:
  server: secrets/server.enc.json
packages:
  - name: secrets
    settings:
      entries:
        - { name: HA_MCP_SECRET_PATH, label: Home Assistant MCP secret path, env: true }
```

```text
$ office secrets set office HA_MCP_SECRET_PATH
Home Assistant MCP secret path (injected into the OpenCode server's environment)
Value:
Stored in secrets/server.enc.json. Restart pending: run office up --upgrade to apply.
```

`set` creates the file when it is missing and fails, writing nothing, when `secrets.server` is unset. It doesn't restart the server, which would cut off every running session: run `office up --upgrade` when you're ready. `remove` takes a value out and leaves the file a valid empty map, so the server still starts. An environment secret's name must be one the server may take (not `PATH`, `HOME`, the service password or an `OFFICE_`, `XDG_`, `SOPS_` or `LD_` name) and not one `env_commands` sets, and only one owner may declare it; packages fail to load otherwise, naming the entry. Edit the file with `sops` itself only to recover it.

An environment secret is in the server's environment, so every session's shell, and anything it runs, can read it. A plugin that can read its secret on demand should use a provided secret and `readSecret` instead (see "Declaring a provided secret").

`office up` and `office check` validate that the server file decrypts and has the expected shape, withholding values on failure. The unit uses `sops exec-env --same-process` and an absolute age key path to pass plaintext to the server and its children, not a file or container. A changed file shows `restart pending` in `office up` and `office check`; `office up --upgrade` applies it. When there is no server file, the unit runs without SOPS. The Executor owner plaintext stays in host memory.

### Provided secrets

A secret a person provides, such as a service's API key, is kept in the office, encrypted, in one flat SOPS file per owner: `secrets/provided/<package>.enc.json` for a package's, `secrets/provided/office.enc.json` for the office's own. Every file in `secrets/provided/` is such a store, so none is confused with a SOPS file you keep in `secrets/` yourself, such as `office.yaml`'s `secrets.server` and `secrets.executor_owner`, whatever a package is called. The `.sops.yaml` rule `office setup` writes, `secrets/.*\.enc\.(json|yaml)$`, covers the folder. The office's own entries and those the required `office` package declares share one owner, `office`, and one store; a name both give is refused when packages load. A package declares the ones it needs (see "Declaring a provided secret"); the office declares its own in the `secrets` package's settings:

```yaml
packages:
  - name: secrets
    settings:
      entries:
        - { name: ROUTER_ADMIN_PASSWORD, label: Router admin password }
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

It reports environment secrets the same way, against the server's file: one not in it is not provided, and a key there nothing declares is named for removal (`secrets/server.enc.json holds LEGACY_THING, which nothing declares; run: office secrets remove office LEGACY_THING, or declare it with env: true`); a declaration with no `secrets.server` is a warning too. A declared secret that isn't provided is a warning: `office setup` doesn't ask for it, since a key such as Doop's can only be made once the service runs. It covers every owner that declares something, `office`, and every store in `secrets/provided/`, so a package removed from `office.yaml` leaves its values named for removal; a file there that isn't `<owner>.enc.json` is a warning too. A provided secret reaches its package's plugin or script only on demand, through `readSecret`, and is never put in a process's environment, so an accidental `env` or log doesn't show it. A same-user session can still read it on purpose, with `office secrets get` or the age identity: keep a credential sessions must not reach in Executor.

An earlier `office` had a Claude gateway (a `claude:` block feeding Claude Code a gateway token and base URL). It is gone: delete the `claude:` block and retire its credential and settings. Check for the old plaintext `<state>/runtime/claude/gateway.json` and remove it if no other installation uses it.

## Not yet

- Apps share one Executor token; scoped connections per app need a browser sign-in.
- Containers aren't blocked from the LAN.
