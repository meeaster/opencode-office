# opencode

This required built-in package is how other packages reach OpenCode. It owns three registries, which packages add to in their `setup` with handles from `@office/opencode`:

| Registry | Adds | What office does with it |
|---|---|---|
| `opencode.plugins` | `{ directory }`, one per package: the package's server plugin folder | `office sync` delivers it to the office root's `.opencode/plugins/<name>` |
| `opencode.panels` | `{ file }`, one per package: a built `.cjs` desktop panel bundle | `office sync` installs it on the desktop app's machine |
| `opencode.config` | `{ key, value }` or `{ key, path }`: an OpenCode config value at a dotted path, such as `worktree.directory`; `path` is relative to the office root and sync makes it absolute; each key once in the office | `office sync` merges the entries into `<state>/data/opencode/config.json`, which the managed server receives in `OPENCODE_CONFIG_CONTENT` |

```ts
import { Effect } from "effect";
import { opencode } from "@office/opencode";
import { Package } from "@office/sdk";

export default Package.define({
  setup: ctx => Effect.gen(function* () {
    yield* opencode.plugins.add(ctx, { directory: "plugin" });
    yield* opencode.config.add(ctx, { key: "share", value: "disabled" });
  }),
});
```

A package that adds to them lists `@office/opencode` in its `package.json`'s `office.dependencies`.

## Config entries

- Two packages setting one key, or keys where one lies inside the other, fail `office sync`, naming both.
- The owner's own `.opencode/opencode.jsonc` or `.opencode/opencode.json` wins: an entry for a key it sets is left out, and `office check` warns, naming the key, the package and the file. It wins `experimental` whole: OpenCode reads that block from the highest-priority document that sets it, and the merged document ranks above the owner's files, so an `experimental.<key>` entry is left out whenever the owner's file sets `experimental`. An entry the owner's file sets to the same value is left out without a warning.
- The merged document also ranks above the user's global config, so a package's `experimental` entry replaces a global `experimental` block on the managed server.
- The merged document is part of the managed server's plan. A change shows as a pending restart; `office up --upgrade` or `office setup` restarts the server with it. With no entries, no document is written and the server gets no `OPENCODE_CONFIG_CONTENT`.
- Only the managed server receives them. With `opencode.managed` off, `office check` warns that the entries reach no server.

See [Register a package's OpenCode assets](../../docs/opencode-authoring.md) for the plugin and panel contract and the details.
