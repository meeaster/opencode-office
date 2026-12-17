# Acquisition controls

Run the **trusted, applied** `office` before running Nix on a new candidate. Review code
and pins as files first. A lock, a signature and a malware verdict answer different questions.

```sh
office policy admit ./candidate --json
office policy admit ./candidate --verify-metadata
office policy check
```

Admission parses the consumer's `flake.lock` without importing candidate code.
It checks `pins.json`, `nix/policy/` release and ledger data and the Office tool
locks in the consumer **and in every locked input**, including third-party
modules, transitive nodes and non-flake sources. Diagnostics name the lock node.
`check` instead reads the applied record.

After checking effective Nix settings and Git identity, the helper computes the
standard `source` store path from the recursive SHA-256 (`narHash`) and checks
local store validity. It can report the contents of an already local tree even
when Git age is pending; this never grants eligibility. Only for an eligible
revision missing locally does it run `nix flake prefetch --json` on the exact
revision, requiring the returned hash and store path to match. Neither operation
evaluates outputs or builds the candidate. It rejects linked policy paths and
unsupported input subdirectories, submodules and LFS. The store and daemon
are trusted. The gate covers the declared formats below, not arbitrary downloads
hidden in code. Listing a third-party flake in `sources.flakes` trusts its own
Nix fetches: without Office policy files those fetches are not inspected.
Collection releases must match `nix/policy/releases.json` at evaluation,
including dependencies. Only a consumer's exact `pins.json` OpenCode recipe
can introduce a new release outside this list. `--screen` writes only the root ledger; screen changed module
locks separately before consuming them.

Selection depends on arbitrary Nix expressions. Admission therefore requires
**the entire input** to pass, even for a consumer that disables every affected
tool. This conservative refusal applies to automatic updates too.
Both exit successfully only when required checks pass. JSON has `ok`, `paths`,
`blocked` (unavailable operations, even if not requested), `traffic` (metadata versus downloads), and `reasons` (failed
checks). A blocked operation is not a failure for an office that doesn't request it.

## Evidence by path

| Path | Required controls and evidence | Boundary |
| --- | --- | --- |
| Flake inputs | `source-approved`, `locked` revision and narHash, `age` from a forge event or first observation | Git author/committer dates and `lastModified` never establish eligibility. Local Git must be explicitly approved; first observation checks for the exact commit without lazy fetching. |
| Nix substitutes | `signed-cache` policy: only `https://cache.nixos.org/`, published cache key, `require-sigs=true`. Empty substituters stay empty. | Inspect ambient and explicit client settings; the system administrator must also enforce daemon policy. Content-addressed paths are exempt from Nix signatures. No per-source age or screening claim for nixpkgs and its own transitive sources. |
| Direct releases | `source-approved` HTTPS directory, `locked` SHA-256, `age` from verified GitHub asset metadata or an eligible exact observation | See [release declarations](../../nix/policy/releases.json). GitHub release verification checks the release timestamp and asset URL, age and digest. Unknown or unsupported live authorities fail verification. Nix checks bytes when realizing the derivation. No Socket verdict. |
| Git archives | Approved codeload path, content hash, independent evidence for full revisions | Commit dates in old pin descriptions aren't used. A missing observation blocks the path. |
| Office npm and Cargo | `source-approved`, `locked`, `age` from registry publication, `screened` by Socket Firewall at admission for these bytes | [Receipts](../../nix/policy/ledger.json) include transitive lock entries. The Nix fetch of hash-identical bytes isn't a second screening. |
| Compose `up` | Explicit registry, exact `@sha256:` image, sealed trusted ledger and aged registry observation | Checked on the selected definition including held groups and overrides before hooks or engine. Only [closed inline builds](services.md) with admitted bases are supported. Includes, extensions and unadmitted images are refused. `down` still works. |
| Executor | Setup and checking installed apps are separate from deployment | `apps deploy` refuses before the API, including catalog and server-side dependency installs. |
| Office pre-commit | Only `local` or `meta`, language `system` or `unsupported` (implicit system for built-in meta hooks), no additional dependencies | The dispatcher validates and runs one snapshot. Remote hooks and installing languages are refused before pre-commit runs. Review local commands separately. |
| Workspace | `usage = "workspace"` for editable content only; existing origin checks, no age requirement | For scripts, hooks, plugins, code built, sourced, placed on PATH or delivered to agents use `usage = "executable"` or `usage = "both"` when also reading as content. Require an approved HTTPS GitHub reference ending in `.git`, exact 40-hex `ref`, independent age and clean checkout. Mutable executable repos refused. Prefer an admitted flake input for delivery. |
| Owner-installed applications | `owner-installed`: observe installed Claude, Hex, system Chrome and Deadbolt versions, no Office screening claim | Claude launch disables self-update. Claude, Codex and Hex wrappers scan arguments (Claude continues past `--`; Hex also refuses `check-for-updates`) for installer, update, plugin and download operations, including `--plugin-url`, `--file`, teleport and local model pulls. Only Claude treats a keyword immediately after `-p` or `--print` as prompt text, and only before `--`. Deadbolt installation is blocked. Hex can check an already active model. `office-deadbolt register` can register the bridge when the CLI, browser extension and its native host are already configured; vendor installation stays blocked. No Windows vendor download authorization. |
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
by the **exact** image string. `releaseDate` and `metadata` are declarations only.
Review the full set separately in the trusted profile (`imageLedger`); an
untrusted candidate cannot authorize its own images. Recompute `sha256sum
nix/policy/ledger.json | cut -d' ' -f1 >nix/policy/ledger.sha256` after a reviewed
edit. Even an image-only ledger needs the seal and the exact trusted records.
Use the same private state directory for admission and runtime.

For an input building its own tool, `{ source = "local"; inherit version; }`
requires a same-name locked flake input and inherits its Git checks.

## What the clocks prove

| Evidence kind | Verified fact | Limit |
| --- | --- | --- |
| `registry-publish-time` | npm registry `time[version]` and matching `dist` URL/integrity, or crates.io sparse-index `pubtime` and checksum; captured during screening | No claim about the upstream source commit or future safety |
| `github-release-api-time` | GitHub API published release time plus asset creation time, exact asset URL and SHA-256 digest; **both** times must clear the floor | Not a tag date, source archive time or an OCI upload time |
| `forge-event` | GitHub Actions run creation in the approved repository at that head SHA, or GitHub PR merge time for that base repository and merge SHA; separately verified ancestry | The event establishes existence, not how long the commit was on that branch or whether it passed CI |
| `first-seen` | This installation observed the exact revision, URL + SHA-256 or registry digest at the approved source, then waited the whole interval | Not the original publish time; requires protected state and a trusted clock |
| `first-seen-pending` | Observation exists but the interval has not elapsed. `eligibleFrom` is the earliest UTC retry time at this policy floor | No `age` class; admission fails until eligible |
| `declared-unverified` | A declaration only, or required confirmation unavailable | No `age` class. Waiting on a declaration alone never helps |

The approved ref is `nixos-26.11` for NixOS/nixpkgs, `release-26.11` for
nix-community/home-manager and default `HEAD` otherwise. The GitHub compare
API must report the revision behind or identical to that ref, with the exact
revision as merge base. Shared fork-network presence and an Actions run alone
are insufficient. Local Git requires an ancestor of HEAD with lazy fetching
and replacements disabled. Reachability is as of verification, not forever.
[Verified snapshots](../../nix/policy/verified.json) in the trusted helper are
generated by [the verifier](../../nix/policy/verify.ts) using the same API checks.
To refresh, run `bun --no-install --no-env-file nix/policy/verify.ts` on reviewed
sources, require exit zero and review its JSON before replacing the trusted file.
`--verify-metadata` queries the authorities again. Unknown GitHub assets need
a live match; an unavailable verifier never promotes a declaration.

Admission observes Rust's exact upstream `.sha256` sidecar or a successful HEAD
on browse's hash-addressed URL. The latter proves the source advertised the
hash in the path; Nix still verifies the bytes. For OCI it uses a registry
manifest HEAD by digest and requires the matching `Docker-Content-Digest`
(anonymous token requests for GHCR and Docker Hub). No layer download or
signature claim. Observations live in `<stateDir>/admission/first-seen.json`.
The command never pre-ages them. Losing state restarts the wait. Applied
`check` only reports existing observations; it cannot start the clock.

The 99 screened archive paths include the TWG Linux npm package. Its extracted
binary must also match the publisher’s SHA-256. Baku’s `style-pack` uses the
[exact revision](../../nix/modules/baku/style-pack.nix) with forge-event age
evidence, not a mutable tag or a Socket verdict.

**35 machine tools are required; 34 are individually admissible today**
with the reviewed evidence. Rust awaits its six first-seen clocks. AWS CLI
is a separate provider requirement, outside those 35, blocked pending the
owner’s decision on its 2.40.4 floor. A functional pass for AWS CLI or ROCm
is fixture evidence only. The harness labels the exact files it realizes
under simulated authority; no such pass admits the collection.

AWS requires CLI 2.40.4 or newer. The locked `awscli2` is 2.36.31 and
its Python `awscrt` is 0.36.2, below the 0.38.1 required to build 2.40.4.
The ZIP’s Last-Modified date is not independent age evidence.

**Currently blocked:** the AWS CLI ZIP lacks an approved digest and age
verifier. The [ROCm verifier](amd.md) covers comgr, hip-runtime-amd,
hsa-rocr, rocm-core, rocminfo and rocprofiler-register, but refuses all six
until the AMD signing key is independently validated. No ROCm clock starts
while the key is untrusted. Browse and the six Rust archives start pending.
These seven unsupported and seven pending pins block **every consumer of this
collection**, even after the consumer's Git and image waits finish. Only the
seven pending pins can mature with the current trust policy. Unsupported URLs
remain blocked even with an old first-seen record. `admission-cli` exports the
real `policy-admit.json` refusal and checks that distinction. `integration-all`
exports an applied `policy-check.txt`, not a passing admission. Functional
fixtures (`tools-compat-full`, `integration-all`, update rehearsals) model
checksum authorities for seven exact pins and use isolated fixture observations;
their passes are not real admission evidence. Also blocked:
remote or installing pre-commit hooks, unreviewable Compose builds and
unadmitted images, Executor catalog and deployment, Hex model installation,
vendor installers, Claude native installation/upgrades and runtime pip/uv acquisition.


[Provisioned Claude](agents.md#provision-claude-code) uses the standalone
`@anthropic-ai/claude-code-linux-x64` npm package (no transitive dependencies
at 2.1.331). Registry publication and Socket receipts cover that exact tarball,
not the vendor download or every Claude platform. Interactive Zsh reuses the
same sfw release as the admission toolchain; its own GitHub digest and release
age are not a Socket verdict.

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
or matching the exact bytes of a separate local observation under `<stateDir>/admission/receipts/`. Re-screen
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
