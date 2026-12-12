# typescript-lint

Gives OpenCode sessions the `typescript-lint` skill: one read-only lint checkpoint after JavaScript or TypeScript edits, running [oxlint](https://oxc.rs/docs/guide/usage/linter) with [Cloudflare's preset](https://github.com/cloudflare/oxlint-config), type-aware through [tsrs](https://www.npmjs.com/package/tsrs), against any project.

In `office.ts`, add `import { TypeScriptLint } from "@office/core/typescript-lint"` at module scope. Inside the generator after `Standard`, add or edit this call:

```ts
yield* TypeScriptLint();
```

The package's OpenCode plugin registers the skill from the installed package's `SKILL.md`, so every OpenCode session has it while the package is selected; there is nothing to enable in the `skills` package. An office that enabled `typescript-lint` there before removes it from `enabled`, keeping the package selected; otherwise sync fails, since no source offers that skill to the `skills` package any more. Claude Code and Codex don't see it. When `SKILL.md` can't be read, the plugin keeps the last skill it read and logs the error to OpenCode's log. The package requires two shared tools, which `office up` installs: `npm:oxlint` (`oxlint`, at least 1.95.0) and `npm:tsrs` (`tsrs-lint`). It has no settings.

## What a run does

`node <skill>/scripts/typescript-lint.mjs <target>... [--effect]` is plain Node with no dependencies:

- It checks every operand first, skips files that aren't JavaScript or TypeScript, and fails on a folder git ignores, where oxlint would find nothing and pass.
- It writes a configuration extending the preset in a temporary folder, copies the vendored preset there under `node_modules`, and runs `oxlint` from that folder with the target's own configuration turned off. The temporary folder is removed afterwards; the target is never written to.
- A target with a `tsconfig.json` and a `node_modules` in or above it is checked type-aware, with `tsrs-lint` as oxlint's type checker; one run covers typed targets from any number of projects. Any other target is checked without type information, with one warning line.
- Two exceptions to the preset apply in every run (2026-12-03): `no-console` is off in files under a `scripts/` or `bin/` folder, the file override Cloudflare's README says to add where logging is expected; and `no-control-regex` is off, since its remedy for an intended control character, such as a terminal's ESC, is a disable comment, which the checkpoint bans.
- `--effect` adds four Effect rules from anti-slop, and turns off two rules that misread Effect (2026-12-03): React's `rules-of-hooks` for `.ts`, `.mts`, `.cts`, `.js`, `.mjs` and `.cjs` files, where it reads Effect's `Service.use(...)` as React's `use` hook (`.tsx` and `.jsx` files keep it), and unicorn's `prefer-top-level-await`, which reads a module-level `Effect.catch(...)` as a promise chain.

It finds `oxlint` and `tsrs-lint` on `PATH`, where an office puts its pinned copies first, rather than through `resolveTool` as package scripts otherwise do: the checkpoint isn't a security boundary and works the same outside an office. It checks `oxlint --version` against its minimum and puts its own Node first on oxlint's `PATH`. The skill's [`AUTHORING.md`](skills/typescript-lint/AUTHORING.md) records the decisions behind it.

## Vendored code

- `skills/typescript-lint/vendor/packages/`: `@cloudflare/oxlint-config` (Apache-2.0), `@nkzw/oxlint-config` (MIT; its `quality/` rules, ported from anti-slop, carry their own MIT licence), `@nkzw/eslint-plugin` (MIT) and `eslint-plugin-no-only-tests` (MIT), copied as published with their licences.
- `skills/typescript-lint/vendor/effect/`: four Effect rules from [dmmulroy/anti-slop](https://github.com/dmmulroy/anti-slop) (MIT) as plain JavaScript.

[`vendor/README.md`](skills/typescript-lint/vendor/README.md) lists their versions and npm integrities. To move the preset, change its pins in the repository's root `package.json`, run `pnpm install` and `pnpm run vendor-typescript-lint`, then the package's tests (`./bin/test ./packages/typescript-lint/test`), which run the repository's pinned `oxlint` and `tsrs`.
