# Mutable workspace

Keep the [configuration flake](README.md) separate from the workspace. Commit only public seed sources and settings there. Add this inside the template's `office.nix` module:

```nix
office.dir = "/home/dev/office"; # runtime string
office.workspace = {
  repos.notes.description = "Local notes";
  repos.demo = { url = "https://github.com/git/git.git"; ref = "master"; };
  references.manual = {
    url = "https://github.com/nix-community/home-manager.git";
    description = "Home Manager source and manual";
  };
};
office.seeds."notes/README.md".source = ./welcome.md;
```

Agents see the declared origin beside each checkout, or `(local only)` for a repository without a URL. They are instructed to check the requested revision locally before reading source on GitHub.

Add `welcome.md` to the flake and Git, then build and activate. Review `office references list`, run `office repos sync`, then `office repos check`. No repository is copied into a derivation. Names, URLs, refs, descriptions and claimant names **are public** in the generation. Use SSH aliases or Git credential helpers for authentication; never embed credentials. Keep credentials and private endpoints out of the flake entirely. For a Git workspace, ignore `/repos/`, `/references/` and `/worktrees/` in its own `.gitignore`. Keep `.office/seeds/` tracked.

## Commands and ownership

`office repos sync` and `office repos check` cover both inventories, even when you configure only references.

| Previous selection or command | Now |
|---|---|
| Repos / References `entries`, package-added references | `office.workspace.repos.<name>` / `references.<name>`; a contributing module sets `owner` to identify itself. Each name has one definition. |
| `office sync --packages` | Home Manager switch. Publishes the inventory in `current.json`, applies seeds and reconciles the hook. No Git network operations. |
| Full `office sync` | Switch, then `office repos sync`. A failed checkout doesn't stop peers. The command fails if any failed. |
| `office references list` / `update` | Same names, reading the activated inventory. With at least one reference, set `office.references.refresh.enable = true;` to run `office references update` daily at 06:00 UTC. Override `office.jobs.references-update.schedule` to change it. |
| `office check` | Includes workspace validation; `office repos check` prints per-item details and worktree warnings. |
| Package seed declarations, `~/.nix-profile/libexec/office-seeds diff` / `settle` | `office.seeds."<destination>" = { source = ./file-or-tree; owner = "my-module"; };` (`owner` defaults to `office`). Commands below. |
| `office up` hook install | `office.commit-hooks.enable = true;` and switch, or `office repos hooks` after initializing a Git workspace. |

**Working repositories.** No URL means local only: create the checkout yourself. With a URL, a missing checkout is cloned at its optional branch or tag. Later syncs fetch remote-tracking branches only. They never reset, pull, switch branches, prune, update tags or recurse into submodules. Linked worktrees sharing metadata take turns fetching. Managed folders must be actual checkout roots with Git metadata under the corresponding workspace directory. Missing or ambiguous origins, mismatches and checkout-local URL redirections stop that item. Git transport output is suppressed to avoid exposing credentials.

**References.** A missing checkout is staged alongside its destination. Refresh fetches the requested ref (default `HEAD`) shallowly and checks out `FETCH_HEAD` detached. A clean attached branch stays at its commit. Dirty tracked files or a dirty index stop refresh; unlike the old forced checkout, this leaves edits intact. Prefer absolute paths for local remotes: a relative reference URL starts at the checkout, a relative working-repo URL at the workspace. Removing entries and activating older generations never removes or refreshes checkouts. Agent instructions list the configured inventory. Check live presence with `office repos check`.

**Worktrees.** With a repo inventory, or `office.workspace.checkWorktrees = true;`, the workspace check reports unignored `worktrees/`, prunable entries and clean unlocked branches merged into the origin default. Confirm the merge yourself before `git worktree remove`. Office never removes worktrees.

**Seeds.** Sources are files or directories, including `pkgs.writeText` outputs. Activation checks path safety and collisions before copying writable files under `office.dir`. Receipts in `.office/seeds/receipts.json` name original bytes by SHA-256. Commit the whole `.office/seeds/` directory with your changes. A corrupt or missing original blocks updates: restore it from Git.

- Untouched files follow the generation, including rollback. Deleted files stay deleted while declared. Edited files stay edited.
- `~/.nix-profile/libexec/office-seeds diff` lists pending updates. `~/.nix-profile/libexec/office-seeds diff notes/README.md` compares the original with the new source and your file. Review locally; the diff contains file contents. Merge by hand, keeping intentional deletions. `~/.nix-profile/libexec/office-seeds settle notes/README.md` acknowledges the current source without writing your file.
- A pre-existing file, even one identical to the source, remains owner-managed until explicit settlement. Its diff is a manual comparison. Withdrawal drops the receipt and keeps the file and stored originals; re-enabling a withdrawn path starts fresh. Use distinct workspace directories for different offices.

**Hooks.** A `.pre-commit-config.yaml` in a Git workspace root enables installation when requested. The workspace installer requires a real `.git` directory, so it won't change hooks shared by a linked worktree. Office links `.git/hooks/pre-commit` to a generation script with pinned pre-commit, Git and tool paths. Use local `language: unsupported` hooks and declare the required tools under `office.tools`. Existing hooks and `core.hooksPath` are respected. Withdrawal unlinks only a matching recorded link. See [the local gitleaks scenario](../../nix/tests/scenarios/workspace-hooks.sh).

The workspace module adds only nixpkgs tools. The dispatcher refuses remote hook repositories, installing languages and extra dependencies before pre-commit starts. Use local or built-in meta hooks with `system` or `unsupported`. Review the local commands themselves and the workspace sources; workspace-only Git fetches have no Office age or Socket checks.

## Not verified here

- Provider authentication and remote transport: in a disposable authorized workspace with a public remote, run `office repos sync && office references update && office repos check`.
- Scheduled user timer execution: after enabling refresh, switching and running `office up`, run `~/.nix-profile/libexec/office-run-job references-update` and inspect its next firing with `systemctl --user list-timers`.
- Live agent inventory reload, concurrent independent Office processes, interruption recovery and Windows filesystems. Workspace instructions are a generation snapshot, not a live Git status feed.
