# Bootstrap a dedicated Linux account

This is a **disposable-host rehearsal**, not permission to migrate a working account.
It builds the empty `personal` Home Manager generation for the current account.
It stops before activation. A consumer flake, including one importing this collection,
still needs [full admission](acquisition.md). Unsupported releases elsewhere in the
collection still block that path.

## From Windows or Linux

1. Start with an approved x86-64 Linux image. For WSL, use WSL2 and a fresh
   distribution, e.g. from PowerShell with an already reviewed, local Ubuntu
   rootfs: `wsl --import OfficeTrial C:\WSL\OfficeTrial C:\Images\ubuntu.tar --version 2`.
   Use an image provisioned with an ordinary sudo-capable account, CA roots,
   Bash, GNU coreutils, grep, sed, find, diffutils, Git, curl, tar and xz.
   Launch `wsl -d OfficeTrial -u dev` (substitute that account). Supplying Windows,
   WSL, an approved base OS and the reviewed checkout is a trust prerequisite.
   A stripped image missing these tools is blocked; no automatic apt download.
2. Use the Linux filesystem. Keep the checkout separate from the workspace,
   your home non-writable by others, the clock accurate and the checkout clean.
   Use ordinary ASCII paths without spaces. Place the independently reviewed
   Git checkout at `~/office-collection`. Review `git rev-parse HEAD`, the
   bootstrap, the flake and lock, helper, modules, policy and verifier snapshots
   **before executing anything**. No unreviewed clone, branch fetch or candidate
   is an input to this script. Use the same commit and location through rollback.
3. In a fresh login with no Nix or XDG config overrides, run:

   ```sh
   cd ~/office-collection
   nix/bootstrap/install plan
   nix/bootstrap/install apply
   ```

   `plan` reads local files only. Check the paths, revision, exact release and
   SHA-256, HTTPS cache, key and settings. The first consent creates private
   state and observes the official checksum. Expect a **nonzero** exit with
   `first-seen pending` and `eligibleFrom` in UTC. Wait until then. A second
   `apply` before the deadline cannot download the archive. No receipt from
   another machine, research query or test counts.

   ```sh
   cd ~/office-collection
   nix/bootstrap/install apply
   nix/bootstrap/install verify
   nix/bootstrap/install apply
   ```

   Consent separately to (a) downloading and verifying the tarball, copying
   [nix.conf](../../nix/bootstrap/nix.conf), `sudo /bin/mkdir -m 0755 /nix`
   and `sudo /bin/chown "$(id -u):$(id -g)" /nix`, and running the embedded
   installer as yourself; (b) trusting the reviewed seed commit and building
   its three roots. Read the plan first if supplying `--yes` after the verb;
   it answers those prompts only. Sudo may still require authentication.
   The last apply verifies existing outputs. No shell startup file changes.
4. Inspect the result. In a **separate shell** (keep the original clean for
   `verify`, `apply` and `uninstall`):

   ```sh
   b="$HOME/.office-bootstrap"
   export PATH="$b/runtime/.nix-profile/bin:$b/helper/bin:$b/manager/bin:$PATH"
   export NIX_USER_CONF_FILES="$b/nix.conf"
   export OFFICE_MANIFEST="$b/generation/home-files/.local/share/office/current.json"
   cat "$OFFICE_MANIFEST"
   office status
   home-manager --version
   ```

   Review activation separately. For a **different** profile, run
   `office policy admit /absolute/path/to/config --json` with this trusted
   helper first; stop on any error, including pending observations. Do not
   use the bootstrap to run the candidate. Follow [the consumer
   instructions](README.md#start-with-no-agents) after admission. Unset
   `OFFICE_MANIFEST` before using an activated generation's own helper.
   Actual activation, accounts, secret identities and changes to host services
   require the owner's approval and their own rollback.

## Trust and release evidence

This targets **one trusted user** per distribution. Systemd is useful for
services but does not require a Nix daemon. Single-user Nix makes this account
the store administrator; builds have the user's authority. Never share that
store across trust boundaries. Multi-user Nix would need privileged build
users, daemon units, system config and a different uninstall contract. The
script refuses foreign installations, conflicting config and changed receipts.

[The pins](../../nix/bootstrap/pins.json) are sealed in the reviewed script.
The official [Nix 2.36.0 archive](https://releases.nixos.org/nix/nix-2.36.0/nix-2.36.0-x86_64-linux.tar.xz)
has an [upstream SHA-256 sidecar](https://releases.nixos.org/nix/nix-2.36.0/nix-2.36.0-x86_64-linux.tar.xz.sha256).
`releaseDate` is the archive's HTTP Last-Modified declaration, **not age
evidence**. Admission uses the same first-seen rule as Rust sidecars: a direct
HTTPS match for this exact URL and digest, protected local observation, then
at least 259200 seconds. After the wait, verify bytes before extraction.
Use the archive's `install --no-daemon --no-channel-add --no-modify-profile`,
never an unpinned web installer. No release signature or Socket verdict claimed.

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

## Withdrawal

Before any other use, in the original shell, run:

```sh
cd ~/office-collection
nix/bootstrap/install uninstall
```

The receipt names the dedicated `/nix` tree (with matching owner marker),
private `~/.office-bootstrap` files, runtime home and three output links.
`seen` binds the timestamp to the URL and hash. An inventory seals paths,
inode metadata and symlink targets without following links. Consent removes
only pristine dedicated trees and named files; sudo only removes the empty
`/nix` directory. No other Nix process may run concurrently. Withdrawal also
forgets the observation. A subsequent installation waits again.

Retry `apply` after interruption at the verified installer checkpoint, or
`uninstall` there. If interrupted inside a mutation, the checkout changed,
another program has used the store, a file was edited, or verification failed
before a complete inventory, stop and inspect the receipt. The script refuses
ambiguous ownership. Restore the disposable host snapshot rather than deleting
a shared or changed store. It cannot undo activation or mutable application data.

## Optional rootless Docker

For a separately admitted consumer, import the opt-in module in `office.nix`:

```nix
{ inputs, ... }: {
  imports = [ (inputs.office.outPath + "/nix/bootstrap/rootless.nix") ];
  office.rootlessDocker.enable = true;
}
```

Before activation, approve systemd in WSL (`[boot]` / `systemd=true` in
`/etc/wsl.conf`, then `wsl --terminate OfficeTrial` from Windows and reconnect).
Confirm `systemctl --user status`, `unshare -Ur id`, writable `/dev/net/tun`,
cgroup v2 delegation, overlayfs and bridge/netfilter support. The OS administrator
must provision root-owned setuid `/usr/bin/newuidmap` and `/usr/bin/newgidmap`
and non-overlapping ranges of at least 65536 IDs for the account in **both**
`/etc/subuid` and `/etc/subgid`. Nix store copies cannot supply setuid privilege.
Approve `loginctl enable-linger "$USER"` separately for unattended operation.
No changes to these prerequisites or security profiles are automated.

Activation supplies the locked engine, RootlessKit, slirp4netns, local client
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

Preflight `nix/tests/run.sh --plan bootstrap-seed bootstrap-recorder` before
`nix/tests/run.sh bootstrap-seed bootstrap-recorder` with the [dedicated
harness environment](README.md#integration-harness). The former scenario
evaluates the seed and engine and checks real Nix settings. The latter uses
a recorder. `nix/bootstrap/test-container` also preflights and runs the
recorder on the already-local official `docker.io/library/debian:13-slim`
digest in `pins.json`, `--pull=never`, network disabled, UID 1000, no
capabilities, read-only root and no `/nix`. No image acquisition or age
claim. Even single-user Nix needs a writable `/nix` at the filesystem root;
this account cannot create it. The fixture substitutes metadata, archive,
time, sudo and builds, records excluded privilege decisions and exercises
the real hash, consent flag, state and cleanup paths. No fixture evidence is
reusable for admission. The real disposable WSL/VM commands above, including
the 72-hour wait and Docker startup, remain unrun.

For a separately scheduled real-closure check, preflight
`nix/tests/run.sh --plan bootstrap-build` then run
`nix/tests/run.sh bootstrap-build`. This realizes all three roots with the
harness's existing Nix client, checks the helper, manifest and Home Manager
executable and leaves the generation inactive. It does not test installation.
