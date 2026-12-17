# Acquisition controls

Run the **trusted, applied** `office` before running Nix on a new candidate. Review code
and pins as files first. A lock, a signature and a malware verdict answer different questions.

```sh
office policy admit ./candidate --json
office policy admit ./candidate --verify-metadata
office policy check
```

Admission reads `flake.lock`, top-level `pins.json`, and `nix/policy/` plus the
Office tool package locks. It does not import candidate Nix code. Its only Nix queries
are `nix config show --json` without a flake target. `check` reads the applied record.
Both exit successfully only when required checks pass. JSON has `ok`, `paths`,
`blocked` (unavailable operations, even if not requested), `traffic` (metadata versus downloads), and `reasons` (failed
checks). A blocked operation is not a failure for an office that doesn't request it.

## Evidence by path

| Path | Required controls and evidence | Boundary |
| --- | --- | --- |
| Flake inputs | `source-approved`, `locked` revision and narHash, `age` from a forge event or first observation | Git author/committer dates and `lastModified` never establish eligibility. Local Git must be explicitly approved; first observation checks for the exact commit without lazy fetching. |
| Nix substitutes | `signed-cache` policy: only `https://cache.nixos.org/`, published cache key, `require-sigs=true`. Empty substituters stay empty. | Inspect ambient and explicit client settings; the system administrator must also enforce daemon policy. Content-addressed paths are exempt from Nix signatures. No per-source age or screening claim for nixpkgs and its own transitive sources. |
| Direct releases | `source-approved` HTTPS directory, `locked` SHA-256, `age` from recorded upstream publication metadata | See [release declarations](../../nix/policy/releases.json). GitHub release verification checks the release timestamp and asset URL, age and digest. Unknown or unsupported live authorities fail verification. Nix checks bytes when realizing the derivation. No Socket verdict. |
| Git archives | Approved codeload path, content hash, independent evidence for full revisions | Commit dates in old pin descriptions aren't used. A missing observation blocks the path. |
| Office npm and Cargo | `source-approved`, `locked`, `age` from registry publication, `screened` by Socket Firewall at admission for these bytes | [Receipts](../../nix/policy/ledger.json) include transitive lock entries. The Nix fetch of hash-identical bytes isn't a second screening. |
| Compose `up` | Explicit registry, exact `@sha256:` image and publication record in consumer ledger | Checked on the selected definition including held groups and overrides before hooks or engine. Only [closed inline builds](services.md) with admitted bases are supported. Includes, extensions and unadmitted images are refused. `down` still works. |
| Executor | Setup and checking installed apps are separate from deployment | `apps deploy` refuses before the API, including catalog and server-side dependency installs. |
| Workspace | `usage = "workspace"` for editable content only; existing origin checks, no age requirement | For scripts, hooks, plugins, code built, sourced, placed on PATH or delivered to agents use `usage = "executable"` or `usage = "both"` when also reading as content. Require an approved HTTPS GitHub reference ending in `.git`, exact 40-hex `ref`, independent age and clean checkout. Mutable executable repos refused. Prefer an admitted flake input for delivery. |
| Owner-installed applications | `owner-installed`: observe installed Claude, Hex, system Chrome and Deadbolt versions, no Office screening claim | Claude launch disables self-update; installer/update commands, Hex model install and Deadbolt installation are blocked. Hex can check an already active model. `office-deadbolt register` can register the bridge when the CLI, browser extension and its native host are already configured; vendor installation stays blocked. No Windows vendor download authorization. |
| Python / user package managers | No Office-owned pip lock. Office's interactive firewall wrappers refuse pip, pip3, uv and uvx except for `--version`. | Arbitrary user processes outside the wrappers are outside this boundary. Interactive wrappers aren't Nix build protection. |

`office.policy.minimumReleaseAgeHours` defaults to 72 and cannot be lowered.
`office.policy.ages` raises the floor for named tool consumers. Because admission cannot evaluate which consumers a candidate enables, it conservatively applies the strictest configured consumer age to candidate package and direct-release pins. Extend the
built-in source lists in the **trusted** profile, for example:

```nix
office.policy.sources = {
  flakes = [ "github:example/approved" ];
  releases = [ "https://github.com/example/approved/releases/download/" ];
  registries = [ "ghcr.io" ];
};
office.workspace.references.library = {
  usage = "executable";
  url = "https://github.com/example/approved.git";
  ref = "0123456789abcdef0123456789abcdef01234567";
};
```

Public defaults: NixOS/nixpkgs, nix-community/home-manager and
meeaster/opencode-office; [release directories](../../nix/policy/sources.json);
registry.npmjs.org and the crates.io sparse index and static archive host. No
default OCI registry. For images use `images` in `nix/policy/ledger.json` keyed
by the **exact** image string, with `releaseDate` (UTC RFC3339) and `metadata`
(HTTPS publication record). Review that record against the digest; Office checks
its presence and age, not a registry signature. Build dates aren't publication dates.

For an input building its own tool, `{ source = "local"; inherit version; }`
requires a same-name locked flake input and inherits its Git checks.

GitHub Actions run creation and PR merge times in [git.json](../../nix/policy/git.json)
are forge assertions for the exact revision, not cryptographic proof of publication.
For a new revision, admission queries the approved repository's commit API (or the local object store for an explicitly listed file URL) and
records the first successful exact-SHA observation under
`<stateDir>/admission/first-seen.json`. Retry after the minimum interval.
Losing that record restarts the wait. A trusted clock and protected state are required.

## Screen a changed package set

Use an isolated trusted profile with `office.policy.screening = true;`. Its private
toolchain includes [sfw 1.16.0](../../nix/policy/sfw.json), auto-patched for Nix,
npm and Cargo. Review the upstream checksum and release time before bootstrapping.
Declare direct packages in `nix/policy/packages.json`, published crate locks as
`nix/policy/NAME.lock`, and npm v3 locks in `nix/modules/tools/NAME/package-lock.json` and `nix/modules/desktop/runtime/package-lock.json`.
The [35 required machine tools](tools.md) exclude two intentional removals from the legacy 37: `terminal-control` and `openwiki`. Neither has an admission exception or pending observation.

```sh
office policy admit ./candidate --screen --json
git -C ./candidate diff -- nix/policy/
office policy admit ./candidate --json
```

`--screen` is explicit because it downloads packages and writes the candidate
ledger and checksum. Ordinary admission **rejects** missing or changed receipts.
Review and commit both files. The checksum catches edits; it is not an independent
signature. Ordinary admission accepts only receipts matching the applied Office ledger
or a separate local observation under `<stateDir>/admission/receipts/`. Re-screen
new pins on a second machine. Protect this state with the same care as the profile.

1. Metadata only: read npm `time` and `dist`, or sparse index `pubtime` and
   `cksum`. Verify every exact identity, time and digest before downloading.
2. Fresh private HOME and caches: `sfw --verbose npm pack --ignore-scripts`
   on exact locked URLs, `sfw --verbose cargo info` for root archives and
   `sfw --verbose cargo fetch --locked` after comparing the published locks.
   Verify every downloaded archive against the lock. A yanked version may
   remain in an existing Cargo lock; `cargo info` alone doesn't resolve it.
3. Require the pinned version, protection banner, successful manager exit,
   no reported refusal/outage and all matching files. Remove the temporary tree.
   Evaluation checks lock coverage and integrity before the Nix fetches.

`admission-screen` tests the real proxy's TLS issuer at both registry archive
hosts and child exit propagation. `allowed` means sfw allowed the wrapped
operation. Free does not issue a signed per-file attestation. The fixture tests
reported outages, absent binaries, denial, and a warm ambient cache. No claim
that an undocumented silent upstream failure can be detected from a banner.

## Not verified here

- Real Socket service outage and live malware denial; use a vendor-approved
  benign block test and controlled service interruption in a dedicated test
  network before relying on fail-closed service semantics. No personal account
  or live policy changes are part of the harness.
- Arbitrary Nix expressions, overwritten trust records, hostile same-user
  invocations of Nix/Docker, daemon policy, unlisted builder network access,
  and a third-party module misclassifying a workspace path. The harness is
  container-isolated, not a sandbox or an outbound firewall. Review code;
  don't evaluate untrusted candidates or auto-accept their flake configuration.
- Publication metadata outside supported live verifiers, real Windows apps,
  GPU drivers, third-party accounts, and server-side installation. No gate
  turns these into a screened download.

Reproduce in a disposable checkout with a dedicated volume:

```sh
export NIX_OFFICE_STORE=nix-office-admission
export NIX_OFFICE_OUT="$(mktemp -d)"
nix/tests/run.sh admission-boundaries admission-controls admission-evaluation admission-cli admission-screen
```
