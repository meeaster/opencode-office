---
name: opencode-plugin
description: Build, debug or verify an OpenCode plugin or desktop app panel, including server hooks and Rune session controls; what it registers (skills, MCP servers, commands, RPC), a plugin that doesn't load, a panel that doesn't show or reload, and proving a panel renders.
---

# OpenCode plugins and panels

For a server extension use `plugin/`. For a desktop panel or session control start with [Rune](#rune-desktop-plugins-opencode-263). The [server plugin docs](https://opencode.ai/v2/docs/build/plugins) cover the server API.

When the docs run out, read the OpenCode source ([anomalyco/opencode](https://github.com/anomalyco/opencode)) at the tag of the version the plugin runs on. For a managed server, `office check --wait` reports its version; for a local CLI use `opencode --version`.

| Question | Start at |
|---|---|
| The docs pages at that version | `services/site/src/docs/content/build/plugins/` |
| What a context method or hook really does | `packages/plugin/src/effect/` (the context's types), `packages/core/src/plugin/host.ts` (what each method does) |
| When a hook fires, when a transform runs | `packages/core/src/plugin/hooks.ts`, `packages/core/src/session/model-request.ts`, `packages/core/src/state.ts` |
| How a plugin is found, loaded and watched | `packages/core/src/plugin/module.ts` |

## Server plugins

Enable `office.opencode.enable` and declare `office.opencode.bundles.<name>` where the plugin runs. Core code comes from `packages/<name>`; for a local module set `origin = "local"; source = ./server;` with `server/plugin/index.ts`. The bundle's `id` defaults to `<name>` and must match the exported `plugin.id`. OpenCode receives `office.core.<id>` for core, `office.<office-name>.<id>` for local and the unchanged ID for external. Use `<name>` for settings and asset lookups.

- **Loading.** `nix/lib/plugin.nix` bundles `plugin/index.ts` offline with Bun. `nix/modules/opencode/delivery.nix` builds the plan. Activate the Home Manager generation to write `settings.json`, `server.js` and linked assets under `<stateDir>/applied/<generation>/<name>/`. With `office.opencode.projectConfig = true`, OpenCode watches the generated config and reloads in place. By default a managed server pins its approved config. Check `office status`; adopt held changes with `office up --upgrade` from outside the server.
- **Assets and dependencies.** `assets` defaults to `[ "skills" ]` when that directory exists. An explicit list replaces the default, so include `"skills"` alongside other assets you need. For local or external bundles, `dependencies` takes a resolved `node_modules` tree without `@office/core`.
- **Private settings.** Keep non-secret overrides in `<workspace>/office.local.json` (mode 600, keyed by bundle name) outside the flake. Increment `office.opencode.overlayRevision` on each edit.
- **Imports.** Use the package's own files, `@office/core/sdk/applied-settings` and other collection exports, Node and Bun built-ins, and the host's `effect` and `@opencode/plugin` including subpaths. Keep definition modules out of the plugin.
- **Package assets and settings.** Import `officeRootOf`, `packageFolderOf` and `readAppliedSettingsAs` from `@office/core/sdk/applied-settings`. Find the office with `yield* Effect.orDie(officeRootOf(import.meta.dirname))`. Resolve package-relative files under `yield* Effect.orDie(packageFolderOf(import.meta.dirname, "<name>"))`. Read settings once with `yield* readAppliedSettingsAs(office, name, Settings)` and the plugin's own `Schema.Struct`. In a delivered plugin these readers use the same retained delivery; a settings watch emits only the initial read. Keep live owner content, credentials and tool lookups separate. Standalone scripts without a plugin binding can watch the global applied snapshot.
- **What it registers.** A plugin is `export default Plugin.define({ id, effect: ctx => Effect.gen(function* () { … }) })` from `@opencode/plugin/effect`. Every context method returns an Effect to `yield*`, and every registration belongs to the plugin's `Scope`, which OpenCode closes when it unloads the plugin: fork long-lived work into it and acquire with `Effect.acquireRelease`, never return a stop function.
  - skills: `ctx.skill.transform((editor) => editor.add({ id, name, description, path, content }))`, with `path` the absolute `SKILL.md` so its references resolve;
  - MCP servers: `ctx.mcp.transform((editor) => editor.set(name, config))`;
  - commands: `ctx.command.transform((editor) => editor.add({ name, description, execute }))`, `execute` returning an Effect;
  - tools: `ctx.tool.transform((editor) => editor.add({ name, description, input, execute }))`, `input` a JSON Schema or an Effect Schema and `execute` an Effect failing with `Tool.Error`;
  - session text: `ctx.session.hook("prompt", ({ sessionID }) => ctx.session.instructions.entry.put({ sessionID, key, value }))`, an instruction entry every provider gets;
  - RPC for a panel: `ctx.rpc.register(Definition, handlers)`, handlers returning Effects, whose result emits the definition's events.

## Rune desktop plugins (OpenCode 2.6.3)

Start with `packages/warming/rune/` in the Office collection. Check the **desktop** version separately from the server. The example targets OpenCode 2.6.3 with plugin contract `1.21`. In matching OpenCode source see `packages/desktop/crates/opencode-plugin-spec/docs/writing-a-plugin.md`, `packages/desktop/plugins/opencode.d.ts` and the built-in plugins. Rune loads CommonJS Psychoscript source directly.

Ship a directory with `plugin.toml`, `init.js` and any local modules or `icons/*.svg`. For example, a session status control that will call the server:

```toml
id = "office-status"
name = "Office Status"
version = "1.0.0"
contract = "1.21"
description = "Show status for the active session."
capabilities = ["server-write"]
```

```js
const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

module.exports = plugin.defineWindow(ctx => {
  const Sessions = ctx.GetService("Sessions");
  ctx.AddSlot({
    id: "status", at: "session.header", order: 11,
    render(view, props) {
      const session = Sessions.Routed();
      if (!props.active || !session || session.id !== props.sessionId) return null;
      return ui.text(session.id);
    },
  });
});
```

For a standalone panel use `ctx.AddPanel({ id: "main", title: "Status", description: "Session status", icon: "code", render: view => ui.col({}, [ui.text("Ready")]) })` inside `defineWindow`. Return declarative `@opencode/ui` nodes. Bind actions with `view.Handler`, schedule asynchronous work with `task.defer` or `task.spawn`, and invalidate `view.Memo` with a `ctx.CreateSignal()` version after state changes.

Register the RPC with `ctx.rpc.register` in the server plugin. In the window get `const Server = ctx.GetService("Server")`. Warming reads status with `const r = await Server.RpcAsync("office.warming", "status", { sessionID: session.id }, { server: session.serverId, directory: session.directory })`. Check `r.ok` before reading `r.json.output`; surface errors and discard stale responses after navigation. Filter `Server.OnEvent("rpc.office.warming.changed")` by server, directory and session. Rune requires `server-write` for **every RPC**, even a status read. Omit it for a display-only control with no such calls.

### Delivery

- **Native Office:** enable `office.opencode.enable`, set `office.opencode.desktopPlugins.status = ./rune;` (ID `office-status`) and select the server bundle separately where it runs. Home Manager copies the generation's plugins into `$XDG_DATA_HOME/rune-opencode.stable/plugins/` and, with `office.windows.enable` under WSL, `%APPDATA%\rune-opencode.stable\plugins\`. Set `office.windows.appData` to the mounted Roaming directory if interop is unavailable. Reactivate to retry.
- **Approval:** Have the owner review and approve the requested capabilities in Rune, then check Settings → Extensions → Plugins. Recheck approval after updates.

## Server gotchas

- **A transform that throws disables the plugin, and a hook can't fail.** Catch every failure, log it with `Effect.logError` and keep serving the last good value. A plugin's log lines go to OpenCode's log file (`~/.local/share/opencode/log/opencode.log` for a host server), not to its standard error or the journal.
- **A transform runs synchronously and the plugin has no platform services.** OpenCode calls a transform's callback inside a read of its list, so read files there with `Effect.runSyncWith(yield* Effect.context<never>())`, taken in the plugin's effect, which keeps its logs on OpenCode's logger. `FileSystem` and `ChildProcess` aren't provided: use `node:fs` and `node:child_process` inside small named Effects with a tagged error, and decode what they read with Schema.
- **Omit absent optional fields.** Registries reject a contribution (skill, agent, command, tool) with a key present as `undefined`, and one rejection can abort the whole plugin reload; the symptom shows elsewhere, such as the model list timing out.
- **One instance per location.** Each open folder gets its own plugin instance, so an RPC registration or watcher in `effect` exists once per location, and every instance's RPC event reaches every subscriber. Filter received events on `event.location.directory`, and pass `{ location }` on calls.
- **A plugin's own work re-enters the event stream.** Sessions it creates and messages it sends arrive as events. Remember the IDs of sessions the plugin owns and skip them; a `parentID` check misses top-level ones.
- **It runs inside the `opencode` binary.** `process.execPath` is `opencode`, so start a script with `bun` or `node` by name.
- **Mirror prompt changes into `generate`.** When a `context` hook adds messages or system text, register the same handler for `generate` (and `compaction` when it matters), or `ctx.session.generate` calls miss the session's prompt cache. `session.generate` runs no tool loop. Its result includes text, tokens and cost; capture usage before removing a temporary session.

## Verify

A plugin is done when a fresh server lists it active and what it registers works when used. A panel is done when it has been seen rendering, with data from its RPC, and a source edit changes what is seen. Typechecks, a build and a listing prove none of that.

1. **Server part.** Check `/api/plugin` or run `office check --wait` for a managed server's loaded skills, active plugins and connected MCP servers. A previous bundle can have the same ID. Exercise the change: load the skill, run the command or call the RPC from the panel. Read OpenCode's log for the plugin's `Effect.logError` lines.
2. **Rune desktop.** Follow [headless Windows verification](references/headless-desktop.md). Report registration, rendering, RPC behavior and installed approval separately.
