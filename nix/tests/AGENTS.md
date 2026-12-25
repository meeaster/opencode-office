# Running the Nix tests

Detail lives in the [integration harness guide](../../docs/nix/README.md#integration-harness).

## Setup

Give each worker its own store and output folder, and keep both for the whole branch: a warm store turns most scenarios into 5 to 20 seconds.

```sh
export NIX_OFFICE_STORE=nix-office-<branch> NIX_OFFICE_OUT=/tmp/opencode/<branch>
```

## Which command

| Change | Run |
|---|---|
| Most changes | `nix/tests/run.sh NAME` for the few scenarios that cover it |
| A publisher tool's recipe | the scenario that builds it with the Nix sandbox on, as hosts do (`native-releases` or `tools-upstream`) |
| Risky changes to admission, rollback or how updates are applied | `nix/tests/run.sh --jobs 4 --keep-going --cold all` on a new store, about 35 minutes |
| `run.sh`, `affected.sh` or a tier list | `nix/tests/runner-test.sh`, seconds and no Docker |

`--plan affected COMMIT` lists candidates to choose from. It selects everything for shared paths such as `nix/lib`, however small the edit.

Memory and GitHub's anonymous quota (60 requests an hour) are shared across worktrees. Before a long or parallel run, wait until `docker ps --filter label=office.run` is empty. Scenarios replay GitHub's API from a [copy on the store](../../docs/nix/README.md#saved-github-responses), so a new store spends the most quota.

## After a run

- On failure, read the log path on the `FAIL` line and name the cause before rerunning. A rerun that passes without a named cause is a flake to report.
- A passing `--cold` run removes its new store unless given `--keep-store`; remove a failed one once diagnosed. `nix/tests/clean-stores.sh` lists leftovers.
- When the branch is done: `docker volume rm "$NIX_OFFICE_STORE"` and delete the output folder.

## New scenarios

A new `scenarios/NAME.sh` is slow, in `all`, and runs alone. Give it a rule in `affected.sh` (`runner` fails without one). Add it to `independent()` in `run.sh` only after checking it against the guide's list of what must run alone.
