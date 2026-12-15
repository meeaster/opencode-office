# Which OpenCode config and plugins reach a folder of the office?

`office opencode inspect [folder]` gathers the installed project’s current declarations and shows **on-disk candidates**, without starting OpenCode. The folder defaults to the current directory. Even with `--office`, a relative folder is relative to where you ran the command. To inspect another project use `office --office /path/to/studio opencode inspect /path/to/studio/repos/builder`. This command evaluates the selection; use `office status` for recorded facts if the project is broken. To see what a session on the running server starts with, and which package put each part there, use [`office opencode context`](../packages/opencode/README.md#context-diagnostics).

```text
office.ts                                    # yield* Common() inside Office.define
packages/common/package.json                 # exports ./declaration.ts; root depends on this workspace
packages/common/declaration.ts               # registers opencode.plugins.add(ctx, { directory: "plugin" })
packages/common/plugin/index.js              # OpenCode server plugin
.opencode/plugins/common/index.js            # bundled workspace plugin
.opencode/plugins/office/index.js            # bundled plugin from @office/core
.opencode/plugins/mine/                      # the owner's own plugin, committed; sync never touches it
.opencode/opencode.jsonc                     # owner config shared by every folder of the office
repos/builder/.opencode/opencode.jsonc       # a working repository's own config, for it and its descendants
repos/builder/extensions/local/index.js      # explicitly configured by builder
repos/builder/.opencode/plugins/independent.js  # discovered by OpenCode in builder
repos/builder/sample/opencode.json           # owner config at a repository nested in builder
repos/sibling/                               # inherits common, not builder's sources
```

For example, in `repos/builder/.opencode/opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  // Relative to this file, not to the CLI's current directory.
  "plugins": [{ "package": "../extensions/local" }],
  "commands": { "scope-setting": { "description": "builder-override", "template": "Builder" } },
}
```

`repos/builder/extensions/local/index.js` can use the ordinary [OpenCode plugin API](https://opencode.ai/v2/docs/build/plugins):

```js
import { Effect } from "effect";
import { Plugin } from "@opencode/plugin/effect";

export default Plugin.define({
  id: "builder-command",
  effect: ctx => Effect.gen(function* () {
    yield* ctx.command.transform(editor => editor.add({
      name: "builder-command", description: "A command for builder",
      execute: () => Effect.log("builder-command ran"), // your command here
    }));
  }),
});
```

Output excerpt from `office opencode inspect repos/builder/sample`:

```text
OpenCode sources for repos/<folder-2>/<folder-3> (office-relative; runtime not checked)
Ordinary project discovery inside the office only; external config, policies and runtime overrides are not evaluated.
[folder repos/<folder-2>/<folder-3>] native config: repos/<folder-2>/<folder-3>/opencode.json
[office] native config: .opencode/opencode.jsonc
[folder repos/<folder-2>] native config: repos/<folder-2>/.opencode/opencode.jsonc
[folder repos/<folder-2>] configured local directory: repos/<folder-2>/.opencode/opencode.jsonc#plugins[0]
[office] Office package copy (declared package): .opencode/plugins/common
[folder repos/<folder-2>] convention plugin candidate: repos/<folder-2>/.opencode/plugins/<entry-1>
```

## Who owns each source?

- **Native:** Edit models, permissions, MCP, commands and plugin entries in your own `opencode.json(c)`. Ordinary [V2 project discovery](https://opencode.ai/docs/config) applies direct files from farthest to nearest, then `.opencode` files from farthest to nearest (`.json` before `.jsonc`). A working repository's `.opencode` document can therefore override a **nested repo's direct** document. A Git boundary does not stop the search. Only ancestors of the chosen folder participate. For one working repository, use its native config or its `.opencode/{plugin,plugins}/` immediate directories or `.js`/`.ts` files. A `plugins/` directory next to a direct config is not auto-discovered, and a configured local path must be a directory. Project settings need no Office sync.
- **Office package:** Sync bundles a [registered plugin](opencode-authoring.md) into `.opencode/plugins/<id>/`, including plugins from workspaces. It does not register server plugins in native config. Use a repository's native plugin to narrow the scope.
- **Ownership:** `.office/opencode/copies.json` and `.office/opencode/bundles.json` record managed destinations and bundle hashes. The adjacent `generations.json` retains content hashes for previously published generations. Before deselecting OpenCode, run `office opencode withdraw` while the package command is available. Withdrawal removes empty plugin parent directories only if sync created them. It refuses to delete a changed or unrecorded generation. Sync refuses to overwrite an unowned or changed plugin. Inspect the named path before moving anything aside. The owner's root plugins, repository-level plugins and `.opencode/skills/` are independent of package delivery.
- **Reload:** Sync after changing a package plugin, settings or assets. A bundle reads its own retained delivery. A running instance can still see an earlier delivery until OpenCode reloads it. An inspect report about disk does not prove a reload occurred.
- **Keeping plumbing out of Git:** Sync maintains a block in the repository's `info/exclude`, preserving the owner's lines. It excludes `/.office/*` (except each folder declared `committed`), `/packages/node_modules/`, and each managed plugin and skill by its exact office-relative path. If you deselect OpenCode without withdrawing first, leftover bundles stay on disk and can appear as untracked files after sync. If delivery is interrupted, inspect `office status` and the named destination before retrying sync. Sync refuses an ambiguous exclude block and never changes `.gitignore` or untracks files. Worktree offices use their repository's shared exclude file. If the office is a subfolder of another repository, that repository's own rules must ignore the copy destinations; Office doesn't edit its exclude file.
- **Desktop:** A bundle copy and a registration in the app machine's global `plugins` list are separate from server plugin delivery. Inspect looks for matching Office panel records on the local app machine and checks only their bundle presence and registration. It neither imports a bundle nor enumerates unrelated global plugins. If Windows discovery would require launching a process from WSL, that machine is not inspected. For isolated fixtures, set **both** `OFFICE_APP_CONFIG_DIR` and `OFFICE_APP_PANELS_DIR`. Even a listed bundle may not be rendered.

## Reading the report

Inspect enumerates **office-local candidates**, not OpenCode's effective configuration. It does not evaluate OpenCode substitutions, plugin entrypoints/IDs, policy, disable/re-enable rules, or version resolution. It excludes global/system config, ancestor config above the office, explicit/inline service config and any differences on a remote machine. External config symlink targets are not read as project config. Filesystem matches use host paths; another server's namespace is not mapped.

The report uses structural names (declared Office package IDs, and the office's own `repos/`, `references/` and `scratch/` folders), the config file, and the field and **zero-based array index**. Arbitrary native plugin specs are never echoed, even if they look like safe npm names, hostnames or local paths. `<folder-N>` is the undeclared ancestor at depth N from the office root. `<entry-N>` is the one-based position among candidates in the folder's or root's sorted `plugin/` then `plugins/` scan. Desktop registration checks the name **and path** in a regular panel receipt file and a regular bundle; output omits machine-specific paths. An office can use Git collections and local workspaces without exposing repo URLs or ref values.

For a configured local directory and a convention link resolving to it, the report repeats **both origins** under `same filesystem target`. Recognized npm names that might denote different revisions get a separate `same package name or ID; versions not resolved` note. Neither verifies activation. The CLI cannot detect equal plugin IDs implemented by unrelated source directories.

The opencode package registers `opencode inspect`. If a second package claims the same command, project admission rejects the duplicate.

Packages [register their server plugin and panel](opencode-authoring.md) in `setup`. Inspect reports desired registrations separately from the files and app-machine evidence it finds. A declared bundle can be absent or differ from what the next sync would deliver.

### Verify discovery and ownership

From the CLI checkout:

```sh
./bin/test --compile ./packages/opencode/test/opencode-scope-host.e2e.test.ts ./packages/opencode/test/opencode-scope-{inventory,ownership}.e2e.test.ts
```

The host fixture checks that a package command is visible from the office root and its working repositories, while repository commands stay scoped to their subtree. The inventory test checks inspect without contacting a running server. The Git exclusion tests are in `test/kernel/git.test.ts`.
