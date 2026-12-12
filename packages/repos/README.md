# repos

This `@office/core` package keeps the office's working repositories: the checkouts under `repos/` that people and agents edit, commit in and push from. Each has a name and a description; one with a URL is cloned and fetched by `office sync`, one without is listed only. Its OpenCode plugin gives every session in the office the whole inventory, missing checkouts included, as the `repos` instruction entry. The plugin checks checkout presence on each prompt. Changes to the list need sync and a plugin reload. Claude Code sessions don't get it.

Read-only checkouts to look things up in are references (the `references` package), not working repositories.

## Install

In `office.ts`, add `import { Repos } from "@office/core/repos"` at module scope. Inside the generator after `Standard`, add or edit this call:

```ts
yield* Repos({ entries: [
  { name: "opencode-office", description: "Office CLI and packages.", url: "https://github.com/example/opencode-office.git" },
  { name: "notes", description: "Personal notes and planning." },
] });
```

Run `office sync`. It clones `repos/opencode-office/` and leaves `repos/notes/` for you to create: a checkout without a URL has no remote for the office to use, and the office never guesses one from Git config.

| Field | Meaning |
|---|---|
| `name` | Its folder, `repos/<name>/`: one folder name of letters, digits, `.`, `-` and `_`, starting with a letter or digit. Each name once. |
| `description` | What it holds, which every session reads. Required and not blank. |
| `url` | Its origin, as Git clones it. Optional: without it the checkout is local only. |
| `ref` | The branch or tag the first clone checks out. Only with a `url`. |

A wrong entry (a repeated or unsafe name, a blank description, a `ref` without a `url`) is named and stops this package's checkouts before any Git runs: `office sync` rejects it with the package's settings, and `office setup` before it clones anything.

## What sync does

Only a full `office sync` (and the sync `office setup` and `office refresh` run) touches checkouts; `office sync --packages` and `office packages update` don't. Each entry with a URL is one item of the sync:

- **Missing:** cloned, at `ref` when it has one.
- **A checkout whose origin is the declared URL:** fetched from origin into its remote-tracking branches (`refs/remotes/origin/*`) only, whatever fetch mapping the checkout configures: no tags, no pruning, no submodules. Fetches of linked worktrees that share Git metadata run one at a time within a sync. `HEAD`, the branches, the index and the working files stay as they are. Sync says when upstream has commits you haven't merged. The origin is the first `remote.origin.url`, the one Git fetches from, and must lead where the declared URL leads, after Git's `url.<base>.insteadOf` rules (the checkout's own included); a relative local `url` is relative to the office.
- **Anything else** (a folder that isn't a checkout of its own, a checkout with another or no origin, a link at `repos/` or at the checkout, a linked worktree whose Git metadata is outside `repos/`): named as a failure, never fetched, and left as it is. Messages hide the credentials in any URL.

`office sync --verbose` shows Git's progress under each checkout as it comes; otherwise Git says only what went wrong.

A failed item makes `office sync` exit 1 while the other checkouts, references and packages still complete. Sync runs no Git on a local-only entry.

`office setup` plans GitHub access for each entry with a URL as one the office pushes to, from `office.ts` as it is, before the first sync. `office check` reports a missing checkout, and anything sync wouldn't fetch, without fetching. Every session's inventory says which folders are missing, and which are not a checkout here: the plugin runs no Git, so it counts a folder without `.git` as no checkout, and `office check` says more. A local-only checkout is read, never written: its folder may be a link.

## Removing an entry or the package

Removing an entry, or the package, stops sync managing the checkout and sessions listing it. The folder, its commits and its local changes stay; delete it yourself when you no longer want it.

The office's `.gitignore` keeps `repos/` (and `scratch/`) out of the office's own repository, whether or not the package is selected; `office check` says when the office's rules no longer ignore them, or when the office's repository already tracks files in them.
