# Verified updates

Keep the configuration in its own Git repository. Use a committed `flake.lock`
and a public, tracked `pins.json` next to `flake.nix`. For OpenCode, copy the
[release recipe](../../nix/modules/update/pins.json) there. The consumer must
pass `inherit inputs;` to `mkOffice` as in the template. Enable OpenCode
normally; an explicit `office.opencode.package` overrides the recipe.

```nix
office.update = {
  directory = "/home/dev/office-config";
  profile = "personal"; # defaults to office.name
  inputs.office = "meeaster/opencode-office"; # only with the public GitHub input
  mode = "automatic";
  schedule = "daily";
  keepGenerations = 5;
  commit = true;
};
```

Switch the reviewed configuration and run `office up` from outside managed
services. Scheduled modes use the [normal Office job](lifecycle.md#jobs)
`office-update`, including the persistent Home Manager user timer, machine
claim, workspace, optional `office.cron.git` identity and `office down`.
The job starts a transient user service with `systemd-run --collect`.
Otherwise Home Manager may terminate the updater when replacing its own
oneshot. The job's exit reports dispatch; use `office status` for the update
result. Another firing while a switch owns the lock is refused.
Have Git identity, Nix with flakes, `nix-store` and user systemd available in
the timer environment. `manual` (default) contributes no timer. `notify` needs
`office.update.notifyCommand`, for example `[ "/home/dev/bin/notify" ]`.
The timer passes one extra argument containing only selected tool/input IDs,
versions and revisions. Nonzero delivery is a failure. It never activates.
In any mode:

```sh
office update --check     # metadata and eligibility only
office update             # explicit apply, including in notify mode
office status | jq '.updates, .approved, .running'
```

With no configured directory, run manual commands from the configuration
root. The updater requires the actual active Home Manager profile, not an
`OFFICE_MANIFEST` override. It refuses calls from a managed service and locks
per office without waiting. Owner-installed Claude is outside this updater;
no native agent updater is called. Provisioned Claude moves with the Office
input. Review the new platform package and dependency set, screen it, and
trust the exact new receipts in the applied helper or local admission state
before advancing. A floating Office revision alone cannot authorize new bytes.

## What can advance

* The OpenCode recipe uses GitHub's stable release list, release publication
  time, asset creation time and asset SHA-256. It selects the highest newer stable version meeting
  every consumer floor and the strictest applicable age (at least 72 hours).
  An exact hold prevents selection. Missing publication evidence or an
  unexpected asset URL or digest blocks the candidate. Approval and hashes
  are not malware screening.
* List floating **root** GitHub inputs explicitly under `inputs` (input name
  to `owner/repository`). They must match the applied source allow-list,
  original and locked repository. A fixed revision does not advance. The
  helper observes each new branch tip by exact SHA in GitHub's API. It uses
  the admission first-seen ledger under `<stateDir>/admission/`, never Git
  author/committer dates, to select the newest previously observed eligible
  revision still in history. A new installation may need several daily
  checks before the first update. The clock and that private ledger are
  trusted. Discovery pages through the branch, anchoring subsequent pages to
  the initial tip. It does not discard previously observed candidates beyond
  the first 100 commits. Only the [approved ref](acquisition.md#what-the-clocks-prove)
  is supported. The input's own version-7 lock, including new and changed
  transitive nodes and internal follows paths, travels with that revision.
  Admission checks **every** resulting node. A new approved node without
  independent evidence starts a first-seen wait. The input is deferred until
  the last required `eligibleFrom` time; it is reconsidered on the next run.
* Today automation covers only the OpenCode recipe and explicitly configured
  floating GitHub roots on those branches, with their upstream locks. No root
  floats by default. The collection's own fixed nixpkgs and Home Manager
  revisions need a reviewed change. Nixpkgs packages move with an advancing
  input. Other refs, local Git, top-level follows aliases, consumer overrides,
  missing/unsupported upstream locks, non-GitHub recipes, other custom pins,
  OCI images and workspace updates require separate owner action.
* `.updates.last.outcomes` lists each requested source independently, including
  fixed, held, current, available, blocked, deferred and updated sources.
  A failed discovery or deferred input does not prevent an unrelated update
  on an otherwise admissible baseline. `--check` and notify inspect metadata
  only; transitive checks require staging on apply. No partial lock is built.

## Transaction and recovery

The updater snapshots Git-tracked working bytes, including unrelated local
edits, outside the checkout. Keep secrets and private overlays out of Git.
Linked files, submodules and common private filenames are rejected. The
default `admitCommand` is `[ "office" "policy" "admit" ]`; it receives the
staged directory and `--json` and must exit successfully with `ok: true`.
For a floating input it first sees the **new** revision without a NAR hash,
with `--before-prefetch=NODE`. This preliminary gate must approve source,
reachability and age. The default returns `prefetchAllowed: true, ok: false`
only for this stage. A custom command must explicitly approve that stage.
Only then does Nix prefetch the exact revision. The updater reads its lock as
data and merges the subtree without evaluating it or fetching dependencies.
Full admission, including the new NAR hash, must return `ok: true` before build.
It reads [the entire locked input policy](acquisition.md), including transitive
module releases, package locks and image ledgers. Eligible trees missing from
the store can be prefetched at this point. Pending observations defer an input
with its path and the latest eligibility time; a hard refusal blocks it and
restores the preceding staged lock. **The seven unsupported collection pins
(AWS CLI and six [ROCm packages](amd.md))
currently prevent every consumer of this revision from advancing**, even a
pin-only update or a profile with those tools disabled. `--check` does not
establish that a selected update can pass admission. The build uses explicit signed-cache settings and
forbids lock changes.

Preflight checks identity, service/job topology, tool executables, pin
selection and the OpenCode executable version and password file. Optional
`preflightCommand` receives the candidate generation path. Use it only for
read-only checks. The updater roots the old generation and approved units,
records active invocations, activates the built candidate, then reconciles
managed systemd services. Stopped services stay stopped. Active `restart`
services with changed definitions need a new verified invocation. A `hold`
keeps the approved unit and verifies that version's PID, configuration and
loaded contributions. A pending hold is visible even after the last update;
adopt with `office up --upgrade` outside the service.

The updater compares HEAD, index and tracked contents again before writing.
Only changed updater-owned files (`pins.json` and `flake.lock`) are committed,
using Git's path-limited commit. `commit = false` leaves the verified edits
for review; commit them yourself before the next run. Keep unrelated local
edits for reproduction too: the Git commit does not include them. Private
`<stateDir>/updates/` stores `last.json`, `history.json`, successful source
snapshots and receipts, generation roots and the latest rollback roots.
Approved unit roots remain independent. Retention applies only to updater
generations, not unrelated Home Manager profiles or user-owned roots.

| Failure | Result |
| --- | --- |
| Too young or no eligible change | `deferred` or `current`; no build |
| Dirty pin or lock, concurrent checkout edit | `conflict`; no overwrite, rollback if already activated |
| Admission, metadata, build or preflight | `blocked` or `failed` with phase; old profile and services remain |
| Notification command | `delivery failed`; no application |
| Activation, service verification or persistence | Restore previous generation, approved definitions and service states, verify again; `failed, rolled back` or `conflict, rolled back` |
| Restore failure or interruption during switch | Both roots and `transaction.json` retained; intervention required |
| Retention failure after commit | `updated, retention failed`; verified switch persisted; inspect the transaction and roots before resuming |

If `.updates.recoveryRequired` is true, check for a running update first.
After interruption, inspect `transaction.json`, its generation directory,
`office status`, the Git diff and the manager's unit definitions. Do not
discard the roots. From a terminal outside Office, restore the recorded
previous generation with its `activate` if needed. Compare the recorded
approvals before using `office up --upgrade`: the previously approved unit
may itself have been held. Reconcile owner edits manually, verify live
services and only then archive the transaction record outside the updates
directory. There is no automatic replay after process death.

Rollback does not rewind mutable data, databases, credentials, external
providers, Compose state, repository changes, arbitrary activation effects or
already-fired jobs. Do not use automatic updates for irreversible migrations.

## Verification

```sh
NIX_OFFICE_STORE=nix-office-update-test nix/tests/run.sh update-admission update-discovery update-input update-lock update-transaction update-manager
```

`update-admission` supplies discovery metadata for the reviewed 2.5.1 release,
rejects an altered digest and exercises the default admission command, build,
activation and commit from 2.5.0. Its disposable helper models the missing
checksum authorities with fixture observations; neither OpenCode digest is simulated.

`update-input` runs `office update --timer` against a loopback TLS forge serving
real Git history and archives. It checks the before-prefetch gate, Nix archive
fetch, rejected module pin and unchanged checkout, graph import, full admission,
pending module release and transitive revision at 72 hours minus 1 ms and at
eligibility, frozen build, activated file contents and sole lock commit. It uses
fixture observations, a controlled clock and a test checksum endpoint. This
demonstrates the transaction, not live upstream readiness.

Discovery uses a loopback metadata fixture and backdated local Git history.
Lock persistence uses a local Git input, a Nix-generated lock change and
a frozen rebuild. A controlled clock exercises admission of a changed transitive graph. Transaction tests use a version-printing fixture and
fixture admission.
The offline QEMU guest uses fixture admission, a local TLS metadata authority and prebuilt,
hashed OpenCode 2.5.0 and 2.5.1 Home Manager generations. Its minimal flake
selects prebuilt outputs; the guest does not fetch releases or use accounts.
It checks manual and automatic upgrades, a hold through a crash, automatic
restore on a missing skill, an explicit rollback, timer catch-up, overlap
refusal and successful and failed notification delivery.

## Not verified here

Real upstream automatic discovery and admission together, a physical WSL reboot/linger, production notification
delivery and recovery from machine failure. Run `office update --check`,
`office update` and `office status` in a disposable, policy-configured
consumer before considering deployment. A fixture admission verdict is not
evidence that production acquisition is permitted.
