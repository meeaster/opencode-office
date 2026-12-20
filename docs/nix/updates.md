# Verified updates

Keep the configuration in Git. Commit `flake.lock`.
Locked nixpkgs packages advance with their input. Upstream selections share
one generated `tools.lock.json` beside `flake.nix`; set
`office.toolsLock = ./tools.lock.json;` and pass `inherit inputs;` to `mkOffice`.
Standalone profile admission also accepts a different regular file within
the consumer flake. It rejects symlinks and compares its bytes with the
evaluated `office.toolsLock`. The updater and status use the root location.
Remove the old OpenCode `pins.json` when adopting this format.

Staged updates use the same [owner input reviews](acquisition.md#review-owner-code)
as admission. A tool update can reuse the exact reviewed local inputs.
Discovery never grants ownership, changes a local input or waives the
review of automatic source and lock changes. A pending input can stop
admission before tool selection; see the input delay in the update result.

### First lock or changed selection

Review the local modules and locked inputs first. From a trusted checkout
with the reviewed input trees already present, project the selected tools
without forcing their packages. This works before upstream pins exist. Use
the reviewed Office helper (for example the one from an installed minimal
profile). Generate a proposal **outside the checkout**:

```sh
stage=$(mktemp -d)
nix eval --offline --no-update-lock-file --json .#officeSelections.personal >"$stage/profile.json" &&
OFFICE_MANIFEST="$stage/profile.json" office update --lock >"$stage/tools.lock.json"
```

`--lock` is metadata-only. It emits a complete proposal for the projected
profile and system, including exact holds. It neither edits an existing lock
nor merges selections from other profiles. Use a separate disposable checkout
for initial admission, testing and review before adopting the lock. Copy the
proposal there, track it with Git, then run `office policy admit .#personal
--json` using a trusted helper and full manifest. Only after admission succeeds,
build the frozen profile and switch. For routine updates use `office update`
below; it keeps other locked entries, stages changes and verifies the switch
before writing anything back.

### Scheduling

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
The oneshot waits for the updater and reports its exit status. Home Manager
switches the `~/.local/share/office/update-job` launcher rather than replacing
the running service definition during activation. Inspect
`systemctl --user status office-<name>-job-office-update.service` or
`journalctl --user -u office-<name>-job-office-update.service` for failures.
Another firing while a switch owns the lock is refused.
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

Interactive updates print a short summary. Use `office update --check --json`
or redirect stdout for the full result. `--lock` always prints the lock file.
GitHub API metadata requests use `gh auth token --hostname github.com`
once per helper process when available, otherwise anonymous limits apply.

With no configured directory, run manual commands from the configuration
root. Applying updates requires the actual active Home Manager profile, not
an `OFFICE_MANIFEST` override. It refuses calls from a managed service and locks
per office without waiting. Owner-installed Claude is outside this updater;
no native agent updater is called.

## What can advance

* Discovery reads only each selected upstream recipe's `recipe.json` from the
  applied collection. GitHub release tags and asset names come from its asset
  template; npm uses registry metadata for the platform package. The helper
  checks stable versions, consumer floors and holds, publication time and
  (on GitHub) asset creation time against the strictest applicable age, at
  least 72 hours by default. Discovery respects `office.tools.<name>.minAgeHours`
  for that release. It skips too-young releases and tries older candidates.
  GitHub discovery reads ten releases at a time, newest pages first. It stops
  at an eligible release, the current pin (unless targeting a hold), or the
  end of the feed. An unresolved search after 20 full pages blocks that tool.
  Each page gets one immediate retry on HTTP 5xx or timeout.
  Missing digests or unexpected publisher URLs block discovery. No payload is
  fetched here. The sorted lock records versions, publisher times, URLs and
  SRI hashes, never private observations or screening receipts.
* `office status --json | jq .tools` shows the applied source, selected and
  held versions, latest metadata-eligible version when known and reasons.
  A check or notification is provisional: only admission can authorize the
  bytes. A refused batch keeps the whole previous tool lock. See
  `.updates.last.outcomes` for individual inputs and `.updates.last.reason`
  for failures later in the transaction.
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
* No root floats by default. The collection's fixed nixpkgs and Home Manager
  revisions need a reviewed change. Other refs, local Git, consumer overrides,
  missing/unsupported upstream locks, custom derivations, OCI images and
  workspace updates require separate owner action.
* `.updates.last.outcomes` lists each requested source independently, including
  fixed, held, current, available, blocked, deferred and updated sources.
  A tool publisher's HTTP 429, 5xx, timeout, connection reset or DNS failure
  appears as `retry: publisher metadata: …`. The pin stays in place until the
  next run. Other eligible updates can proceed. Hard discovery and admission
  refusals block the whole run, even with another update available. `--check` and notify inspect metadata
  only; transitive checks require staging on apply. No partial lock is built.

## Transaction and recovery

The updater snapshots Git-tracked working bytes outside the checkout.
Keep secrets and private overlays out of Git. Linked files, submodules and
common private filenames are rejected. **Automatic** switches require an exact
match to the active generation's retained flake source, including content,
file set, executable bits and both locks. After editing a module, review and
switch the configuration manually before relying on the timer. Floating
input changes also require the SHA-256 of the resulting complete `flake.lock`
in the applied `office.update.reviewedLocks`. A refusal reports the digest;
review the exact revisions, tree hashes and transitive graph before approving
it. This approval does not supply missing admission evidence. An explicit
manual apply can include tracked local edits; review them first.

The default `admitCommand` is `[ "office" "policy" "admit" ]`. For a floating
input the preliminary `--before-prefetch=NODE` gate checks source, reachability
and age before Nix can prefetch that exact revision. It must return
`prefetchAllowed: true`. The helper merges the input's own lock as data.
Full admission receives the immutable staged source as `DIR#PROFILE --json`
and must exit successfully with `ok: true` and a positive verdict for each
upstream selection. [Admission](acquisition.md) checks the selected closure,
independent artifact age, source approval, integrity and required screening
before staging payloads. Review pending or refused reasons in status.
The frozen build runs offline on the same store snapshot. Before activation the updater compares its output with the single `profile <name>` row’s `evidence.outPath`; missing or mismatched results fail closed. A missing input or
build dependency can still fail the build; prepare the approved store first.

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
Only changed updater-owned files (`tools.lock.json` and `flake.lock`) are committed,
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
NIX_OFFICE_STORE=nix-office-update-test nix/tests/run.sh update-modes update-admission update-discovery update-input update-lock update-transaction update-manager
```

`update-admission` supplies discovery metadata for the reviewed 2.5.1 release,
rejects an altered digest and exercises the default admission command, build,
activation and commit from 2.5.0. Both releases require genuine admission before building.

`update-modes` uses fixture GitHub/npm metadata and a refusing admission
command to exercise generation, replay, modes, review, status and unchanged
working bytes. It also checks the evaluated automatic policy.

`update-input` runs `office update --timer` against a loopback TLS forge serving
real Git history and archives. It checks the before-prefetch gate, Nix archive
fetch, rejected module pin and unchanged checkout, graph import, full admission,
pending module release and transitive revision at 72 hours minus 1 ms and at
eligibility, frozen build, activated file contents and sole lock commit. It uses
a fixture adapter to the graph-only gate, fixture observations, a controlled
clock and a test checksum endpoint. This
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

## Terminal progress and logs

Interactive commands show progress on stderr. Redirected output, `--json`
and timer runs omit terminal framing. Nix build, prefetch and service-root
diagnostics go to a timestamped private file in `~/.local/state/office/logs/`
(`logs/` inside a custom `stateDir`). A failed Nix command prints its log path
and last 20 lines. Use `office --verbose update` or `OFFICE_VERBOSE=1` to see
diagnostics as they arrive.

### Shared workspace

Set `office.update.workspace = { repository = "/home/dev/work"; ref = "main";
paths = [ "flake.nix" "flake.lock" "tools.lock.json" "modules" ]; };`
and set `office.update.directory` to an initially absent candidate under an
existing private directory. Keep `commit = true`. The updater exports committed
blobs and executable bits from the local branch, checks literal Nix paths and
records the revision, paths and NAR hash in the update result. Include all local
assets; computed paths still need profile evaluation. The sibling `.nar` file
guards the disposable candidate. Move a previous checkout aside before adoption.
The timer still compares the export against the reviewed generation.

### Apply local edits

With the shared workspace configured in the active profile, commit your
skills, plugins, modules or `office.nix` changes on the configured local branch.
Include every file the flake needs in `paths`. Staged, unstaged and untracked
changes under those paths block apply. Other work can stay dirty.

```sh
office apply --check         # export, admit, build and preflight without switching
office apply                 # repeat the checks, then activate if needed
office apply --check --json  # structured result on stdout
```

Both commands refresh the disposable export under the updater lock. They skip
release discovery, lock changes, commits and pushes. The default admission
command receives `--offline` and requires local inputs, evidence and selected
tool payloads. A custom admission command must honor this flag. If anything
is missing, review and admit the inputs separately before retrying.

An identical generation reports `already current`. A switch uses the usual
service policies, readiness checks and rollback. An unchanged running OpenCode
unit stays up. Use `office status` to check for pending service changes.

### Publish workspace updates

After readiness `office update` commits only admitted lock changes with a temporary
index and a conditional branch update. Concurrent branch movement blocks the
transaction. When the configured checkout is on that branch, only changed
lock paths advance in its index and working tree. Staged or unstaged edits to
these paths block publication with `blocked: lock files locally modified`.
Other paths and checkouts stay untouched. Set `workspace.push` to
a remote name to push normally after local success. On push failure the applied
generation and local commit remain; reconcile the remote before retrying.

Publication requires the configured branch checked out in the configured
repository. A prepared Git ref transaction and the worktree's index lock
exclude checkout and staging while the helper exchanges only changed lock
files. A late edit blocks publication. After an interruption, stop writers,
confirm the updater and Git transaction have exited and inspect
`$(git rev-parse --git-dir)/office-publication/receipt.json` alongside the
updater transaction. Keep a backup. From the matching collection, use
`bun --no-install -e 'import {recoverPublication} from "./nix/helper/update-publication.ts"; recoverPublication(process.argv[1])' /absolute/workspace`.
This completes the index for the committed ref or restores captured files
for the old ref. A foreign lock or conflicting edit needs manual reconciliation.
Check the active generation against the recovered commit before clearing
any updater transaction. Never discard an index lock blindly.

An owner migration can run inside the same transaction using
`withUpdateLock` and `switchReviewed` from `nix/helper/commands/update.ts`.
Use the current manifest, a separate staging directory and an empty private
recovery directory. Pass only explicitly approved active service IDs to
restart. The helper admits and builds the immutable source, protects the old
generation and approvals, activates, reconciles timers and services, and
requires the supplied verification callback to succeed. A failure restores
the previous profile and approvals. Keep external state changes and recovery
under the same lock. This entry point does not discover new releases.
