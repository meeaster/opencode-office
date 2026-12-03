---
name: typescript-lint
description: Lints JavaScript and TypeScript files read-only with oxlint and Cloudflare's preset, type-aware where the target has a tsconfig and node_modules. Use after editing project JS/TS files, or when asked for lint diagnostics. Not for throwaway scripts outside a project.
---

# TypeScript lint

Run once after an edit batch, on the files you changed:

    node <skill-directory>/scripts/typescript-lint.mjs <path>... [--effect]

- Add `--effect` in Effect codebases. No other flags.
- Exit 0 is clean, 1 has findings, 2 means the launcher stopped and its one line says why.
- Non-JS/TS files are skipped; that's a complete run.

Fix each finding as its message says. If no fix fits, leave the code and report the finding with the reason; don't rewrite it into a form the rule misses. A suppression comment (`oxlint-disable`, `eslint-disable`, `@ts-ignore`, `@ts-expect-error`) in a changed file fails the checkpoint.
