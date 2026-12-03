---
name: typescript-lint
description: Load before JavaScript or TypeScript project edits for a short preflight, then use as the final read-only checkpoint after the edit batch, or when asked for lint diagnostics. Runs oxlint with Cloudflare's preset, type-aware where the target has a project, against the narrowest relevant files or folders. Not for throwaway agent scripts outside a project.
---

# TypeScript lint

Use the preflight before changing JavaScript or TypeScript files, then run the checkpoint once after the edit batch. Other files, including scripts inside HTML pages, are out of scope: the launcher skips them and says so, and that is a complete checkpoint, not a gap to work around. The launcher works on any project and never installs packages, writes to targets, reads their own oxlint configuration or changes their dependencies.

## Preflight

The checkpoint runs [Cloudflare's oxlint preset](https://github.com/cloudflare/oxlint-config) as shipped. Before editing, keep these in view:

- Narrow `unknown` and `any` before use: parse external values at the boundary into named types. The type-aware `no-unsafe-*` rules flag a value of type `any` that is called, read, passed, assigned or returned.
- No non-null assertions (`value!`) and no type assertions the checker can't prove; narrow with a check instead.
- Handle every promise: `await` it, return it, or mark a deliberate fire-and-forget with `void`. Don't pass an async function where a plain callback is expected.
- Import types with a top-level `import type`, not inline `type` specifiers.
- Use `===` and `!==`; make a `switch` over a union handle every member.
- Throw `Error` objects, never literals; type a `.catch` callback's parameter as `unknown`.
- Prefer typed property access over `Reflect.get` and `Reflect.apply`, one transformation over `.filter().map()`, a mutated local accumulator over copying it in a reducer, explicit branches over conditional spreads of `{}`, and precise parameter types over `object`.
- Keep `unknown` out of return types, type aliases and dictionary values; don't widen a known value and then assert it back.
- Braces on every `if` and loop body, `Array<T>` rather than `T[]`, no `console` in library code, no `instanceof` checks (use a discriminant or a type guard), no `.only` left in tests.
- In Effect code, with `--effect`: construct tagged values with their constructors, branch on `_tag` with `Match` or `Predicate.isTagged`, catch errors by tag rather than inspecting `_tag` in a broad `Effect.catch`, and provide a service through its Layer instead of importing its `make*` constructor.

The preflight is a reminder, not a substitute for the checkpoint.

## Procedure

1. Inspect every target and the instructions that apply to it. Choose the narrowest relevant files or folders within the task's authority; leave out dependencies and generated output. Several operands don't widen access or edit authority.
2. Run the checkpoint:

   ```bash
   node <skill-directory>/scripts/typescript-lint.mjs <target-path>... [--effect]
   ```

   Give one or more file or folder paths, mixed as needed; they resolve from your working directory. Add `--effect` anywhere to turn on the Effect rules for every target; use separate runs for targets that need different settings. Write a path that starts with two hyphens as `./--name`. `--help` as the first argument prints the usage. It takes no other flags: no `--fix`, no configuration, no oxlint options.
3. Rely on the exit status: 0 is clean, 1 means findings, 2 means the launcher stopped (a bad path, a missing tool, a folder git ignores), with one line saying why. Oxlint's output format changes with the environment, and a clean run may print nothing.
4. Type-aware rules run for a target with a `tsconfig.json` and a `node_modules` in or above it. Otherwise the launcher prints one line saying type-aware rules are off for that target and checks it without them. Installing the target's dependencies is the project's choice, not this checkpoint's.
5. A folder git ignores fails the run, since oxlint would find nothing in it; name its files instead.
6. Within an authorized editing task, fix each finding the way its message asks. When no such fix fits the code, leave the code as it is and report the finding with the reason. Rewriting the code into an equivalent the rule doesn't recognise is a suppression by other means and harder to read than what it replaced.
7. Inspect every changed source and test file in scope for directives that turn rules off (`oxlint-disable`, `eslint-disable`, `@ts-ignore`, `@ts-expect-error`). A file-, region- or line-level suppression fails the checkpoint even when the run exits 0 or the directive gives a reason. In an implementation task, remove in-scope suppressions, fix the cause and run again, without widening the task to unrelated files. If one can't be removed within the task's authority, report the checkpoint as blocked rather than clean. In assessment-only work, report suppressions without editing.
8. Report the command, its exit status, every finding left with its reason, and any suppression that kept the checkpoint from being clean.

## Tools

The launcher runs `oxlint` and `tsrs-lint` from `PATH`. In an office that selects the `typescript-lint` package, `office up` installs the versions the office pins and puts them first on every session's `PATH`. When either is missing, or `oxlint` is older than the launcher needs, it stops with one line naming the tool; run `office up`.
