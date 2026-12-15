---
name: opencode-plugin
description: Build, debug or verify an OpenCode plugin or desktop app panel, such as a package's plugin/ or gui/; what it registers (skills, MCP servers, commands, RPC), a plugin that doesn't load, a panel that doesn't show or reload, and proving a panel renders.
---

# OpenCode plugins and panels

A package can register an OpenCode server plugin from `plugin/` and a desktop app panel built in `gui/`. Add `requires: ["opencode"]` to its `Package.declare` metadata. The [plugin docs](https://opencode.ai/v2/docs/build/plugins) and their [GUI page](https://opencode.ai/v2/docs/build/plugins/gui) are the API source; read the pages for the parts you build. This skill holds what they don't say: how an office wires a package in, behaviour learned from running plugins, and how to prove a panel works.

When the docs run out, read the OpenCode source ([anomalyco/opencode](https://github.com/anomalyco/opencode)) at the tag of the version the plugin runs on: what the office's running server reports (`office check` shows it), else `opencode --version`.

| Question | Start at |
|---|---|
| The docs pages at that version | `services/site/src/docs/content/build/plugins/` |
| What a context method or hook really does | `packages/plugin/src/effect/` (the context's types), `packages/core/src/plugin/host.ts` (what each method does) |
| When a hook fires, when a transform runs | `packages/core/src/plugin/hooks.ts`, `packages/core/src/session/model-request.ts`, `packages/core/src/state.ts` |
| How a plugin is found, loaded and watched | `packages/core/src/plugin/module.ts` |
| A GUI API's exact behaviour, and built-in panels to copy | `packages/plugin/src/gui/`, `packages/gui-plugins/` (its `README.md` is the authors' guide) |
| How the desktop app lists and reloads panels | `packages/desktop/src/main/plugin/host.ts` |

## How a package becomes a plugin

- **Loading.** `office sync` bundles each registered plugin, including local packages, into `.opencode/plugins/<name>/`. Run sync after changing plugin code, assets or settings. OpenCode loads the new entry on reload. A plugin already running can still hold its previous delivery.
- **Imports.** Use the package's own files, `@office/core/sdk/applied-settings` and other installed package exports, Node and Bun built-ins, and the host's `effect` and `@opencode/plugin` including subpaths. Keep definition modules out of the plugin.
- **Package assets and settings.** Import `officeRootOf`, `packageFolderOf` and `readAppliedSettingsAs` from `@office/core/sdk/applied-settings`. Find the office with `yield* Effect.orDie(officeRootOf(import.meta.dirname))`. Resolve package-relative files under `yield* Effect.orDie(packageFolderOf(import.meta.dirname, "<name>"))`. Read settings once with `yield* readAppliedSettingsAs(office, name, Settings)` and the plugin's own `Schema.Struct`. In a delivered plugin these readers use the same retained delivery; a settings watch emits only the initial read. Keep live owner content, credentials and tool lookups separate. Standalone scripts without a plugin binding can watch the global applied snapshot.
- **What it registers.** A plugin is `export default Plugin.define({ id, effect: ctx => Effect.gen(function* () { … }) })` from `@opencode/plugin/effect`. Every context method returns an Effect to `yield*`, and every registration belongs to the plugin's `Scope`, which OpenCode closes when it unloads the plugin: fork long-lived work into it and acquire with `Effect.acquireRelease`, never return a stop function.
  - skills: `ctx.skill.transform((editor) => editor.add({ id, name, description, path, content }))`, with `path` the absolute `SKILL.md` so its references resolve;
  - MCP servers: `ctx.mcp.transform((editor) => editor.set(name, config))`;
  - commands: `ctx.command.transform((editor) => editor.add({ name, description, execute }))`, `execute` returning an Effect;
  - tools: `ctx.tool.transform((editor) => editor.add({ name, description, input, execute }))`, `input` a JSON Schema or an Effect Schema and `execute` an Effect failing with `Tool.Error`;
  - session text: `ctx.session.hook("prompt", ({ sessionID }) => ctx.session.instructions.entry.put({ sessionID, key, value }))`, an instruction entry every provider gets;
  - RPC for a panel: `ctx.rpc.register(Definition, handlers)`, handlers returning Effects, whose result emits the definition's events.
- **The panel.** `gui/` holds `src/`, a `package.json` with the build's pinned dependencies (`@opencode/plugin` at the office's OpenCode version) and the committed bundle `gui/dist/gui-experimental.cjs`, typically built by Vite with `@opencode/plugin/gui/vite`. The package's `setup` registers the bundle with `opencode.panels.add(ctx, { file })` and the plugin folder with `opencode.plugins.add(ctx, { directory })`, from `@office/core/opencode/handles`: nothing is found by folder name. `office sync` on the host installs the registered bundle on the machine the desktop app runs on; `office opencode gui dev <name>` installs each build while the package's watch build runs.
- **One RPC definition for both halves.** Keep it in `plugin/rpc.ts`, importing nothing (its schemas are plain Standard Schema objects); the plugin registers it and the panel imports it as `../../plugin/rpc.ts`. The panel calls `props.session.server.client.rpc(Definition)`, the session's own server; `ctx.client` is the app's sidecar, where the package's plugin doesn't run.

## Gotchas

- **A transform that throws disables the plugin, and a hook can't fail.** Catch every failure, log it with `Effect.logError` and keep serving the last good value. A plugin's log lines go to OpenCode's log file (`~/.local/share/opencode/log/opencode.log` for a host server), not to its standard error or the journal.
- **A transform runs synchronously and the plugin has no platform services.** OpenCode calls a transform's callback inside a read of its list, so read files there with `Effect.runSyncWith(yield* Effect.context<never>())`, taken in the plugin's effect, which keeps its logs on OpenCode's logger. `FileSystem` and `ChildProcess` aren't provided: use `node:fs` and `node:child_process` inside small named Effects with a tagged error, and decode what they read with Schema.
- **Omit absent optional fields.** Registries reject a contribution (skill, agent, command, tool) with a key present as `undefined`, and one rejection can abort the whole plugin reload; the symptom shows elsewhere, such as the model list timing out.
- **One instance per location.** Each open folder gets its own plugin instance, so an RPC registration or watcher in `effect` exists once per location, and every instance's RPC event reaches every subscriber. Filter received events on `event.location.directory`, and pass `{ location }` on calls.
- **A plugin's own work re-enters the event stream.** Sessions it creates and messages it sends arrive as events. Remember the IDs of sessions the plugin owns and skip them; a `parentID` check misses top-level ones.
- **It runs inside the `opencode` binary.** `process.execPath` is `opencode`, so start a script with `bun` or `node` by name.
- **Mirror prompt changes into `generate`.** When a `context` hook adds messages or system text, register the same handler for `generate` (and `compaction` when it matters), or `ctx.session.generate` calls miss the session's prompt cache. `session.generate` runs no tool loop. Its result includes text, tokens and cost; capture usage before removing a temporary session.
- **Panel APIs are narrower than they look.** In 2.3.0 `ctx.ui.Markdown` takes only `text` and `class`. A rejected RPC call is not an `Error`: show its `message`, since `String(error)` prints `[object Object]`.
- **The sidecar ignores a symbolic-link bundle.** A panel folder whose `gui-experimental.cjs` is a link isn't listed at all; copy the file.
- **Verify the loaded delivery.** After sync check `/api/plugin` and exercise the new behavior. A running instance can still use the previous bundle. Read the server log if the new entry failed to load.

## Verify

A plugin is done when a fresh server lists it active and what it registers works when used. A panel is done when it has been seen rendering, with data from its RPC, and a rebuild changes what is seen. Typechecks, a build and a listing prove none of that.

1. **Server part.** `office check` shows, per folder, the package's plugin active and its skills. Use what it registers: load the skill, run the command, call the RPC from the panel. Read OpenCode's log for the plugin's `Effect.logError` lines.
2. **Panel, every change.** Run the headless Linux desktop app, isolated under `/tmp`, from WSL or inside a container: [references/headless-desktop.md](references/headless-desktop.md). It needs `agent-browser` on PATH (`command -v agent-browser`), which the office's `browser` package provides. Without it, stop at the sidecar's listing and report: "agent-browser isn't on PATH, so the panel wasn't seen rendering; the office needs the browser package (`yield* Browser()` in `office.ts`, then `office sync` and `mise install`)"; leave adding it to the user.
3. **Panel, before calling it done for a Windows user.** Check the installed copy in their Windows app: [references/windows-desktop.md](references/windows-desktop.md).

Report which checks ran and name the gap each leaves:

| Check | Proves | Leaves unproven |
|---|---|---|
| `office check`, a fresh server's `/api/plugin` | The plugin loads and registers its skills and servers | Anything the panel does |
| A sidecar's `/api/plugin` lists `office-<name>` with `gui` | That machine's app found the bundle | That it evaluates and renders |
| Headless Linux app (debug gate patched), rendered and reloaded | The bundle renders in the Linux app at the version `start` used (the office server's unless `--version` or an unreachable server chose another), its RPC answers from a sidecar of that version, a rebuild reloads it | That the shipped build behaves the same (the app isn't byte-identical to it), the user's Windows app, the copy `office sync` installed there, the user's own server (its environment), their real data |
| Windows app over CDP (beta builds only) | The user's actual setup | Nothing further for that machine |
| The user's own check of a stable Windows app | That the user saw it working in their setup | Anything they didn't look at or report |

A Linux run is never a Windows result: when the Windows check didn't run, say so and why.
