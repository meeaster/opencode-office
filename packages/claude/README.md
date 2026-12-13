# claude

An `office` package: Claude Code in the office. It installs [Claude Code](https://code.claude.com/docs/en/setup)'s native launcher, `~/.local/bin/claude`, with Anthropic's own installer and updates it daily with Claude Code's own updater; and it delivers the office's launcher, whose settings and session hooks give a Claude Code session started in the office the office's instructions. An office that doesn't select it leaves Claude Code to the machine: whatever is installed stays as it is, office neither installs nor updates it, and its Claude Code sessions get none of the office's instructions (`office check` notes this when a `claude` is on `PATH`).

## Install

In `office.ts`, add `import { Claude } from "@office/core/claude"` at module scope. Inside the generator after `Standard`, add or edit this call:

```ts
yield* Claude();
```

Run `office sync`, then `office up`, which installs it. The package has no settings.

To have `claude` in a terminal run the office's launcher, add its folder to `_.path` in the `[env]` of the office's own `mise.toml`, then `mise trust mise.toml` if mise asks:

```toml
[env]
_.path = ["{{ config_root }}/.office/packages/claude/bin"]
```

If `_.path` is already set, add the folder to its list. Office never edits this file; `office check` warns with that line while it's missing.

## What it does

- **Installs** the launcher with `mise.installs.add`, as the `browser` package installs Browse. Sync writes `.office/mise/claude.toml` with a `postinstall` hook that runs `scripts/install.ts` while `~/.local/bin/claude` is missing, and a `claude:install` task that runs it on demand (`mise run claude:install`, to repair a broken install). The package requires Bun to run the script. The script downloads <https://claude.ai/install.sh> to a temporary file and runs it with `bash` and no target, so it installs the installer's default channel: the installer checks the binary against the release manifest and runs `claude install`, which keeps it in `~/.local/share/claude/versions/` and links the launcher to it. Office doesn't pin a version.
- **Updates** it with a daily job, `package.claude.update`, at 07:30 UTC. While `~/.local/bin/claude` is missing it says so and exits 0. `scripts/update.sh` runs `~/.local/bin/claude update` from `/`, with only `HOME`, `LANG`, `LC_ALL`, `USER`, `LOGNAME`, `TMPDIR`, the XDG folders, `CI=1`, `DISABLE_AUTOUPDATER=1` and `PATH` with the launcher's folder first, so no provider key or proxy setting reaches the updater, even from a terminal's `office cron run package.claude.update`. Claude Code locks its own installs (`~/.local/state/claude/locks`), so the job takes no lock of office's. In `Standard`’s `cron` options set `overrides: { "package.claude.update": { schedule: "15 9 * * *" } }` or use `{ enabled: false }` for that job. Run `office sync` then `office up`.
- **Checks** the launcher. `office check` fails the package's line while `~/.local/bin/claude` is missing, and fails it too when the launcher is there but isn't the native one, a link into `${XDG_DATA_HOME:-~/.local/share}/claude/versions/` (`Claude Code needs its native ~/.local/bin/claude launcher for unattended updates`). The update job refuses such a launcher the same way, rather than update whatever `claude` is on the PATH. `scripts/launcher.sh` holds the rule both use.
- **Gives Claude Code sessions the office's instructions** through `bin/claude`, the office's launcher, delivered executable to `.office/packages/claude/bin/claude`. In a shell that activates the office's mise project with the line above, `claude` run from the office root or a folder below it finds the next `claude` on `PATH` (past mise's shims, asking `mise which claude` for the selected one, and past any office's launcher) and runs it in the same folder with `--settings` naming the package's `settings.json`, which turns on `CLAUDE.md` and `AGENTS.md` discovery in Claude Code's built-in instruction plugin, and with the package's `claude-plugin/` added to `CLAUDE_CODE_PLUGIN_DIRS` (the owner's own entries kept). A `--settings` of the caller's, before `--`, replaces the package's file; outside the office the launcher runs Claude Code unchanged. The plugin's `SessionStart` hook prints the `office` package's `session-scope.txt`, the scope guidance shared with OpenCode, followed by Claude Code’s own `/cd` instructions. Claude Code sessions don't get the text packages give OpenCode sessions from their own plugins, such as the working repositories and Executor apps, until agent runtimes deliver what a package declares once to each runtime. The launcher, its settings and the plugin find each other from where the launcher is, so they work only as delivered. Only that shell gets the launcher: the managed OpenCode server and shells that source the office's `env.sh` don't, so OpenCode's Claude Agent provider runs the installed Claude Code without the hooks, with the instructions OpenCode already gives its sessions.
- **Checks the launcher's place on `PATH`**: `office check` warns, with the line to add, while the office's `mise.toml` doesn't name the folder in `[env]`'s `_.path`, and while it still names `{{ config_root }}/.office/claude/bin`, where earlier versions of office wrote the launcher. Warnings only: an office can want the install and updates alone.
- **Turns off Claude Code's background updates** in favour of the daily job: its `host.env` sets `DISABLE_AUTOUPDATER=1` in the office's `env.sh`, which terminals that source it, the managed server and the packages' host services get. An office that doesn't select the package doesn't set it.

## What the installer writes

Besides the versions folder and the launcher, Anthropic's installer and `claude install` write `~/.claude.json` (the install method, `autoUpdates` and first-start records) with a backup under `~/.claude/backups/`, and create `~/.claude/downloads/` (the download, removed after the install), `~/.claude/sessions/`, `~/.cache/claude/staging/` and `~/.local/state/claude/locks/`. They write no shell startup file: when `~/.local/bin` isn't on the `PATH`, `claude install` only prints the line to add. Nothing logs in; run `claude auth login` yourself.

Removing the package from `office.ts` and syncing removes the hook, the task, the job, the variable and the office's launcher (remove its line from `mise.toml` too); the installed Claude Code, its versions and its login stay with the machine.
