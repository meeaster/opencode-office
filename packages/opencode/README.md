# opencode

`OpenCode` (selected by `Standard`) is how other packages reach OpenCode. It owns three registries, which packages add to in their `setup` with handles from `@office/core/opencode/handles`:

| Registry | Adds | What office does with it |
|---|---|---|
| `opencode.plugins` | `{ directory }`, one per package: the package's server plugin folder | `office sync` delivers it to the office root's `.opencode/plugins/<name>` |
| `opencode.panels` | `{ file }`, one per package: a built `.cjs` desktop panel bundle | `office sync` installs it on the desktop app's machine |
| `opencode.config` | `{ key, value }` or `{ key, path }`: an OpenCode config value at a dotted path, such as `worktree.directory`; `path` is relative to the office root and sync makes it absolute; each key once in the office | `office sync` merges the entries into `<state>/data/opencode/config.json`, which the managed server receives in `OPENCODE_CONFIG_CONTENT` |

```ts
import { Effect } from "effect";
import { opencode } from "@office/core/opencode/handles";
import { Package } from "@office/core/sdk";

export default Package.define({
  setup: ctx => Effect.gen(function* () {
    yield* opencode.plugins.add(ctx, { directory: "plugin" });
    yield* opencode.config.add(ctx, { key: "share", value: "disabled" });
  }),
});
```

A package that adds to them sets `requires: ["opencode"]` in `Package.declare`.

## Install and daily upgrade

- **Installs** OpenCode's native launcher, `~/.opencode/bin/opencode`, with `mise.installs.add`. Sync writes `.office/mise/opencode.toml` with a `postinstall` hook that runs `scripts/install.ts` while the launcher is missing, and an `opencode:install` task that runs it on demand (`mise run opencode:install`). The package requires Bun to run the script. It downloads <https://opencode.ai/v2/install> to a temporary file and runs it with `bash` and `--no-modify-path`, so no shell startup file changes. Office doesn't pin a version.
- **Upgrades** it with a daily job, `package.opencode.upgrade`, at 07:30 UTC: `scripts/upgrade.sh` uses the applied `host-opencode-upgrade` route, which upgrades the managed server through OpenCode's own updater and verifies it (see "Managed OpenCode" in the [README](../../README.md)). In an office without a configured `opencode.server` it prints that there is nothing to upgrade and exits 0. In `Standard`’s `cron` options set `overrides: { "package.opencode.upgrade": { schedule: "15 9 * * *" } }` or use `{ enabled: false }` for that job. Run `office sync` then `office up`.
- The launcher installation and upgrade job are separate from configuring a server.

## Config entries

- Two packages setting one key, or keys where one lies inside the other, fail `office sync`, naming both.
- The owner's own `.opencode/opencode.jsonc` or `.opencode/opencode.json` wins: an entry for a key it sets is left out, and `office check` warns, naming the key, the package and the file. It wins `experimental` whole: OpenCode reads that block from the highest-priority document that sets it, and the merged document ranks above the owner's files, so an `experimental.<key>` entry is left out whenever the owner's file sets `experimental`. An entry the owner's file sets to the same value is left out without a warning.
- The merged document also ranks above the user's global config, so a package's `experimental` entry replaces a global `experimental` block on the managed server.
- The merged document is part of the managed server's plan. A change shows as a pending restart; `office up --upgrade` or `office setup` restarts the server with it. With no entries, no document is written and the server gets no `OPENCODE_CONFIG_CONTENT`.
- Only the office's managed server receives them. An office without a configured `opencode.server` has none.

See [Register a package's OpenCode assets](../../docs/opencode-authoring.md) for the plugin and panel contract and the details.

## Office Desktop · OpenCode

Select Desktop to see **Now & next**, **Automations** and **Server**. The page is read-only. With no configured `opencode.server`, it reports that this office has no managed server.

- **Now & next** plots each active timer’s next reported slot in the snapshot’s UTC hour. Nearby labels combine; open the list for individual times. Times are never advanced locally. Event watches appear separately. **Running now** counts each root session once and previews up to three by title and directory.
- **Automations** lists the OpenCode automations visible across this server’s projects, separate from Office Cron. Switch between active and paused or done. Select a row to see its expression, zone, next due time, action type, last outcome, last run and count. Active is a lifecycle state; Running requires an explicit signal. Fired means triggered, not completed. Outcomes can change without another run.
- **Server** compares the office’s systemd user unit with the registered process and the authenticated API. Check details shows the observations behind that comparison. Installed is read only when the running executable identifies the native launcher. Matching versions say nothing about whether a newer release exists. **Active sessions** lists root sessions by title. A root stays active while its agent, any nested subagent or a background shell command anywhere in the session tree is running. A session leaving the active set has an unknown outcome.

The authenticated Desktop routes are `GET /api/opencode/snapshot` and `GET /api/opencode/activity`. The WSL handler checks the configured loopback origin against OpenCode’s existing registration and the unit PID before using the registered credential. It refuses redirects and rechecks process identity after reading activity. Credentials, prompts, commands, code, child session titles, event payloads and outputs stay out of the responses. Paths outside the office use a neutral label.

A shared OpenCode stream listens for session status, execution, background job and title changes. Only a visible page reads activity on those signals. A stream reconnect requests a fresh snapshot. Use **Refresh** for automation changes, service changes or unavailable events. The hour strip, due dates and automation states refer to the last automation snapshot, even if session activity updates after midnight. The page does not poll while idle.

A failed check hides unverified work; a missing or denied endpoint is distinct from an empty result. Oversized responses and lists over 512 active sessions or 1,024 visible automations show an explicit error instead of a partial list.
