# Register a package's OpenCode assets

A package reaches OpenCode only through what its `setup` registers with the core `opencode` package: at most one **server plugin directory**, which OpenCode loads directly, at most one **desktop panel bundle**, and any **config entries** for the managed server (see "Set OpenCode config" below). A folder name alone registers nothing. Here is the Tracks consumer in a local office. Its `package.json` names the definition and declares `@office/opencode`, whose handles it imports:

```json
{
  "name": "@office/tracks",
  "description": "Tracks work in this office.",
  "private": true,
  "exports": {},
  "office": {
    "definition": "./office.ts",
    "dependencies": ["@office/opencode"]
  }
}
```

```ts
// office.ts
import { Effect } from "effect";
import { opencode } from "@office/opencode";
import { Package } from "@office/sdk";

export default Package.define({
  setup: ctx => Effect.gen(function* () {
    yield* opencode.plugins.add(ctx, { directory: "plugin" });
    yield* opencode.panels.add(ctx, { file: "gui/dist/gui-experimental.cjs" });
  }),
});
```

Each `add` is an Effect to `yield*`: one that isn't yielded registers nothing, and TypeScript doesn't say so; office fails the package's setup, naming it. A registration can depend on settings like any other entry `setup` adds:

```ts
setup: ctx => Effect.gen(function* () {
  if (ctx.settings.edition === "notes-only") return;
  yield* opencode.plugins.add(ctx, { directory: "extensions/server" });
  if (ctx.settings.edition === "desktop") yield* opencode.panels.add(ctx, { file: "dist/review.cjs" });
}),
```

`edition` here is an ordinary setting of the example package. On the next `office sync --packages`, `notes-only` withdraws the package's server plugin. Not registering a desktop panel stops copying and registering it; it **does not uninstall** a shared bundle or edit the machine's existing registration. For a managed package, sync updates the same real folder even when the registered server directory changes.

**What the plugin owns.** OpenCode discovers `.opencode/plugins/<name>` for every folder of the office. For a local package it is a relative link to the registered directory in `packages/<name>/`, whose imports resolve as in your editor. For a Git package, sync bundles each part OpenCode loads from the registered directory (`index` or `server`, `tui`, `rpc`) into one `<part>.js` with what it imports but what OpenCode supplies, and delivers those files alone: `@office/sdk/…` and another package's `@office/<name>/…` exports resolve through the published set's links, and a relative import may leave the registered directory as long as it stays in the package. Bundling runs none of the package's code (a macro import is refused). An import that resolves to nothing fails that package's delivery, naming the file and the import, and keeps its last delivery; `office check` names it too. A built-in package's plugin is the bundle the CLI's build made. No author builds or commits a bundle. Files beside the plugin aren't delivered with a Git package's bundle: read package assets from the package's folder, which `packageFolderOf(import.meta.dirname, "<name>")` from `@office/sdk/applied-settings` finds from the plugin's own folder, local or pulled alike: `packages/<name>/` for a local package, whose plugin is linked there, and the installed copy `.office/packages/<name>/` for any other. The plugin registers its own skills, tools, MCP servers, hooks and RPC. Use `skills.add` from `@office/skills` to offer a standalone skill the office can enable by ID.

**Contract.** Use relative paths from this package's directory: one existing directory for the server and one existing regular `.cjs` file for the panel. Absolute, traversal and redirected paths are refused, as are symlinks inside a copy source. Each registry's schema refuses a malformed path, and a second server directory or panel from the same package fails gathering before publication. A missing path fails delivery, naming the package. Sync owns plugin copies by [receipt](opencode-sources.md#who-owns-each-source) and recognizes local plugin links by their target. Sync never edits an OpenCode config for server plugins.

**Applied record.** Sync records what it applied in `.office/resolved/opencode-assets.json`: each package's relative paths, or an unavailable status, bound to its selection, settings and, for a pulled package, its source identity. It holds no functions or settings values and confers no ownership of links. `office opencode inspect` and `office gui dev <local-package>` read only this record, so neither runs package code; sync reads it to name a withdrawn package's panel. `office check` gathers every package, so it reports what they register now. `gui dev` watches the recorded bundle and refuses a package whose settings or source changed since the last sync; restart it after changing the registration. Each time it starts or the build writes, it checks the files themselves before copying: a bundle folder that leads outside the package through a link, or a bundle that isn't a regular file there, stops it, while a build removing its output is only waited out.

## Set OpenCode config

A package that needs an OpenCode config key set, such as `worktree.directory`, adds an entry to `opencode.config` in its `setup`, rather than asking the owner to edit `.opencode/opencode.jsonc`. `key` is a dotted path into [OpenCode's config](https://opencode.ai/docs/config/) and `value` any JSON value:

```ts
setup: ctx => Effect.gen(function* () {
  yield* opencode.config.add(ctx, { key: "share", value: "disabled" });
}),
```

A folder in the office is `path` instead of `value`: relative to the office root, without `.` or `..` parts, and made absolute when sync merges the entries, so the setting holds on every machine wherever the office lives. The `worktrees` package sets `{ key: "worktree.directory", path: "worktrees" }`.

Each key has one setter in the office: two packages adding the same key fail `office sync`, naming both, and so do two keys where one lies inside the other (`worktree` and `worktree.directory`). The opencode package's `sync` merges the entries into one JSON document for this machine, `<state>/data/opencode/config.json`, so a value may be an absolute path, and removes it when no entry is left. The managed server reads it at launch in `OPENCODE_CONFIG_CONTENT`, which OpenCode layers above the project's config files. The document is part of the managed server's plan: a change is pending like a changed unit or environment file, and `office up --upgrade` or `office setup`'s offer restarts the server with it (see "Managed OpenCode" in the README). With no entries the launch sets no variable.

**The owner's file wins.** When the office's own `.opencode/opencode.jsonc` or `.opencode/opencode.json` sets the key, or something beneath it, sync leaves the entry out and `office check` warns, naming the key, the package and the file: `opencode.config: worktree.directory from the worktrees package is left out: .opencode/opencode.jsonc sets it`. The owner's `experimental` block wins whole, as OpenCode reads it whole from the highest-priority document: an `experimental.<key>` entry is left out whenever that file sets `experimental`, and check says to add the key there. An entry the file sets to the same value is left out without a warning. Only the office's managed server receives the entries; an office without `opencode:` has none. It also warns when the written document is older than what the packages add now; run `office sync`.

## Write the plugin

A package's plugin is an ordinary OpenCode plugin on OpenCode's Effect API, [`@opencode/plugin/effect`](https://opencode.ai/v2/docs/build/plugins): its default export is `Plugin.define({ id, effect })`. It touches Office only through `@office/sdk/applied-settings`. Here is a local `notes` package's plugin, which offers the package's skill while its `enable_skill` setting is on:

```ts
// packages/notes/plugin/index.ts
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Option, Ref, Result, Schema, Stream } from "effect";
import { Plugin, Skill } from "@opencode/plugin/effect";
import { officeRootOf, watchAppliedSettingsAs } from "@office/sdk/applied-settings";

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
    const path = join(office, "packages/notes/skills/notes/SKILL.md");
    const enabled = yield* Ref.make(false);
    const last = yield* Ref.make(Option.none<Skill.Info>());
    const run = Effect.runSyncWith(yield* Effect.context<never>());

    yield* ctx.skill.transform(editor => {
      const skill = run(Effect.gen(function* () {
        if (!(yield* Ref.get(enabled))) return Option.none<Skill.Info>();
        yield* readSkill(path).pipe(
          Effect.flatMap(read => Ref.set(last, Option.some(read))),
          Effect.catch(error => Effect.logError(`notes plugin: keeping the last good skill: ${error.message}`)),
        );

        return yield* Ref.get(last);
      }));

      if (Option.isSome(skill)) editor.add(skill.value);
    });

    yield* watchAppliedSettingsAs(office, "notes", Settings).pipe(
      Stream.runForEach(Result.match({
        onFailure: error => Effect.logError(`notes plugin: keeping the last good settings: ${error.message}`),
        onSuccess: settings => Ref.set(enabled, settings.enable_skill).pipe(Effect.andThen(ctx.skill.reload())),
      })),
      Effect.catch(error => Effect.logError(`notes plugin: stopped following the settings: ${error.message}`)),
      Effect.forkScoped({ startImmediately: true }),
    );
  }),
});
```

OpenCode sets the rules this follows:

- **What it imports.** OpenCode supplies `effect` and `@opencode/plugin`, every subpath, at the versions it runs: import them, and a bundle leaves them out. Import `@office/sdk/applied-settings`, another package's exports and the package's own files directly; sync bundles them into a Git package's plugin. A library from npm doesn't resolve in a pulled copy, which has no `node_modules`: vendor it into the package's files.
- **Which Effect to check against.** A package definition runs with the Effect in the `office` executable. Its plugin runs with OpenCode’s, which can be a different version. Keep imports as `effect` or its public subpaths. For local development, keep the office root’s `effect` at the version `office check` reports. Typecheck plugin entries separately against the Effect pinned by your server’s `@opencode/plugin`, including any shared source in both checks. The CLI checkout’s `tsconfig.plugins.json` shows the paths to a separate development install (`test/plugin-host`); a local office can use its ordinary `@office` links instead of the checkout’s source mappings. In Bun tests, preload `ensurePluginRuntime()` from `@opencode/plugin/runtime` before importing the plugin or its host fakes.
- **Its lifetime.** OpenCode runs the effect when it loads the plugin and gives it a `Scope`, which it closes when it unloads the plugin. Every registration belongs to that scope; fork long-lived work into it and acquire what must be released with `Effect.acquireRelease`, never returning a stop function. Fork a watch with `Effect.forkScoped({ startImmediately: true })`: a plain `forkScoped` hasn't started when the effect returns, so it misses a change made right after the load.
- **No failures.** The effect's type allows no failure, and a hook or transform can't fail either: a transform that throws disables the plugin. Catch each failure, log it with `Effect.logError` and keep serving the last good value. Only a plugin that can't run at all, such as one with no office above its folder, dies (`Effect.orDie`), which OpenCode reports as a failed load.
- **No platform services.** OpenCode provides no `FileSystem` or `ChildProcessSpawner`, so read files with `node:fs` (and run processes with `node:child_process`) inside small named Effects with a tagged error, and decode what they read with Schema.
- **Synchronous transforms.** OpenCode calls a transform's callback synchronously, inside a read of its list. Run the callback's reads with `Effect.runSyncWith(yield* Effect.context<never>())`, taken in the plugin's effect, so their logs reach OpenCode's logger.
- **Its log.** `Effect.log` and `Effect.logError` lines go to OpenCode's log file (`~/.local/share/opencode/log/opencode.log` for a host server), not to its standard error or the journal.
- **Settings.** Decode the package's applied settings with the plugin's own `Schema.Struct`, which may name only the settings it reads: `readAppliedSettingsAs(office, name, Settings)` once, or `watchAppliedSettingsAs(office, name, Settings)` to follow syncs. The watch is a `Stream` whose first element is the read at its start and whose every element is a `Result`: a failure is a read or decode that went wrong, which doesn't end the watch.
- **Secrets.** A secret the office's owner provides comes from `readSecret(office, { package, name })` of `@office/secrets/applied`, never a plaintext file or the server's environment. It waits for SOPS, so a transform can't run it: read in the effect and again for each element of `watchSecret(office, package)`, keep the result in a `Ref`, and serve that from the transform (see "Declaring a provided secret" in the README).

The office's `opencode-plugin` skill holds what OpenCode's docs don't say, and how to verify a plugin in a running server.

From the CLI checkout, `./bin/test ./src/features/opencode/test/plugin.opencode-scope-registrations.e2e.test.ts` exercises conditional registration, failure retention, pinned repair, a dev watcher, machine registration and owner replacements through a compiled executable. The [native test](opencode-sources.md#reproduce-the-native-check) has its own opt-in launcher.
