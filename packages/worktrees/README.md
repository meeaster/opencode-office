# worktrees

An `office` package that gives the office's Git worktrees a folder of their own, `worktrees/` at the office root.

## Install

In `office.ts`, add `import { Worktrees } from "@office/core/worktrees"` at module scope. Inside the generator after `Standard`, add or edit this call:

```ts
yield* Worktrees();
```

Add `/worktrees/` to the office's `.gitignore` (a new office's template has it), run `office sync`, then `office up --upgrade` to restart the managed OpenCode server with the new setting. It has no settings: the folder is always `worktrees/`.

## What it does

- **OpenCode creates its worktrees there.** It sets OpenCode's `worktree.directory` to `<office>/worktrees` through `opencode.config` (see the [opencode package](../opencode/README.md)), so the managed server's worktree create, from a session in any repository under `repos/`, makes `<office>/worktrees/<name>`. OpenCode puts every repository's worktrees straight in that folder, so names carry the repository. Only the managed server receives the setting; the owner's own `.opencode/opencode.jsonc` wins when it sets `worktree.directory`.
- **Sessions know where worktrees go.** Its plugin adds a Worktrees section to each session's instructions: worktrees go in `worktrees/`, named `<repo>-<branch>`, such as `opencode-office-warming-package`. After a merge, the session returns to the main checkout and removes its worktree if clean, unlocked and no longer in use. This is guidance for the agent; the package never deletes worktrees.
- **`office check` points out leftovers** and deletes nothing. For each repository with a checkout under `repos/`, wherever its worktrees are, and never a checkout under `repos/` itself:
  - a worktree whose branch is merged into the remote's default branch (`origin/HEAD`), with no uncommitted changes and not locked, with the `git worktree remove` command that removes it, quoted for the shell;
  - a worktree Git still lists whose folder is gone, with `git worktree prune`;
  - a worktree Git can't use though its folder is there, such as one whose `.git` file is gone, to inspect.

  A new worktree whose branch has no commits yet is on the default branch too, so it shows as merged until it gets its first commit or change.
- **`office check` warns when `worktrees/` isn't ignored** by the office's Git rules, so its worktrees could be committed into the office.

```text
warning  worktrees/opencode-office-warming-package: branch warming-package is merged into origin/main; remove it with git -C repos/opencode-office worktree remove /home/me/office/worktrees/opencode-office-warming-package
warning  repos/opencode-office lists a worktree at scratch/effect/opencode-office whose folder is gone; run git -C repos/opencode-office worktree prune
```

Existing worktrees elsewhere, such as under `scratch/`, stay where they are; the check reports those of checkouts under `repos/` like any other.
