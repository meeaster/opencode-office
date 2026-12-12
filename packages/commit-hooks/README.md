# commit-hooks

Installs [pre-commit](https://pre-commit.com) and git's pre-commit hook in the office's clone, so every commit runs the hooks in the office's `.pre-commit-config.yaml`.

In `office.ts`, add `import { CommitHooks } from "@office/core/commit-hooks"` at module scope. Inside the generator after `Standard`, add or edit this call:

```ts
yield* CommitHooks();
```

`office init` selects it. It has no settings.

## What it does

- **Requires pre-commit** 4.7.0 or newer as a shared tool, which `office up` installs and `office bump` moves. pre-commit needs Python 3 on the host.
- **Installs the hook in `office up`** (and so in `office setup`), with `pre-commit install` in the office's folder, when the office is a git repository of its own with a `.pre-commit-config.yaml` and has no hook yet. It installs once: a hook pre-commit wrote is left as it is, and a hook of your own is never replaced. With `core.hooksPath` set, pre-commit won't install there, so up only says so.
- **Warns in `office check`** when the hook isn't working: it isn't installed (`office up` installs it), `.git/hooks/pre-commit` is a hook of your own, or `core.hooksPath` is set. A working hook, an office that isn't a repository and one without `.pre-commit-config.yaml` get no line.

The hooks themselves are yours: list them in `.pre-commit-config.yaml` in pre-commit's own format. With the [`secret-scanning`](../secret-scanning/README.md) package also selected, the office gets a `.pre-commit-config.yaml` with the gitleaks hook.

## Limits

- Only the office's own clone gets the hook, not the working repositories under `repos/`. In another clone of the office, run `office up` there, or `pre-commit install`.
- A commit made after `office init` and before the first `office setup` or `office up` runs no hook.
- Deselecting the package leaves an installed hook in place; `office check` stops reporting on it.
