---
name: office-package-creator
description: Create, extend, share or verify an Office package. Design its agent guidance, settings, registries and optional integrations.
---

# Create an Office package

Work in the consuming project. Inspect `office.ts`, `package.json` and the workspace policy. Edit `packages/<name>/` for a workspace package; `.office/packages/` contains read-only deliveries. For an installed collection change its source and install a reviewed revision. Choose a unique logical ID.

## Decide what agents need to know

Start with a request that doesn't name the package. What must the agent know to recognize a match and take the right first step? Use only the layers that help:

- **Session guidance:** If the agent would otherwise miss a resource or choose the wrong approach, say when to use it and how to start. Include names and short descriptions when recognition depends on them. Keep simple lookup instructions here; skip a separate introduction when the skill description suffices.
- **Advertised skill:** Name the tasks that need the procedure in its description. Put specialized steps in the skill and link longer references where needed. For example, Knowledge lists articles for immediate lookup but requires `knowledge-base` before changes.
- **Local `AGENTS.md`:** Reserve it for the owner's conventions. Keep shared procedures in the package. If local rules must apply before an action, explicitly direct the agent to read them first. Shell reads and sessions in another checkout can miss nested instructions.

For OpenCode, follow `opencode-plugin`. Use office-relative paths in guidance; resolve files from the office root in code. Render live inventories from their source on each prompt, as `knowledge/plugin/index.ts` does. Keep rendering separate from delivery. Don't require a writer to rebuild an index or run `office sync` after content edits.

Verify from a nested checkout as well as the office root. For live content, change an item and check that an existing session sees it on the next prompt without repeated updates. To test discoverability, try the original request without naming the package or prescribing tool calls.

## Example: teach a skill

1. Add `"@me/releases": "workspace:*"` to root `dependencies`. Create `packages/releases/package.json` with peers compatible with the project. These versions match the starter:

```json
{
  "name": "@me/releases",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "exports": { ".": "./declaration.ts" },
  "peerDependencies": { "@office/core": "0.1.0", "effect": "4.2.1" }
}
```

2. In `packages/releases/declaration.ts` export one declaration. `requires` checks that the named providers are selected. It doesn't select them.

```ts
import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const Releases = Package.declare(import.meta.url, {
  id: "releases",
  description: "Draft release notes from merged changes.",
  requires: ["opencode"],
}, definition);
```

Put the definition in `packages/releases/office.ts`:

```ts
import { Effect } from "effect";
import { Package } from "@office/core/sdk";
import { opencode } from "@office/core/opencode/handles";

export default Package.define({
  setup: ctx => Effect.gen(function* () {
    yield* opencode.plugins.add(ctx, { directory: "plugin" });
  }),
});
```

3. Write `skills/draft-release-notes/SKILL.md` inside the package. Give it `name: draft-release-notes` and a description that names when to use it. Follow `opencode-plugin` for the `plugin/index.ts` registration and asset lookup. For an owner-enabled standalone skill instead, register `yield* skills.add(ctx, { directory: "skills/draft-release-notes" })` through the Skills provider (`@office/core/skills/handles`).
4. Import `{ Releases }` from `@me/releases` in the project's `office.ts`. Add `yield* Releases()` inside the selection generator after `Standard`. Run `office install --resolve` and review `pnpm-lock.yaml`. For subsequent source-only edits start at `office typecheck`, then `office plan`, `office sync` and `office check`.
5. In a fresh session load `draft-release-notes` and try it on a merged change. If the runtime is unavailable, report which part you verified.

## Choose files by who owns them

- **The package maintains it:** keep instructions, reference files and scripts inside the package. Ship scripts ready to run; sync doesn't install their dependencies.
- **A running service needs first-run input:** add `onboard` to the definition. Every `office setup` calls it after `up` and before checks, providers first. Reuse existing state. When `interactive`, use `yield* ask({ kind: "text", message })` or `yield* ask({ kind: "confirm", message })`; otherwise use an unattended input or fail naming what to supply. Use `yield* progress(text)` and return `{ nextSteps: [text] }` for actions after checks pass. Verify first run, rerun and unattended setup.
- **The package adds an `office` command:** import its handler in its definition and declare it under `commands`: `commands: { "releases show": { summary, usage: "<tag>", result } }`, with optional `aliases` and exactly one handler, which returns an `Effect`. Use `result` when the command's output is data (a list, text another program reads): it succeeds with the text, which becomes all of standard output only when the command succeeds; print progress and diagnostics, Clack included, to standard error. Use `run` when it acts: runs a script, prompts or streams, with the caller's terminal and exit status. The handler receives `{ office, entries, settings, args }`: `office` (its `dir`, `name`, `launcher` and optional `opencode` address and session folder), `entries` to read a registry, the package's settings decoded from the current selection, `args`, the words typed after the name exactly as given (flags and paths with spaces included); parse the args yourself, and fail (`PackageError`) on words a command doesn't take. Put the work inside the handler. A package with only `commands` needs no `setup`. After `office plan`, verify the route in `office --help` and invoke it. Each run loads the packages as they are, so edits to the handler, settings, names and aliases show without a sync; sync still validates and applies them. A name whose first word is one of the CLI's own commands is reserved; the longest declared name wins, so `releases` and `releases show` can both exist. The installed `references/office.ts` is a working example.
- **The package supplies a reference checkout:** import `references` from `@office/core/references/handles` at module scope and include `references` in `requires`. Call `yield* references.add(ctx, { name, url, ref, description })`; `ref` and `description` are optional. Gate it on a boolean setting (`source_reference: Schema.Boolean.annotate({ description: "Include the source checkout" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true)))`, read as `ctx.settings.source_reference`) if the owner may already declare the same name. Declare the same URL in the package's access declaration (`access: "./access.ts"` in the declaration, as `aws`'s `access.ts` does), so `office setup` reads it before the first clone. Verify `office sync --packages`, `office references list`, then `office references update`.
- **The package offers a registry:** use `Registry.define({ id, schema, key?, keyScope? })` from `@office/core/sdk`, with a `Schema.Struct` for the entry. Register with `yield* ctx.registry(handle)` in `setup`; consumers add with `yield* handle.add(ctx, value)`, which takes the schema's encoded side, and `entries(handle)` reads values decoded strictly at gathering, defaults applied, frozen, with their owner and folder. Declare a function field with `Schema.declare(guard)` and put a rule across fields in a check on the struct, which reports its message alone; adders learn of it at gathering, not from tsc. `key` makes entries unique across the office; `keyScope: "package"` checks uniqueness per contributor. Export one provider object from a separate `./handles` export: the handle itself if the package is named for its entries (`references`, id `references`), otherwise one property per registry (`cron.jobs`, id `cron.jobs`), in kebab case for IDs. Verify with a consumer and reader, then verify rejection of an undeclared field.
- **The office customizes it:** declare a starter file (a seed) in `setup` with `yield* seeds.add(ctx, { destination, source })` (a file or folder in the package, any name) or `{ destination, text }`, importing `seeds` from `@office/core/seeds/handles` and including `seeds` in `requires`. `destination` is office-relative, never under `.office/`, and may come from a setting. Sync seeds it once; later syncs preserve the office's edits and deletions, replace an unchanged file when the seed changes, and offer the change to an edited one (`office seeds diff`). A bad declaration (a missing source, two packages on one path) stops every seed in that sync, naming the package; dropping a seed or deselecting the package leaves its files. For this feature, exercise a second sync after editing the seeded file.
- **The office configures it:** declare `settings` as one `Schema.Struct`, each field annotated with a `description` and given a default with `Schema.withDecodingDefaultKey(Effect.succeed(…))`, or left required. `ctx.settings` is its decoded type. Every package's settings are decoded strictly, an undeclared key failing, with defaults applied, before any `setup` runs; values are checked against their type (`"4600"` isn't an integer). The office supplies overrides in the yielded call; the plugin reads resolved values, booleans included, from its entry of the office's applied settings, decoded with its own `Schema.Struct` (use `readAppliedSettingsAs` from `@office/core/sdk/applied-settings`, bound to the delivered settings until plugin reload; a shell script runs `office settings get <package> --office <root>`), and top-level text, numbers and booleans reach a `compose.yaml` as `<NAMESPACE>_<NAME>`. A setting gating a system setup must be a boolean with `default: false`.
- **The package uses another only when the office selects it:** use `integrations: { skills: "./skills.ts" }` in `Package.declare`; `skills.ts` imports the provider and default-exports `Package.integration<typeof definition>()({ setup: ctx => Effect.gen(function* () { if (ctx.settings.skills !== false) yield* skills.add(ctx, { directory: "skills/review" }); }) })`, with `import type definition from "./office.ts"`. The provider import belongs only in the integration, and the provider stays out of `requires`. Office runs the integration when the provider is selected. In the base `setup`, use `if (ctx.settings.skills === true) yield* ctx.providers.require("skills", "skills: true")` to reject an explicit request when it isn't selected. Keep every option in the package's one settings schema; give a switch whose omission must differ from `false` no default (`Schema.optionalKey`), and put cross-field rules in a check on the struct. Verify with the provider selected and the settings adding nothing, adding, and explicitly requesting it with the provider removed again, before and after `office sync`.
- **The package offers an Executor app:** select the `executor` package and load its `executor` skill.
- **The package schedules a script:** import `cron` from `@office/core/cron/handles`, include `cron` in `requires`, and in `setup` call `yield* cron.jobs.add(ctx, { name: "digest", schedule: "@daily", script: "scripts/digest.sh" })`; ship a regular package-relative `.sh` file in plain shell and put the work there. For a job a setting turns on, don't add it while the setting is off. The office overrides a job by its id, `package.<package>.<name>`, in `Standard`’s `cron.overrides`. For work at each sync, declare `sync: ({ office, entries, settings }) => Effect.gen(…)` on the definition instead: it runs after every `setup`, once every selected package loaded, and succeeds with lines to print; `check` succeeds with `{ level, message }` results (`passed`, `warning` or `failed`) for `office check` and must write nothing; `up` and `down` run at `office up` and `office down` (`down` gets no `entries`) and can set the package's own systemd timers through `host.timers`, whose calls return Effects. Use the installed `office/office.ts` as an example. Verify the id with `office cron list`, then run it with `office cron run <id>` in a scratch office.
- **The package needs a CLI:** write `import { tools } from "@office/core/tools/handles"` (include `tools` in `requires`) and, in `setup`, `yield* tools.require(ctx, { name: "npm:agent-browser", minimum: "0.43.0", bin: "agent-browser" })`, which succeeds with the tool's handle: a mise registry short name or a backend-qualified name, the exact version the package was tested with, and every executable it exposes. Require it inside an `if` on a setting when only that feature needs it. Packages requiring one tool share one release, at least every minimum; `office bump` records it in `office.lock`, `office up` installs it, and an exact `machine.mise.toml` pin holds it. A tool the package stages itself is `tools.provide` with a task in its own `mise.toml`.
- **The CLI makes skills:** add `postinstall: "scripts/collect-skills.sh"` to its `tools.require` (a `.ts` script uses the applied `bun`, which the package also requires). In the script, run `OFFICE_TOOL` and put real `<id>/SKILL.md` folders under `$OFFICE_PACKAGE_DATA/skills`. Offer their parent with `skills.add(ctx, { folder: ".office/data/<package>/skills" })`. `OFFICE_ROOT` gives the office path; `HOME` is the caller's, so use a scratch home in the script if the CLI needs one. Enable an ID and verify it is copied in `office up`. A changed tool, script or synced setting reruns the hook; use `office tools postinstall <package> --force` to refresh a CLI's output on demand, then `office up` to deliver it. These hooks run in host mode.
- **The package exports a mise task:** import `mise` from `@office/core/mise-integration/handles` (include `mise-integration` in `requires`); `yield* mise.tasks.add(ctx, { name: "audit", description: "Audit the workspace", script: "scripts/audit.sh" })` gives `mise run <package>:audit`. Run it outside the scratch office through its machine link. No tool claim is needed.
- **The package installs something once on the host:** `yield* mise.installs.add(ctx, …)`. `destination` owns the installation; `ready` names the executable or regular-file marker (`executable: false`). Setup registers the package-relative script; the postinstall hook runs it only when missing. For a default-off system bootstrap, see `mise.recipes.add` in `browser/office.ts`. Supported native sections are `bootstrap.packages`, `bootstrap.files` and `bootstrap.directories`. Each path has one owner; present directories may contain managed children. Unconditional present files also supply readiness checks; absent, OS-filtered and `remove_empty` targets do not. List additional positive checks in `ready`. Different specs for one native package conflict; side effects of scripts are not inferred. Only `office setup` offers application.
- **The package runs a long-lived host process:** select `yield* Systemd()` from `@office/core/systemd`, include `systemd` in `requires`, and in `setup` call `yield* systemd.userUnits.add(ctx, { id: "greeter", file: "units/greeter.service" })` for a unit file the package ships, or `render: facts => text` to build it at `office up` (`facts.launch(script)` gives a package script's `Environment=`/`ExecStart=` lines, `facts.executable(handle)` a stable path to an applied tool). Name what the process depends on in `restartWhenChanged` (a `tools.require` handle, package files such as a bundle): a change restarts it on `office up --upgrade` without rewriting the unit. Add `ready: ({ pid, facts }) => …` when systemd's active state isn't enough, such as a local authenticated request. Plain `up` holds a running unit with pending changes; office refuses a unit file it didn't write, and `Also=` or `Alias=` in the unit's text. Verify the unit's bytes, `office up` twice (no restart), `office check`, and `office down`, against a scratch office.
- **The package's services create Docker resources themselves** (a service with the Docker socket mounted starts containers, networks or volumes outside the compose project): have them label what they create and declare it as `spawns: { label: <key>=<value> }`, the value naming `${OFFICE_NAME}` once and the package's namespace, such as `floci_namespace=office-${OFFICE_NAME}-floci`. `office down` then removes the labelled containers and networks and keeps the volumes; the installed `aws` package shows the shape.
- **The package's services are optional:** declare a boolean setting, off by default, and name it in the definition as `servicesSetting: "<setting>"`. While it isn't `true`, the package's `compose.yaml` doesn't count: `office up` starts none of its services and stops running ones at once, keeping their volumes. Gate the rest of the feature on the same setting in `setup`; the installed `aws` package does this with `emulator`. Verify `office up` with the setting off, on, and off again in a scratch office.
- **The package adds a desktop panel:** use `opencode-plugin` for `gui/`, the committed bundle, and verification in the desktop app.

To share, export the declarations from a Git collection. Keep declaration folders separate. Include all runtime files and executable scripts in the packed files. In a clean consuming project add the collection as a root dependency with a reviewed Git ref, resolve and inspect the lock, then verify through its public import and a real selection.
