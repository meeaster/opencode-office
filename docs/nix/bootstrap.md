# Bootstrap a dedicated Linux or WSL account

Rehearse on a disposable x86-64 systemd machine. This installs **multi-user
Nix**, then builds the empty `personal` generation with Home Manager and the
Office helper. It stops before activation. This is not authorization to migrate
a working office. A consumer still requires [full admission](acquisition.md);
unsupported releases remain blocked.

## Administrator approval during initial setup

`plan` is local and read-only. Inspect [admin.sh](../../nix/bootstrap/admin.sh)
and the plan. `apply` lists the release checks, administrator actions and seed build, then asks once for `yes`. Installation requires release eligibility.

1. Create root-owned `/nix` and `/etc/nix`. Save account databases and their
   backup files (including shadow) under root-only `/etc/nix/rollback`.
2. Create the system group `nixbld` and four system accounts `nixbld1` to
   `nixbld4` with no login or home creation.
3. Install the pinned Nix 2.36.0 release, root-owned store and database,
   `/nix/office` client link and garbage-collection root.
4. Write root-owned [nix.conf](../../nix/bootstrap/nix.conf). Only root is
   trusted. Use only the official cache and key, require signatures, allow no
   additional trusted substituters, enable flakes and nix-command, disable
   flake config acceptance and registries. Require Linux sandboxing **without
   fallback**, including on WSL2: fail if the kernel cannot provide it.
5. Write `/etc/systemd/system/nix-daemon.service`, reload the manager and
   enable and start the daemon.
6. With `--rootless-docker`, assign this account IDs 1000000–1065535 in both
   `/etc/subuid` and `/etc/subgid`. This dedicated-host path needs the range
   free and the account unassigned.
7. With that option, enable lingering for the account (must be off initially).

This confirmation authorizes **one** `sudo -k` invocation of the reviewed script
from the approved Git object, in a clean environment. The archive arrives on
stdin. No sudoers entry, privileged helper or periodic root setup is installed.
`uninstall` also asks once for the listed rollback. `--yes` answers the script
prompt, not administrator authentication. Allow disk space for the download
in `~/.office-bootstrap/runtime/tmp` and separate root extraction in `/var/tmp`.

The default approval trusts the invoking account: the owner is also the
administrator. The sudo prompt cannot authenticate the script passed to
Bash. Alternatively, the administrator can inspect the approved revision’s
`admin.sh`, save it as `/root/admin.sh` (root-owned, mode 0700, in a
root-only directory), then use `--admin-copy` on apply and uninstall.
`plan` prints the exact Bash-quoted sudo command for installation. Compare
the arguments before approval; let bootstrap supply the verified archive on
stdin after admission. Withdrawal uses the same copy with `uninstall` and
the recorded inventory on stdin. This still trusts the account for the
request and inventory. Remove the copy separately after withdrawal.

The office account is an untrusted daemon client. It cannot write the store
or database. `verify` checks ownership, modes, build identities, installed
config, service state, client trust and both daemon refusals on a real request
with an untrusted cache and key. Evaluating the seed, requesting builds,
checking the helper and Home Manager, later activation, generation rollback
and updates run without sudo. The daemon runs builds as dedicated users.
This does not prove daemon network confinement or independent provenance of
content-addressed paths. Cache presence and hashes alone grant no admission.

## Disposable WSL2 rehearsal (unrun)

Supply an approved local Linux image with systemd enabled (`[boot]` /
`systemd=true` in `/etc/wsl.conf`), a dedicated ordinary account with initial
sudo access, CA roots, Bash, GNU coreutils, find, grep, sed, awk, diffutils,
Git, curl 7.84+ (response header output), tar, xz and local account tools. No OS package download is automated.
For the Docker option the image must also supply root-owned setuid
`/usr/bin/newuidmap` and `/usr/bin/newgidmap`. Start in PowerShell:

```powershell
wsl --import OfficeTrial C:\WSL\OfficeTrial C:\Images\ubuntu.tar --version 2
wsl -d OfficeTrial -u dev
```

Use a clean, independently reviewed checkout at `~/office-collection` on the
Linux filesystem, outside the workspace. Use simple ASCII paths, a home not
writable by others, an accurate clock, no existing Nix installation or config,
and no ambient Nix or XDG overrides. Review the bootstrap, modules, helper,
flake, lock, policy and verifier snapshots **before execution**. On the
reviewed source, the reviewer records these values independently of the
installation; do not generate approval automatically from the target checkout:

```sh
git rev-parse HEAD
git archive --format=tar HEAD | sha256sum
```

Enter that full revision and SHA-256 as a single colon-separated pin. Keep
the same pin, options and checkout through withdrawal. The private receipt
binds them to the user, path and release. A changed revision, content hash
or dirty checkout needs review before evaluation. Nix reads the pinned Git
revision, not local working files.

```bash
cd ~/office-collection
systemctl is-system-running
read -r -p 'Approved REV:SHA256: ' review
args=("$review")  # or args=("$review" --rootless-docker)
nix/bootstrap/install plan "${args[@]}"
nix/bootstrap/install apply "${args[@]}"
nix/bootstrap/install verify "${args[@]}"
nix/bootstrap/install apply "${args[@]}"   # verifies existing outputs
```

In a subshell, inspect the inactive seed:

```bash
(
  b="$HOME/.office-bootstrap"
  export PATH="/nix/office/bin:$b/helper/bin:$b/manager/bin:$PATH" NIX_REMOTE=daemon
  export OFFICE_MANIFEST="$b/generation/home-files/.local/share/office/current.json"
  cat "$OFFICE_MANIFEST"
  office status
  home-manager --version
)
```

The seed includes GitHub CLI from locked nixpkgs alongside `office`. Before
GHCR admission, use `~/.office-bootstrap/helper/bin/gh auth login` if needed
and `~/.office-bootstrap/helper/bin/gh auth refresh -s read:packages` for
[package publication metadata](acquisition.md#what-the-clocks-prove).

For a consumer, use the trusted helper to run
`office policy admit /absolute/path/to/config#personal --json` first. Stop on any
error. Only reviewed sources, revisions and contents can be activated.
Follow [the consumer instructions](README.md#start-with-no-agents) separately.

## Trust and release evidence

[The pins](../../nix/bootstrap/pins.json) are sealed in the reviewed script.
After reviewing a change to `flake.nix`, `flake.lock` or the pins, run
`nix/bootstrap/seal.sh` to rewrite the fingerprints; `nix/tests/runner-test.sh`
fails while they are stale. A changed lock also needs its event times re-verified.
The official [Nix 2.36.0 archive](https://releases.nixos.org/nix/nix-2.36.0/nix-2.36.0-x86_64-linux.tar.xz)
has an [upstream SHA-256 sidecar](https://releases.nixos.org/nix/nix-2.36.0/nix-2.36.0-x86_64-linux.tar.xz.sha256).
`plan` displays the reviewed publication pin without making a network request.
Before installation, `apply` reads [that checksum directly from S3](https://nix-releases.s3.amazonaws.com/nix/nix-2.36.0/nix-2.36.0-x86_64-linux.tar.xz.sha256)
in the `nix-releases` bucket named by [Nix's release uploader](https://github.com/NixOS/nix/blob/2.36.0/maintainers/upload-release.pl).
One HTTPS 200 response must carry the exact 64-byte SHA-256, pinned ETag
and S3-managed Last-Modified time (`2026-11-19T21:00:57Z`). The ETag identifies
the checksum object; it is not the archive hash. The 72 hours elapsed on
`2026-11-22T21:00:57Z`, so a fresh machine can proceed immediately.
The archive's `releaseDate` alone never establishes age.

Missing, changed or young publication evidence stops installation, even on
retry. Only a release explicitly pinned as `first-seen` instead uses a local
clock: `apply` checks the official sidecar and records the exact URL and digest.
If it reports `first-seen pending`, repeat `apply` at or after `eligibleFrom`
(259200 seconds later). Both paths check the downloaded archive before escalation.
The administrator rechecks the archive in a private directory, copies its
store paths and imports its `.reginfo` with the pinned `nix-store --load-db`.
No channel, shell startup file or upstream setup script is run. No release signature or Socket verdict claimed.

The installer pin stays in `nix/bootstrap/pins.json`. Shared release policy
needs its own approved observer for the exact archive and `.sha256` sidecar
before it can admit this pin. Bootstrap observations cannot be imported.

The trusted bootstrap is the reviewed **local root** itself, not an Office
consumer. The sealed [lock](../../flake.lock) and [flake](../../flake.nix)
restrict its inputs to nixpkgs and Home Manager. Their exact revisions and
NAR hashes are frozen; the two event times come from the reviewed
[forge events and approved-ref comparisons](../../nix/policy/verified.json).
`bootstrap-seed` cross-checks them. Re-verify both authorities when refreshing
the seal. Neither Git dates nor a tag confer eligibility. The only outputs
requested are `#office`, `#home-manager` and the empty `lib.mkOffice`
activation package. No selected third-party tool, image, package-manager
archive or user module participates. This is not a passing policy report for
the collection. Substitutes use the one official signing key, `require-sigs`,
no flake config acceptance, no registry or channel lookup; ordinary nixpkgs
sources have the [Nix trust boundary](acquisition.md#evidence-by-path).

## Consumer cutover and restore

Treat a working empty profile, an admitted personal selection and host safety as
three separate milestones. Rehearse with a disposable account, a private copy
of mutable data, isolated ports and no live credentials or scheduled jobs.

1. Record the old checkout revision, dirty files, locks, `home-manager generations`,
   approved and running units, timers, roots and `office status`. Keep the old
   generation rooted. Back up workspace edits, private overlays, identities,
   service databases and volumes separately. Test restoring those backups into
   fresh storage before switching. Avoid two writers to one state directory.
2. Review the exact tracked snapshot, inputs and executable modules; admit
   the chosen profile with the previous trusted controller. Require `ok: true`
   and check all selected tools. A cached source still needs its exact
   acquisition evidence. Verify the registered store paths with native Nix
   against trusted inputs and signed substitutes; stop on unexplained paths
   or verification failures. Do not adopt an existing writable test store.
3. Before host use, demonstrate on the target kernel that untrusted clients
   and dedicated builders cannot change registered paths or the database,
   or inject unregistered entries. Test isolation of the daemon **and** builders
   (including fixed-output builds, DNS, sockets and WSL interop). Separate
   approved acquisition from a network-denied build. A cache-only phase must
   be unable to build even with client `-j1`. Neither `--offline` nor a daemon
   jobs setting enforces that boundary. The development harness has a writable
   store and sandboxing disabled. These host proofs remain outstanding.
4. From outside managed services, build offline, compare the activation path
   with the admitted output and replay it. For an approved switch, quiesce
   old jobs and services, then run the reviewed generation’s `activate`.
   Check `office status`, `office check`, `office repos check` when
   configured, and the timer list. Start approved services with `office up`;
   verify `office check --wait` for OpenCode, endpoints and held versions. Adopt
   changed holds with `office up --upgrade` only after separate review.
5. On failure stop the new jobs and services with `office down`, preserve the
   failed status and journal, restore the matching checkout and private
   overlay, and run the recorded previous generation’s `activate`. For a
   pre-Nix installation restore the old launcher, machine claim and units
   from the machine snapshot instead. Restore changed data from tested backups
   **before** restarting writers. Reconcile original approvals, start only
   previously running services and repeat health, timer and workspace checks.
   See [interrupted updates](updates.md#transaction-and-recovery).

## Withdrawal

**One-step administrator withdrawal is only for an unused installation.**
Removing `/nix` affects **every account on the machine**, including other
users’ profiles and garbage-collection roots. Before activation or other
use, confirm exclusive use of this machine, an idle daemon and no concurrent
changes, then run:

```bash
nix/bootstrap/install uninstall "${args[@]}"
```

The user checks receipt-listed roots and inventory. One separate administrator
invocation checks the matching root marker, device/inode identities, account
file hashes, unit and config. It independently compares the store entry names
against the supplied installation inventory before teardown and again after
stopping the daemon. This cannot detect another profile using existing paths.
It withdraws optional lingering, stops and
disables the daemon, removes its unit, restores account files including ID
ranges, and removes the dedicated store and system config. Only then does the
user delete the private runtime profile, generation links and receipts under
`~/.office-bootstrap`. A pending observation alone needs no sudo to withdraw.
Reinstallation rechecks publication or starts a fresh local observation.

Resume `apply` or withdraw at the verified pre-build checkpoint. The inventory
tracks top-level store entries and private runtime paths, with content checks
outside caches. It does not freeze the daemon’s live SQLite or lock files.
A foreign store, changed account files or changed roots require inspection.
For interruption inside a mutation or drift, restore the disposable machine
snapshot. Uninstall is not generation rollback and cannot undo activation,
system logs, credentials or mutable application data.

### After activation or other use: manual removal

1. Back up mutable data and account settings. Withdraw Compose projects,
   stop Office services and timers, and revert Home Manager changes for each
   affected account while the store still works.
2. Have the administrator inspect all profiles, roots and dependent units.
   If any account still needs Nix, retain the installation. Otherwise stop
   and disable the daemon, remove its unit and reload systemd.
3. Reconcile the dedicated build accounts, group, optional subordinate IDs
   and lingering against current system settings. Never overwrite intervening
   account changes with the saved files. Remove the dedicated store and
   config only after checking backups and confirming no remaining users.
   Remove obsolete bootstrap links, runtime and receipts in the user account.

## Optional rootless Docker

For a separately admitted consumer, import the opt-in module in `office.nix`:

```nix
{ inputs, ... }: {
  imports = [ (inputs.office.outPath + "/nix/bootstrap/rootless.nix") ];
  office.rootlessDocker.enable = true;
}
```

Check `systemctl --user status`, `unshare -Ur id`, writable `/dev/net/tun`,
cgroup v2 delegation, overlayfs and bridge/netfilter support. The bootstrap
option provisions prerequisites only. Activation supplies the locked engine, RootlessKit, slirp4netns, local client
wrapper, Compose and buildx plugins and a Home Manager user unit. This engine
is a host prerequisite: Office calls Compose providers before held services.
Approve its startup independently, before `office up`:

```sh
systemctl --user daemon-reload
systemctl --user start office-rootless-docker.service
docker info --format '{{json .SecurityOptions}}'  # must include rootless
docker compose version
docker buildx version
```

Reserve `$XDG_RUNTIME_DIR/docker.sock` for this engine. Use the generated
client and a clean Docker configuration. Docker image admission still applies.
Host loopback is disabled; `host.docker.internal` connectivity to WSL services
is **unproven**. Do not assume Executor parity. Windows Docker Desktop is
a separate owner decision with Windows installation, licensing and WSL
integration; no vendor download here. Withdraw Compose projects first, stop
the unit, then remove the import/option and switch. Preserve
`~/.local/share/office-rootless-docker` for separate data review.

## Development evidence

Use the [dedicated harness environment](README.md#integration-harness):

```sh
nix/tests/run.sh --plan bootstrap-recorder bootstrap-seed
nix/tests/run.sh bootstrap-recorder bootstrap-seed
nix/bootstrap/test-container  # preflights and runs bootstrap-stage
```

The fast recorder simulates S3 publication, local observation, bytes and time and mutates a
real module in Git. The seed scenario evaluates both profiles without building.
The standalone fixture exports only existing Nix 2.36.0 and Bash closures
from the pinned harness, with registration data. It runs the administrator
script as root in the already-local digest-pinned Debian 13 slim image with
no network, host mounts, sudo or new privileges. From zero capabilities it
adds CHOWN and FOWNER for file ownership/modes, DAC_OVERRIDE for protected
files, SETUID and SETGID to drop identities, and KILL for daemon cleanup.

The fixture substitutes the local gzip archive and digest, simulated checksum
and elapsed time, and a FIFO administrator handoff. It omits Git and setuid
helper prerequisites in slim, records systemd enablement and lingering,
starts the real daemon directly and disables its sandbox **only in this
isolated fixture** because Docker lacks namespace privileges. Accounts,
subordinate IDs, ownership, database registration and daemon override refusals
are real. An ordinary user builds a small offline derivation through the
daemon in place of the full seed. The fixture compares home, system config,
account and lingering files (types, modes, owners, links and contents) and
checks `/nix` disappears. No production observation is created.

The separately scheduled `nix/tests/run.sh --plan bootstrap-build` then
`nix/tests/run.sh bootstrap-build` realizes the full inactive seed with the
harness client. Official release installation with live publication evidence,
WSL systemd enablement, sandbox operation, lingering, real engine startup and
Windows connectivity remain for the disposable rehearsal above.
