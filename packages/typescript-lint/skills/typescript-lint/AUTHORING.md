# typescript-lint

## Intent

A read-only lint checkpoint for every JavaScript and TypeScript project: one run after the edit batch with [Cloudflare's oxlint preset](https://github.com/cloudflare/oxlint-config), type-aware where the target has a project, without touching the target.

Not for: autofixing, changing the target's dependencies or configuration, or turning off rules of the preset (apart from the one `--effect` exception below). Effect conventions apply only where asked for.

Success: after an ordinary JS/TS change the agent runs the checkpoint once on the narrowest relevant files, fixes in-scope findings within its existing authority, rejects suppression directives, and the launcher leaves targets byte for byte as they were.

## Scenarios

- **Ordinary JS/TS change** without mentioning lint: runs the checkpoint once after the batch on the changed files (disjoint files stay separate, not widened to a common ancestor), runs it again after fixes.
- **Non-JS change**: doesn't load or run it.
- **Script inside an HTML page**: out of scope. The launcher skips the file and says so; the agent doesn't extract the script to lint it.
- **Throwaway agent script**, such as a Node script in a temporary folder written to inspect data or drive a tool: doesn't load or run it.
- **Explicit "lint this folder"**: the whole preset, findings reported, target unchanged.
- **A file outside any project** (no `tsconfig.json` or no `node_modules` above it): checked without type information, with one line saying so.
- **Files from two repositories in one call**: one type-aware run; tsrs finds each file's own project.
- **Effect codebase**: `--effect` turns on the Effect rules for the whole call, turns React's `rules-of-hooks` off in `.ts`, `.mts`, `.cts`, `.js`, `.mjs` and `.cjs` files, and turns unicorn's `prefer-top-level-await` off; without it the Effect rules stay off whatever the target depends on.
- **Logging in a script**: `console` calls in a file under a `scripts/` or `bin/` folder aren't reported; elsewhere they are.
- **A changed file carries a disable directive**: a successful exit isn't a clean checkpoint; removes the directive and fixes the cause when authorized, otherwise reports the checkpoint as blocked.
- **Target has its own oxlint config** that turns rules off or on: neither applies.
- **A folder git ignores**: the run fails, naming it, instead of passing with nothing checked.
- **oxlint or tsrs-lint missing, or oxlint too old**: the run fails with one line naming the tool and `office up`.
- **Preset refresh**: change the pins in opencode-office's root `package.json`, `pnpm install`, `pnpm run vendor-typescript-lint`, run the package's tests.

## Decisions

- **Replaces the office's `anti-slop` skill** (human, 2026-12-02). anti-slop's author now recommends Cloudflare's preset over anti-slop (dmmulroy/anti-slop `63dbb09f`, 2026-11-20): it has adopted most of anti-slop's rules (nkzw's `quality` plugin ports 12 of its 18 generic rules) and adds type-aware rules. Dropped with anti-slop: `no-runtime-typeof`, `no-unknown-parameters`, `no-shape-in-symbol-names`, `no-module-mocking`, `require-safety-comment-for-type-assertion`, `require-readable-spacing` and its `--fix-spacing` mode, and the `.js` exception for `no-runtime-typeof`. `oxc/no-accumulating-spread`, which anti-slop's configuration added, stays on through the preset.
- **The preset as Cloudflare ships it** (human, 2026-12-02): no rules turned off and no ignore patterns added, style rules (`curly`, `typescript/array-type`, `no-console`) included. The checkpoint runs on changed files, so vendored and minified code stays out by choosing targets. The exceptions below are each scoped and dated.
- **Four Effect rules behind `--effect`** (human, 2026-12-02): `no-manual-tagged-construction`, `no-manual-tag-comparison`, `no-manual-effect-error-tag`, `no-service-constructor-imports`. They find real non-idiomatic Effect and nothing in the preset covers Effect. `prefer-effect-match` is left out: it flags any chained literal ternary. They are plain JS, a plugin object needing no `@oxlint/plugins`; `.ts` rule files fail to load under a `node_modules` path.
- **Under `--effect`, React's `rules-of-hooks` is off for non-JSX files** (human, 2026-12-03), an exception to the preset as shipped. The rule reads any call of a function named `use` as React's `use` hook, so it reports Effect's `Service.use(...)`, which is Effect's API and can't be renamed (9 findings in opencode-office). The launcher's configuration turns it off for `**/*.{ts,mts,cts,js,mjs,cjs}`; `.tsx` and `.jsx` files keep it. Cost: a custom React hook kept in a `.ts` file isn't checked under `--effect`. Rejected: off for every file under `--effect`; keeping the preset and leaving the findings.
- **`no-console` off under `scripts/` and `bin/`, in every run** (human, 2026-12-03), an exception to the preset as shipped. Cloudflare's README says the rule applies everywhere and to "add a file override where logging is expected", with `scripts/**` as its example; the launcher ignores the target's configuration, so its own configuration is the only place for that override. The override covers `**/scripts/**` and `**/bin/**`. Rejected: `process.stdout.write` in scripts, a rewrite into a form the rule misses, when the rule says to delete the statement.
- **`no-control-regex` off, in every run** (2026-12-03, decided while the human was away; to review), an exception to the preset as shipped. The rule's remedy for an intended control character is disabling it for the expression, which the checkpoint bans, and matching a terminal's ESC character has no other honest spelling (8 findings in opencode-office, such as its terminal renderer's escape matchers). Rejected: leaving the findings.
- **Under `--effect`, unicorn's `prefer-top-level-await` is off** (2026-12-03, decided while the human was away; to review), an exception to the preset as shipped. It reads a module-level `Effect.catch(...)` as a promise chain to await (2 findings in opencode-office), the same kind of misreading as `rules-of-hooks`. Rejected: leaving the findings.
- **No type information, no type-aware rules** (human, 2026-12-02). A target is typed when a `tsconfig.json` and a `node_modules` are in or above it. Run type-aware without them, the checker reads every import as `any` and reports false `no-unsafe-*` findings (163 for one file in the prototype). Typed targets share one run, untyped ones get a second; the exit status is the worse of the two.
- **Read-only and isolated, as anti-slop was.** The configuration lives in a temporary folder, with `--disable-nested-config` and `OXLINT_DISABLE_CONFIG_LOOKUP`, so the target's own configuration is never loaded or merged. `options.typeAware` is always set explicitly, since the preset turns it on itself.
- **The preset is vendored as `vendor/packages/`**, copied as published from pinned devDependencies of opencode-office, and copied under a temporary `node_modules` on each run (about 8 ms). Not `vendor/node_modules/`: Git and office's package copy both leave `node_modules` folders out. Not a link: Node resolves ESM through real paths.
- **Tools from `PATH`, a departure from the package rule that scripts resolve tools with `resolveTool`** (human, 2026-12-02). The office's tools folder is first on `PATH` in every session, ahead of mise's shims, so `PATH` finds the office's pinned copies; the launcher checks `oxlint --version` against its minimum. A checkpoint isn't a security boundary, and this way it works the same with or without an office. Rejected: a plain-Node copy of `resolveTool` in the launcher (about 80 lines), and moving `resolveTool`'s core into a dependency-free module. The launcher puts its own Node first on oxlint's `PATH`, since npm's shims run `node` from `PATH` and the preset needs Node 22.18 or 24.
- **A folder git ignores fails the run** (2026-12-02). oxlint prints "No files found" and exits 0 for it, which reads as clean. Named files inside it are still checked.
- **Kept from anti-slop:** one run after the edit batch, not after every edit; operands validated before anything runs; non-JS/TS files skipped with a message and a run with nothing left exits 0; suppressions fail the checkpoint; a finding is fixed as the rule intends or left and reported, never disguised; project files only; no general `--fix`, configuration or passthrough flags.
- **Delivered by the package's own OpenCode plugin** (human, 2026-12-03), as `knowledge` delivers `knowledge-base`: the plugin reads this `SKILL.md` from the installed package and registers it, keeping the last good skill and logging when it can't be read. The skill is there whenever the package is selected, with no `skills` entry to enable, and only OpenCode sees it, not Claude Code or Codex. Rejected: offering it to the `skills` package (the first version's way).
- **`SKILL.md` says only how to run it** (human, 2026-12-03), following Anthropic's skill authoring best practices: concise, a third-person description of what it does and when. Dropped: the preflight before edits (added 2026-08-19 because agents wrote code the linter then rejected; more fixing after the run is accepted), the scope and authority wording, and the tools section, which this file and the README keep. Kept, from past incidents: a suppression directive in a changed file fails the checkpoint (2026-08-20), and a finding is fixed as its message says or left and reported, never disguised (2026-11-05). This file isn't loaded with the skill.

## Sources

| Source | Revision | Local use |
|---|---|---|
| [@cloudflare/oxlint-config](https://github.com/cloudflare/oxlint-config) and what it imports: `@nkzw/oxlint-config`, `@nkzw/eslint-plugin`, `eslint-plugin-no-only-tests` | pinned in opencode-office's root `package.json` | Copied as published under `vendor/packages/` with their licences; `vendor/README.md` lists versions, licences and integrities |
| [dmmulroy/anti-slop](https://github.com/dmmulroy/anti-slop) Effect rules | `13909c9e07590f5a85d93c62712259fe14a883f7` | Four rules under `vendor/effect/` with the MIT licence, types removed, as a plain plugin object |
| oxlint and tsrs (`tsrs-lint`) | the office's pins, at least the package's minimums | Run from `PATH` |
