# opencode

To opt in, yield `Office.Standard()` or select OpenCode and its dependencies individually. With Seeds selected, sync seeds the editable `.opencode/opencode.jsonc`. Local plugin sources are not typechecked until you add the [plugin authoring configuration](../../docs/opencode-authoring.md). Sync still bundles registered plugins, and `office check` checks their delivery; neither runs the TypeScript compiler.

Before removing OpenCode from `office.ts`, stop the server with `office down`, then run `office opencode withdraw` while it is still selected. It removes the office’s receipted plugin bundles, retained generations, panel installations and plugin Git exclusions. A changed delivery is reported for you to resolve. Panels are shared on the desktop machine: the last office to sync wins. Sync does not automatically remove panels that are no longer declared.

Pairing, session instructions, measured context probes and runtime checks read the password from the native OpenCode service registration under `$XDG_STATE_HOME/opencode/service.json` (default `~/.local/state/opencode/service.json`). The registered URL must match the server configured for this office. For a custom build, set `OPENCODE_CHANNEL` to its build channel to use its channel-specific registration file.

Even without a server, selecting OpenCode contributes `~/.opencode/bin` and `OPENCODE_DISABLE_AUTOUPDATE=1` to the host environment. Applying these to terminals through `env.sh` requires machine consent.

With a configured server this package requires Cron and Systemd and, through its systemd integration (`systemd.ts`), registers `office-<name>-pkg-opencode.server.service`; the unit's config lives in this package's machine data. After machine consent, up starts it and verifies its PID and configured origin against the registration and authenticated API. Down (the systemd package's down hook) stops and removes the unit; apply pending launch changes from an outside terminal with `office up --upgrade`.

For an encrypted server environment, both `office up` and the unit use `~/.config/sops/age/keys.txt`. If your shell selects another identity, `up` refuses before starting the server. Commands in `server.env_commands` run in the unit’s environment and do not inherit the caller’s `GH_CONFIG_DIR` or `TMPDIR`.

### Automatic takeover

If the TUI or Desktop started a native service while the unit was down, `office up` checks its registration, configured address and authenticated `/api/info` PID. It also checks the process’s Linux cgroup. An unknown listener, an unverifiable registration or a process owned by another systemd service blocks startup. Stop that listener through its supervisor before trying again.

The unit repeats these checks at startup, including on a direct `systemctl --user start`. It runs `opencode service stop` for the verified unmanaged PID just before launching the managed server. This interrupts clients and does not preserve terminals. If a reconnecting client starts another service first, systemd retries even when OpenCode exits successfully, with a limit of three starts in 30 seconds. If the limit is reached, close the reconnecting client and retry `office up` after 30 seconds.

### Runtime checks

In `office check`, the outside-the-office inventory counts as one passed check; each shadowed skill or plugin gets its own warning.

Its server plugin offers `opencode-plugin` for building and verifying plugins and desktop panels, and `opencode-sessions` for searching conversation history.

In an office, the `explore` subagent can discover tools with Code Mode `search` and research external services through MCP. The plugin refreshes server permissions on each prompt, so adding or removing a server needs no separate agent configuration. Explicit OpenCode permission rules still take precedence. Read-only use is an instruction to the agent, not a technical restriction on what a server can do.

In office folders, the plugin hides `~/.claude/skills/synced` by default and keeps other Claude skills available. Configure `ignore_claude_synced_skills` and `ignore_skill_folders` under `opencode` in `Office.Standard`. For example, `yield* Office.Standard({ opencode: { ignore_skill_folders: ["~/.agents/skills/unwanted"] } })` excludes an additional folder. Run `office sync`, then `office check --verbose` to see the applied exclusions.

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

Use an optional `opencode` integration for contributions that only apply when OpenCode is selected; otherwise declare `requires: ["opencode"]`. OpenCode builds plugins and checks destination ownership before sync switches package files. After the ordinary sync hooks it publishes the bundles, retains their matching assets and settings, and installs the registered panels. Without OpenCode, sync and check leave these outputs alone.

## Executor app

The optional [OpenCode app](executor-app/) lets Executor start a session, check its status or wait for a reply. It is off by default. In `office.ts`, set `executor_app: true` alongside your existing server and select Executor:

```ts
yield* Office.Standard({ opencode: { server: { url: "http://127.0.0.1:49374" }, executor_app: true } });
yield* Office.Executor();
```

If an older starter gave you `executor-apps/opencode/`, that copy is yours. Keep the setting off to maintain it yourself. To switch to the packaged app, review any local changes and remove the local folder before syncing. Both sources claim the slug `opencode`, so sync refuses the duplicate and names both paths.

Run `office sync`, then `office up`. Whenever a server is configured and Executor is selected, OpenCode supplies the server address, credential host and office directory for authored apps with an `office.ts`, including root `executor-apps/`. These apps can reuse a linked OpenCode account for the same host even with `executor_app: false`. Follow the link Executor prints to connect the OpenCode account if one isn't already linked for that host.

## Install and daily upgrade

- **Installs** OpenCode's native launcher, `~/.opencode/bin/opencode`, with `mise.installs.add`. Sync writes `.office/mise/opencode.toml` with a `postinstall` hook that runs `scripts/install.ts` while the launcher is missing, and an `opencode:install` task that runs it on demand (`mise run opencode:install`). The package requires Bun to run the script. It downloads <https://opencode.ai/v2/install> to a temporary file and runs it with `bash` and `--no-modify-path`, so no shell startup file changes. Office doesn't pin a version.
- **Upgrade.** Run `office opencode upgrade` manually, or, with a server configured, use the daily timer: `package.opencode.upgrade` runs at 07:30 UTC. Both use `applied command opencode upgrade`, which reaches the running server through `applied.use(runningUnit, "server")`, lock beside the native launcher, verify the systemd PID against the native registration and authenticated API, and run the updater through the verified Socket Firewall. Missing or disabled screening refuses the update. A stopped or unconfigured server leaves the binary untouched.
- **Activation.** `server.after_upgrade` takes `"hold"` (default) or `"restart"`. With `"hold"`, the old process stays up and `office check` reports the pending definition change. Activate it from an outside terminal with `office up --upgrade` after the updater finishes; that command does not take the upgrade lock. With `"restart"`, a newer binary replaces only the verified running server and the command confirms its PID and version. An older installed release is refused. An unrelated pending change prevents automatic activation. With `"restart"`, invoking the upgrade inside the server’s own cgroup is refused before the updater installs anything.
- **Terminals.** OpenCode never self-updates in terminals that source the office’s `env.sh`. With a running managed server, the daily job keeps the binary current through the screened upgrade command. Without a configured server, nothing upgrades it automatically: run `opencode upgrade` yourself. This explicit command works with `OPENCODE_DISABLE_AUTOUPDATE=1` set.

## Desktop app on Windows

For an office in WSL, `windows_desktop: true` installs OpenCode's desktop app for the Windows user:

```ts
yield* Office.Standard({ opencode: { windows_desktop: true } });
```

- `office up` asks Windows whether the app is installed (its uninstall entry for the current user). While it is missing, `scripts/windows-desktop.sh` has PowerShell download OpenCode's own installer from <https://opencode.ai/update/api/latest/desktop/opencode> to a temporary Windows folder, require a valid Authenticode signature from Anomaly Innovations, run it silently for the current user and delete the download. It needs no administrator rights and doesn't start the app.
- An installed app is left alone: it updates itself, so Office doesn't pin or upgrade a version.
- `office check` warns while the app is missing. `office up` fails, in one line, when this isn't WSL with Windows interop and `/mnt/c`, or the download, signature or installer fails.
- This is the Electron app on OpenCode's `latest` channel. Unset or `false` never asks Windows anything. Connecting the app to the office's server and uninstalling are left to the owner.
## Config entries

- Two packages setting one key, or keys where one lies inside the other, fail `office sync`, naming both.
- The owner's own `.opencode/opencode.jsonc` or `.opencode/opencode.json` wins: an entry for a key it sets is left out, and `office check` warns, naming the key, the package and the file. It wins `experimental` whole: OpenCode reads that block from the highest-priority document that sets it, and the merged document ranks above the owner's files, so an `experimental.<key>` entry is left out whenever the owner's file sets `experimental`. An entry the owner's file sets to the same value is left out without a warning.
- The merged document also ranks above the user's global config, so a package's `experimental` entry replaces a global `experimental` block on the managed server.
- The merged document is part of the managed server's plan. A change shows as a pending restart; `office up --upgrade` from an outside terminal restarts the server with it. With no entries, no document is written and the server gets no `OPENCODE_CONFIG_CONTENT`.
- Only the office's managed server receives them. An office without a configured `opencode.server` has none.

See [Register a package's OpenCode assets](../../docs/opencode-authoring.md) for the plugin and panel contract and the details.

## Context diagnostics

`office opencode context` asks the office's running OpenCode server what fills a session's context and which package put each part there. It never sends a generation request. It reaches the server with OpenCode's own `opencode api`, so OpenCode discovers the server and signs in; office never reads the server password. With no running server it stops and says so rather than starting one.

```sh
office opencode context [--dir <folder>] [--model <provider/model[#variant]>] [options]
office opencode context --session <id> [options]

options: [--package <id>] [--verbose] [--json] [--show system|tools|first-turn]
```

- **Fresh estimate** (default): for the caller's folder, or `--dir`, and the folder's default model, or `--model`. It creates one session titled `office opencode context estimate`, admits a fixed prompt with `resume: false` so no model runs, reads OpenCode's context usage, checks that the session shows no model activity, and deletes exactly that session, also after a failure or interruption. A session it cannot delete is named in the error. It reports OpenCode's estimate of the initial context by lifecycle (discovery listings, plugin instructions, tool definitions, model and environment, AGENTS.md) and by owner, the built-in, local, global and unknown shares, and how many skills and Code Mode tool schemas are advertised. The user message is excluded, and hooks that run only on a real request can change the result. Only `office opencode context probe --model` measures with real requests.
- **Session** (`--session <id>`): read-only. It reads the session's measured steps (latest prompt against the window and compaction trigger, first and last step, cumulative prompt, uncached input, cache reads and writes), growth by each step's primary source, history categories, and the skill listing apart from skill bodies loaded into history. Without steps there are no measured values. OpenCode 2.5.1 reports at most a session's last 200 steps: beyond that, the first step shown is the first reported one and growth starts there, while cache totals still cover every step of the period. The initial estimate is the system and tool sections alone; history per category is OpenCode's complete bucket total less that category's share of the initial context, never a sum of the bucket's listed items, which are only its largest few. System sections and tools are rebuilt with today's definitions and the session's stored instruction entries: a reconstruction, labelled as such, with drift between stored and current entries listed.
- `--package <id>` shows one package's contributions: kind, name, evidence, characters and estimated tokens, its plugin, registered and advertised skills, on-demand skill bodies, and its MCP servers with visible against available tool schemas. A package with nothing observed says so; an ID that isn't one of the office's packages is an error. Tools that only exist in the hidden Code Mode inventory are never charged.
- `--verbose` adds every owner, the largest contributions, the inventory, provenance (including the probe's sizes before and after prompt hooks) and limitations. `--json` prints one document with the same numbers: `estimate` and, for a session, `measurements`, `inventory`, `instructions`, `provenance`, `limitations` and `contributions`.
- `--show system|tools|first-turn` is the only way to see text. It prints the selected contributions with their text in OpenCode's order; with `--package`, only that package's spans. `first-turn` needs `--session`: it shows the original submitted message (attached skill text, typed text and attachments, whose bytes are never shown) and the user-role additions OpenCode made before the first reply, marked as such. After compaction, if the stored history no longer starts with the first submitted message, it says the first turn is unavailable. It reads at most the first 200 stored messages: a turn that continues past them is `partial`, and a submitted message beyond them is reported as not read rather than missing.

Each contribution has an `id` that names one occurrence in one snapshot: its position and a fingerprint of what it holds, unchanged by ranking or filters. Ownership is **confirmed** by a delivered path (a skill file in a package's delivered folder, a plugin loaded from `.opencode/plugins/<package>`) or a package's `mcp.<name>` config entry, **inferred** from a name match or from the only plugin bundle that names a server, entry or tool, and otherwise **unknown**. Token counts come from OpenCode's estimate, divided within a section by character share; what the sections don't explain is shown as unassigned.

With Desktop selected, the same engine answers four read-only routes over Desktop's verified connection to the office's server. They return `Cache-Control: no-store` JSON and accept only GET without a query.

| GET | Result |
|---|---|
| `/api/opencode/context/sessions` | `{ sessions: [{ id, label, location, model?, active, updated? }], limit }`: up to 50 root sessions in the office's folder, newest first, active or not. Labels are the location and time, never the title. |
| `/api/opencode/context/:session` | The session summary, as in `--json` without `contributions`, plus `firstTurn: { state, reason? }`, where `state` is `available`, `partial`, `unavailable` or `empty`. |
| `/api/opencode/context/:session/sections` | `{ sessionID, system, firstTurn: { state, reason?, contributions }, tools }`: contribution metadata in order, with owner, confidence, evidence, origin (`current`, `reconstructed` or `stored`), size, text availability and related IDs (an advertised skill and its attached body). No text. |
| `/api/opencode/context/:session/sections/:id` | `{ sessionID, contribution, availability, text }`: one contribution's own text, `null` when unavailable. |

Errors are `{ error }`: 400 for a malformed session or contribution ID, 404 for a session outside the office (answered as missing) or an unknown contribution, 409 when the contribution's place now holds something else (reload the sections), 502 when OpenCode fails a read, and 503 when the server isn't verified for this office. Desktop has no access to the office's registries, so a server registered by a package's config entry is attributed there from plugin code (inferred) or not at all, where the CLI confirms it.
## Office Desktop · OpenCode

Select Desktop to see **Now & next**, **Automations**, **Server** and **Context**. The page is read-only. With no configured `opencode.server`, it reports that this office has no managed server.

- **Now & next** plots each active timer’s next reported slot in the snapshot’s UTC hour. Nearby labels combine; open the list for individual times. Times are never advanced locally. Event watches appear separately. **Running now** counts each root session once and previews up to three by title and directory.
- **Automations** lists the OpenCode automations visible across this server’s projects, separate from Office Cron. Switch between active and paused or done. Select a row to see its expression, zone, next due time, action type, last outcome, last run and count. Active is a lifecycle state; Running requires an explicit signal. Fired means triggered, not completed. Outcomes can change without another run.
- **Server** compares the office’s systemd user unit with the registered process and the authenticated API. Check details shows the observations behind that comparison. Installed is read only when the running executable identifies the native launcher. Matching versions say nothing about whether a newer release exists. **Active sessions** lists root sessions by title. A root stays active while its agent, any nested subagent or a background shell command anywhere in the session tree is running. A session leaving the active set has an unknown outcome.

- **Context** opens the newest listed root session. Choose another by folder and UTC time. Compare the latest measured prompt with the window, growth and cache totals, then inspect the initial estimate by content and owner. Select an owner to narrow system instructions and tool definitions, or **Inspect prompt** to browse all owners. **First user turn** shows stored parts in order, including submitted text and any added instructions. A linked skill listing opens its stored body. Only the selected part’s text is requested. Find searches that part; Enter and Shift+Enter move between matches. **Refresh** closes the inspector and rereads the session list and selected summary. No model request is made.

The authenticated Desktop routes are `GET /api/opencode/snapshot` and `GET /api/opencode/activity`, and the read-only context routes in [Context diagnostics](#context-diagnostics). The WSL handler checks the configured loopback origin against OpenCode’s existing registration and the unit PID before using the registered credential. It refuses redirects and rechecks process identity after reading activity. Credentials, prompts, commands, code, child session titles, event payloads and outputs stay out of the snapshot and activity responses. Paths outside the office use a neutral label.

A shared OpenCode stream listens for session status, execution, background job and title changes. Only a visible page reads activity on those signals. A stream reconnect requests a fresh snapshot. Use **Refresh** for automation changes, service changes or unavailable events. The hour strip, due dates and automation states refer to the last automation snapshot, even if session activity updates after midnight. The page does not poll while idle.

A failed check hides unverified work; a missing or denied endpoint is distinct from an empty result. Oversized responses and lists over 512 active sessions or 1,024 visible automations show an explicit error instead of a partial list.
