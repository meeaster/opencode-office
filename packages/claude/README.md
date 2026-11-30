# claude

An `office` package: [Claude Code](https://code.claude.com/docs/en/setup)'s native launcher, `~/.local/bin/claude`, installed by Anthropic's own installer and, on a managed host, updated daily by Claude Code's own updater. An office that doesn't select it leaves Claude Code to the machine: whatever is installed stays as it is, and office neither installs nor updates it.

## Install

It is built into `office`. In `office.yaml`:

```yaml
packages:
  - name: claude
```

Run `office sync`, then `office up`, which installs it. The package has no settings.

## What it does

- **Installs** the launcher with `mise.installs.add`, as the `browser` package installs Browse. Sync writes `.office/mise/claude.toml` with a `postinstall` hook that runs `scripts/install.ts` while `~/.local/bin/claude` is missing, and a `claude:install` task that runs it on demand (`mise run claude:install`, to repair a broken install). The package requires Bun to run the script. The script downloads <https://claude.ai/install.sh> to a temporary file and runs it with `bash` and no target, so it installs the installer's default channel: the installer checks the binary against the release manifest and runs `claude install`, which keeps it in `~/.local/share/claude/versions/` and links the launcher to it. Office doesn't pin a version.
- **Updates** it with a daily job, `package.claude.update`, at 07:30 UTC on a managed host (`opencode.managed: true`). `scripts/update.sh` runs `~/.local/bin/claude update` from `/`, with only `HOME`, `LANG`, `LC_ALL`, `USER`, `LOGNAME`, `TMPDIR`, the XDG folders, `CI=1`, `DISABLE_AUTOUPDATER=1` and `PATH` with the launcher's folder first, so no provider key or proxy setting reaches the updater, even from a terminal's `office cron run package.claude.update`. Claude Code locks its own installs (`~/.local/state/claude/locks`), so the job takes no lock of office's. Reschedule or disable it in the `cron` package's settings, `overrides: { package.claude.update: { schedule: '15 9 * * *' } }` or `{ enabled: false }`, then `office up`.
- **Checks** the launcher. `office check` fails the package's line while `~/.local/bin/claude` is missing, and fails it too when the launcher is there but isn't the native one, a link into `${XDG_DATA_HOME:-~/.local/share}/claude/versions/` (`Claude Code needs its native ~/.local/bin/claude launcher for unattended updates`). The update job refuses such a launcher the same way, rather than update whatever `claude` is on the PATH. `scripts/launcher.sh` holds the rule both use.
- **Turns off Claude Code's background updates** in favour of the daily job: on a managed host its `host.env` sets `DISABLE_AUTOUPDATER=1` in the office's `env.sh`, which terminals that source it, the managed server and the packages' host services get. An office that doesn't select the package, or doesn't manage its server, doesn't set it.

## What the installer writes

Besides the versions folder and the launcher, Anthropic's installer and `claude install` write `~/.claude.json` (the install method, `autoUpdates` and first-start records) with a backup under `~/.claude/backups/`, and create `~/.claude/downloads/` (the download, removed after the install), `~/.claude/sessions/`, `~/.cache/claude/staging/` and `~/.local/state/claude/locks/`. They write no shell startup file: when `~/.local/bin` isn't on the `PATH`, `claude install` only prints the line to add. Nothing logs in; run `claude auth login` yourself.

Removing the package from `office.yaml` and syncing removes the hook, the task, the job and the variable; the installed Claude Code, its versions and its login stay with the machine.
