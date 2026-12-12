# codex

An `office` package: [Codex](https://developers.openai.com/codex/cli/)'s standalone launcher, `~/.local/bin/codex`, installed by OpenAI's own installer and updated daily by Codex's own updater. An office that doesn't select it leaves Codex to the machine: whatever is installed stays as it is, and office neither installs nor updates it.

## Install

In `office.ts`, add `import { Codex } from "@office/core/codex"` at module scope. Inside the generator after `Standard`, add or edit this call:

```ts
yield* Codex();
```

Run `office sync`, then `office up`, which installs it. The package has no settings.

## What it does

- **Installs** the launcher with `mise.installs.add`, as the `browser` package installs Browse. Sync writes `.office/mise/codex.toml` with a `postinstall` hook that runs `scripts/install.ts` while `~/.local/bin/codex` is missing, and a `codex:install` task that runs it on demand (`mise run codex:install`, to repair a broken install). The package requires Bun to run the script. The script downloads <https://chatgpt.com/codex/install.sh> to a temporary file and runs it with `sh` and no `--release`, so it installs the latest release: the installer checks the release's package against its SHA-256 list, unpacks it into `~/.codex/packages/standalone/releases/`, points `~/.codex/packages/standalone/current` at it and links the launcher to `current`. The script sets `CODEX_NON_INTERACTIVE=1`, which answers the installer's questions (uninstall another Codex? start Codex now?) with no, and runs it with the install folder (`~/.local/bin`, or `CODEX_INSTALL_DIR` when you set it) first on `PATH` and without any other folder that holds a `codex` (see below). When `~/.local/bin` isn't on your own `PATH`, it says so after the install: add it in your shell's startup file yourself. Office doesn't pin a version.
- **Updates** it with a daily job, `package.codex.update`, at 07:30 UTC. While `~/.local/bin/codex` is missing it says so and exits 0. `scripts/update.sh` runs `~/.local/bin/codex update`, which runs the same installer, from `/`, with only `HOME`, `LANG`, `LC_ALL`, `USER`, `LOGNAME`, `TMPDIR`, the XDG folders, `CODEX_HOME`, `CI=1`, `CODEX_NON_INTERACTIVE=1` and `PATH` with the launcher's folder first, so no provider key or proxy setting reaches the updater, even from a terminal's `office cron run package.codex.update`. The installer holds its own lock (`~/.codex/packages/standalone/install.lock`), so the job takes no lock of office's. In `Standard`’s `cron` options set `overrides: { "package.codex.update": { schedule: "15 9 * * *" } }` or use `{ enabled: false }` for that job. Run `office sync` then `office up`.
- **Checks** the launcher. `office check` fails the package's line while `~/.local/bin/codex` is missing, and fails it too when the launcher is there but isn't the standalone one, a link to `bin/codex` (or, in older releases, `codex`) under `${CODEX_HOME:-~/.codex}/packages/standalone/current` (`Codex needs its standalone ~/.local/bin/codex launcher for unattended updates`). The update job refuses such a launcher the same way, rather than update whatever `codex` is on the PATH. `scripts/launcher.sh` holds the rule both use.

## What the installer writes

Besides the releases folder and the launcher, OpenAI's installer writes `auto-update-version`, `selection-history` and `install.lock` in `~/.codex/packages/standalone/`, prunes older releases there that nothing runs, and on macOS links `~/.local/bin/codex-code-mode-host` too. Nothing logs in; run `codex login` yourself.

**It never edits a shell startup file when office runs it.** On its own, the installer appends a block adding `~/.local/bin` to `PATH` to `~/.zshrc`, `~/.bashrc` or `~/.profile` (by `$SHELL`) unless its install folder is on `PATH` and the first `codex` on `PATH` is no other Codex, one installed by npm or Bun (a script starting `#!/usr/bin/env node`) or, on macOS, Homebrew; it has no switch for this. So `scripts/install.ts` runs it with the install folder first on `PATH` and leaves out every other folder that holds an executable `codex`: the installer's own checks find the folder on `PATH` and no other Codex, and write nothing. A tool the installer needs that lives only in a folder left out (curl, tar and the like, beside an npm Codex) fails the install instead. The update job runs `codex update` with the launcher's folder first on `PATH`, and the launcher is there by then, so the same checks pass for every update, whatever other Codex is elsewhere on `PATH`.

Removing the package from `office.ts` and syncing removes the hook, the task and the job; the installed Codex, its releases and its login stay with the machine.
