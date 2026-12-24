# Running the Nix tests

Detail lives in the [integration harness guide](../../docs/nix/README.md#integration-harness).

## Setup

Give each worker its own store and output folder, and keep both for the whole branch: a warm store turns most scenarios into 5 to 20 seconds.

```sh
export NIX_OFFICE_STORE=nix-office-<branch> NIX_OFFICE_OUT=/tmp/opencode/<branch>
```

## Which command

| When | Run |
|---|---|
| Editing | `nix/tests/run.sh NAME`, the one scenario that covers the change |
| Before review | `nix/tests/run.sh --plan affected main`, then the same with `--jobs 4 --keep-going` instead of `--plan` |
| After a fix | the scenarios that failed, plus any the fix newly selects in `--plan affected main` |
| Before adoption | the consumer's own check, then one `--jobs 4 --keep-going --cold all` on a new store |
| Changing `run.sh`, `affected.sh` or a tier list | `nix/tests/runner-test.sh`, seconds and no Docker |

Memory and GitHub's anonymous quota (60 requests an hour) are shared across worktrees. Before a long or parallel run, wait until `docker ps --filter label=office.run` is empty.

## After a run

- On failure, read the log path on the `FAIL` line and name the cause before rerunning. A rerun that passes without a named cause is a flake to report.
- A pass stands until something it covers changes. Cite it from `$NIX_OFFICE_OUT/runs.jsonl` instead of repeating it.
- A full cold run is justified once, on the final revision, for changes to locks, acquisition, the harness or shared libraries, and before adoption. Otherwise `affected` is enough.
- A passing `--cold` run removes its new store unless given `--keep-store`; remove a failed one once diagnosed. `nix/tests/clean-stores.sh` lists leftovers.
- When the branch is done: `docker volume rm "$NIX_OFFICE_STORE"` and delete the output folder.

## New scenarios

A new `scenarios/NAME.sh` is slow, in `all`, and runs alone. Give it a rule in `affected.sh` (`runner` fails without one). Add it to `independent()` in `run.sh` only after checking it against the guide's list of what must run alone.
