# Register a package's OpenCode assets

To start OpenCode sessions from Executor, enable the [OpenCode Executor app](../packages/opencode/README.md#executor-app). Its [adapter](../packages/opencode/executor.ts) shows how to offer an app only when its provider is selected.

Start with [a local package](../README.md#author-a-local-package). Declare `requires: ["opencode"]` and use the provider's handles in `setup`. Each package can register one server plugin directory, one desktop panel bundle and multiple managed config entries. Folder names alone register nothing.

```ts
// packages/notes/declaration.ts
import { Effect, Schema } from "effect";
import { opencode } from "@office/core/opencode/handles";
import { Package } from "@office/core/sdk";

const definition = Package.define({
  settings: Schema.Struct({
    enable_skill: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  }),
  setup: ctx => Effect.gen(function* () {
    yield* opencode.plugins.add(ctx, { directory: "plugin" });
    // If the package ships a compiled panel, register its file too:
    // yield* opencode.panels.add(ctx, { file: "gui/dist/gui-experimental.cjs" });
  }),
});

export const Notes = Package.declare(import.meta.url, {
  id: "notes",
  description: "Offer the notes skill in OpenCode.",
  requires: ["opencode"],
}, definition);
```

Select `yield* Notes()` in `office.ts` (replace the earlier title example; this definition takes `enable_skill` instead). Add the plugin below and `packages/notes/skills/notes/SKILL.md` with a name and description in its front matter. Run `office typecheck`, `office plan` and `office sync --packages`. Use `office opencode inspect` to compare current registrations with disk and `office check` to check a running office.

**Conditional registrations.** A registration can depend on `ctx.settings`. If `setup` stops adding a plugin, sync withdraws its managed entry. If it stops registering a panel, sync stops delivering it; another office can still use the installed bundle and machine registration. Use package-relative paths to existing files and directories, with no traversal or symlinks. A panel must be a regular `.cjs` file.

**Delivery.** The selected OpenCode package bundles each registered plugin, including workspace plugins, into `.opencode/plugins/<id>/`. Its `prepareSync` hook builds from each contributor’s verified source directory. It stages the entrypoints and retains package assets and decoded settings together under `.office/runtime/plugins/<id>/<digest>/`. The bundle binds the SDK reader to the package ID and the normalized office-relative path of this generation. A changed delivery can coexist with a running plugin still using an earlier one. Run sync after editing source, assets or settings. OpenCode must load the replacement to use them. A bundle error during preparation stops publication; for a conflict at the destination, inspect the files and [ownership records](opencode-sources.md#who-owns-each-source).

**Server plugin IDs.** Use a short ID in `Plugin.define`. Sync prefixes that ID with `office.core.` for `@office/core` and `office.<office-name>.` for workspace packages. For example, a local `notes` plugin in an office named `studio` loads as `office.studio.notes`. Other Git collections keep their declared IDs. Delivery paths and settings use the package ID, and skills, commands and RPC definitions keep their own names. OpenCode scopes plugin storage by the full ID, so a changed prefix starts a fresh storage namespace.

To offer standalone skills selected independently of the plugin, use `skills.add` from `@office/core/skills/handles` and declare `requires: ["skills"]` in addition to other requirements. See [Standalone skills](../README.md#standalone-skills).

## Set OpenCode config

A package that needs an OpenCode config key set, such as `worktree.directory`, adds an entry to `opencode.config` in its `setup`, rather than asking the owner to edit `.opencode/opencode.jsonc`. `key` is a dotted path into [OpenCode's config](https://opencode.ai/docs/config/) and `value` any JSON value:

```ts
setup: ctx => Effect.gen(function* () {
  yield* opencode.config.add(ctx, { key: "share", value: "disabled" });
}),
```

A folder in the office is `path` instead of `value`: relative to the office root, without `.` or `..` parts, and made absolute when sync merges the entries, so the setting holds on every machine wherever the office lives. The `worktrees` package sets `{ key: "worktree.directory", path: "worktrees" }`.

Each key has one setter in the office: two packages adding the same key fail `office sync`, naming both, and so do two keys where one lies inside the other (`worktree` and `worktree.directory`). The opencode package's `sync` merges the entries into one JSON document for this machine, `<state>/data/opencode/config.json`, so a value may be an absolute path, and removes it when no entry is left. The managed server reads it at launch in `OPENCODE_CONFIG_CONTENT`, which OpenCode layers above the project's config files. The document is part of the managed server's plan: a change is pending like a changed unit or environment file, and `office up --upgrade` from an outside terminal restarts the package-owned unit with it (see "Managed OpenCode" in the README). With no entries the launch sets no variable.

**The owner's file wins.** When the office's own `.opencode/opencode.jsonc` or `.opencode/opencode.json` sets the key, or something beneath it, sync leaves the entry out and `office check` warns, naming the key, the package and the file: `opencode.config: worktree.directory from the worktrees package is left out: .opencode/opencode.jsonc sets it`. The owner's `experimental` block wins whole, as OpenCode reads it whole from the highest-priority document: an `experimental.<key>` entry is left out whenever that file sets `experimental`, and check says to add the key there. An entry the file sets to the same value is left out without a warning. Only the office's managed server receives the entries; an office without `opencode.server` has none. It also warns when the written document is older than what the packages add now; run `office sync`.

## Write the plugin

A package's plugin is an ordinary OpenCode plugin on OpenCode's Effect API, [`@opencode/plugin/effect`](https://opencode.ai/v2/docs/build/plugins): its default export is `Plugin.define({ id, effect })`. It reads its delivered files and settings through `@office/core/sdk/applied-settings`. Here is a local `notes` package's plugin, which offers the package's skill while its `enable_skill` setting is on:

```ts
// packages/notes/plugin/index.ts
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Option, Schema } from "effect";
import { Plugin, Skill } from "@opencode/plugin/effect";
import { officeRootOf, packageFolderOf, readAppliedSettingsAs } from "@office/core/sdk/applied-settings";

const Settings = Schema.Struct({ enable_skill: Schema.Boolean });

class SkillFileError extends Schema.TaggedError<SkillFileError>()("SkillFileError", { message: Schema.String }) {}

const readSkill = Effect.fn("notes.readSkill")(function* (path: string) {
  const content = yield* Effect.try({ try: () => readFileSync(path, "utf8"), catch: error => new SkillFileError({ message: `${path} can't be read: ${String(error)}` }) });

  return yield* Schema.decodeUnknownEffect(Skill.Info)({ id: "notes", name: "notes", description: "File a note in this office", path, content }).pipe(
    Effect.mapError(error => new SkillFileError({ message: error.message })),
  );
});

export default Plugin.define({
  id: "notes",
  effect: ctx => Effect.gen(function* () {
    const office = yield* Effect.orDie(officeRootOf(import.meta.dirname));
    const folder = yield* Effect.orDie(packageFolderOf(import.meta.dirname, "notes"));
    const settings = yield* Effect.orDie(readAppliedSettingsAs(office, "notes", Settings));
    if (!settings.enable_skill) return;

    const skill = yield* readSkill(join(folder, "skills/notes/SKILL.md")).pipe(
      Effect.tapError(error => Effect.logError(error.message)),
      Effect.option,
    );
    if (Option.isSome(skill)) {
      yield* ctx.skill.transform(editor => { editor.add(skill.value); });
    }
  }),
});
```

OpenCode sets the rules this follows:

- **Imports.** OpenCode supplies `effect` and `@opencode/plugin`, including subpaths. Sync bundles the plugin's own code and imports such as `@office/core/sdk/applied-settings`. Keep definition modules out of the plugin.
- **Two Effect versions.** The office program and definitions use the project's Effect. OpenCode loads plugins with its own version. For local plugins, copy the [compiler config](../packages/opencode/authoring/tsconfig.plugins.json) to the office root and the [host manifest](../packages/opencode/authoring/host/package.json) and `types.ts.example` to `test/plugin-host/package.json` and `test/plugin-host/types.ts`. Add `test/plugin-host` to `packages` in pnpm-workspace.yaml and the scoped override from the [collection workspace](../pnpm-workspace.yaml). Pin `@opencode/plugin` and its Redis peer in root devDependencies at the [collection versions](../package.json), run `office install --resolve`, and review the lock. `office typecheck` checks both programs, including shared files against each runtime. For Bun host tests, call `ensurePluginRuntime()` from `@opencode/plugin/runtime` before importing the plugin or host fakes.
- **Its lifetime.** OpenCode runs the effect when it loads the plugin and gives it a `Scope`, which it closes when it unloads the plugin. Every registration belongs to that scope; fork long-lived work into it and acquire what must be released with `Effect.acquireRelease`, never returning a stop function. Fork a watch with `Effect.forkScoped({ startImmediately: true })`: a plain `forkScoped` hasn't started when the effect returns, so it misses a change made right after the load.
- **No failures.** The effect's type allows no failure, and a hook or transform can't fail either: a transform that throws disables the plugin. Catch each failure, log it with `Effect.logError` and keep serving the last good value. Only a plugin that can't run at all, such as one with no office above its folder, dies (`Effect.orDie`), which OpenCode reports as a failed load.
- **No platform services.** OpenCode provides no `FileSystem` or `ChildProcessSpawner`, so read files with `node:fs` (and run processes with `node:child_process`) inside small named Effects with a tagged error, and decode what they read with Schema.
- **Synchronous transforms.** OpenCode calls a transform's callback synchronously, inside a read of its list. Run the callback's reads with `Effect.runSyncWith(yield* Effect.context<never>())`, taken in the plugin's effect, so their logs reach OpenCode's logger.
- **Its log.** `Effect.log` and `Effect.logError` lines go to OpenCode's log file (`~/.local/share/opencode/log/opencode.log` for a host server), not to its standard error or the journal.
- **Settings and assets.** Use the plugin’s own ID and schema with the SDK readers. In a bound plugin `watchAppliedSettingsAs` emits the initial result once, and `watchPackageFolder` emits nothing. Keep watches for live inputs, such as owner files and credentials.
- **Secrets.** A secret the office's owner provides comes from `readSecret(office, { package, name })` of `@office/core/secrets/applied`, never a plaintext file or the server's environment. (A package's services, not its plugin, get one declared `service: true` as a file; see "Declaring a provided secret" in the README.) It waits for SOPS, so a transform can't run it: read in the effect and again for each element of `watchSecret(office, package)`, keep the result in a `Ref`, and serve that from the transform (see "Declaring a provided secret" in the README).

The office's `opencode-plugin` skill holds what OpenCode's docs don't say, and how to verify a plugin in a running server.
