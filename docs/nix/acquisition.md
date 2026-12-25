# Acquisition controls

Use the **trusted, applied** `office` and a reviewed, public-only candidate
snapshot. Run admission before building. A profile selects one Home Manager
activation; a directory alone asks for the conservative author audit.

```sh
office policy admit ./candidate#personal --json
office policy admit ./candidate#personal --verify-metadata
office policy admit ./candidate --json
office policy check
```

## Review owner code

A local Git input you control can qualify immediately. Keep using the
trusted controller's `office.policy.sources.flakes` allowlist. Neither that
list, its applied lock nor `reviewedLocks` asserts ownership. Remote inputs
and unreviewed local inputs still need ordinary age evidence.

1. Outside the candidate, identify the canonical `file:///...` source and
   full commit from your own repository. Review the committed tree and the
   diff from the previous review, including modes, links and dependency
   changes. Check the lock graph separately. Never classify imported or
   vendored software as your code. Establish its eligibility separately;
   if you cannot, do not grant the exception. Office cannot identify copied
   third-party bytes by inspecting a Git tree.
2. For that local source only, inspect `git -C /path/to/repo rev-parse
   'REV^{tree}'` and `nix --offline flake prefetch --json
   'git+file:///path/to/repo?rev=REV'`. Compare `hash` with `nix hash path`
   on the returned `storePath` and with the lock's `narHash`. Review the
   actual files there. Do not generate approvals from candidate locks.
3. Record each decision in the controller user's private regular file.
   An agent may do the review and write the entry once the owner approves
   that revision in the session, after hearing what it changes. The file is
   `~/.local/state/office/owner-inputs.json` (mode 0600, no symlinks,
   outside all checkouts). Example shape, with placeholders:

   ```json
   {"file:///path/to/repo#FULL_COMMIT": "sha256-BASE64_NAR_HASH"}
   ```

   This independent record binds only that input. Changes require a new
   review for immediate eligibility. Remove the entry to withdraw it.
   Protect this file like other controller state; it cannot protect against
   another process acting as the owner.
4. Run `office policy admit ./candidate#personal --json`. Look for
   `owner-reviewed` with the exact `repo`, `rev` and `narHash`, not an `age`
   claim. Admission verifies HEAD ancestry, resolves the pinned Git revision
   offline and hashes the actual store tree before importing candidate code.
   Applied `policy check` repeats this, so keep those repositories available.
   Reviews never authorize another input, a local tool package, a download
   or a transitive dependency. Screening, release ages, fixed outputs and
   [automatic update review](updates.md) remain separate gates.

## Profile admission

1. Check effective Nix settings, approved Git sources, independent eligibility and
   exact revision/NAR hash bindings for **every** `flake.lock` input before
   importing candidate code. A new tree without a binding in the trusted
   helper's Git evidence, applied lock, owner review or reviewed lock digests needs review, even when cached.
   This includes unused flake inputs: keep optional release assets out of
   the evaluation input graph.
2. Evaluate `homeConfigurations.<profile>.activationPackage` and its Office
   selection with restricted, pure, offline Nix, no import from derivation
   and no lock changes. Use a Git root or a clean staged directory. All
   files in a non-Git directory can enter the store. Inspection uses Nix
   2.36 derivation JSON v4 on Linux.
3. Walk the activation's build dependencies. Stop at exact ordinary stock
   derivations independently evaluated from approved nixpkgs without
   candidate overlays. A stock label, a cache hit or an output hash alone
   is insufficient. Compare fixed-output recipes against the trusted
   library or a reconstructed `fetchurl`, including the exact derivation
   and output path. Chromium and the shell font declare only stock source
   and version, checked against locked nixpkgs. Home Manager can use the
   exact stock `nix-direnv` library alongside an independently updated
   `direnv` executable. The shell theme is extracted
   by an independently reconstructed recipe; directly exposing the plugin's
   recursive source still fails. For cloud bots the controller reconstructs
   the preset's single-locale glibc package from locked nixpkgs. Only that
   exact derivation qualifies, not a direct fetch of the glibc archive.
   Explicit archive names come from controller
   release records or screened crate identities, including the exact CDN
   download URL used by nixpkgs for Cargo dependencies. Unknown and unsupported edges fail closed, even if
   hidden in `home.packages` or already in the store. A native package
   outside the recognized stock set can require extending the independent
   stock evaluation. No substitute availability or build success is implied.
4. Check selected release evidence and screened package records, including
   declared dependencies. When Compose is enabled also check the sealed
   consumer image ledger as a group. The runtime checks still apply.
   Neither disabled HIP nor unused AWS catalog entries veto notes.
5. For each selected upstream recipe, bind `tools.lock.json` to the trusted
   tool identity, publisher, system, evaluated version and fixed-output edge.
   The installed controller can authorize the exact primary asset of a
   [listed opt-in recipe](../../nix/modules/policy/default.nix) outside the
   global release directories. Set `office.tools.<id>.source = "upstream"`
   and provide a matching lock. This works on first selection, even when
   the controller still uses nixpkgs for that tool. The candidate cannot
   supply a new publisher, asset template or approval. `office policy check`
   repeats the match against the generation's saved lock entries. Other
   tools, companions, acquisitions and directory audits gain no authority.
   Release tags such as Codex's `rust-v` come from the reviewed recipe's
   asset template. GitHub releases require exact asset evidence before
   download. npm and Cargo recipes require `office.policy.screening = true`
   in the trusted profile
   for cold staging. Validate registry publication, identity and integrity
   before `sfw --verbose npm pack --ignore-scripts` or `sfw --verbose cargo info`
   in a fresh cache. For `oxlint` and `tsrs`, independently select, age,
   screen and stage the exact same-version Linux native binding. Do not
   install other optional packages or run a dependency resolver. TWG also
   requires the versioned Atlassian SHA-256 list, its upload time and a
   match on the extracted executable before patching.

   Wrangler locks a flat Linux x64 glibc runtime graph, including esbuild,
   workerd, sharp and libvips. The controller checks reachability from the
   selected root, [reviewed package names](../../nix/helper/wrangler.ts),
   compatible ranges, exact tarball URLs, SHA-512 and publication times.
   New names, unsupported ranges and conflicting versions require review.
   Each child retains the full dependency age floor, even with a shorter
   root wait. A young dependency can defer a release while discovery tries
   the next older version. Admission verifies the graph before staging any
   archive and saves a graph record under `<stateDir>/admission/wrangler`.
   A contradictory refresh blocks replay until `policy admit --verify-metadata`
   reconfirms that graph. A transient outage fails the refresh and preserves
   the previous verdict. Installed `policy check` requires the verified graph
   and individual screening receipts. Offline admission also requires all payloads. Installation skips npm lifecycle scripts and links the locked
   platform binaries directly. Other npm dependencies
   need a screened package lock. For `cargo-fframes` require the published
   Cargo.lock to match the reviewed one byte for byte after substituting
   only the root package version. Recheck dependency receipts and age;
   a changed dependency set requires a collection review.
   Hash the exact bytes and import with `nix-store --add-fixed`;
   recheck the store path and bytes. Each warm registry file needs its own
   trusted receipt. Evidence lives under `<stateDir>/admission/{assets,npm,cargo}`,
   outside the lock. Only these upstream lock entries are staged here.
   Existing collection `fetchurl` recipes still use the Nix fetch path
   after evidence checks.

For publisher distributions, admission independently reconstructs the exact
archive URL and checksum. Helm, Node and Terraform require the release record
and storage time on the versioned checksum response. Go and Python require
the publisher's file digest and size, the version's release date and a
matching archive HEAD response with its upload time. Use the later clock;
day-only dates clear at the start of the next UTC day. For Rust, require the
versioned distribution manifest with a storage version and matching upload
day, then verify each Linux component and the Windows standard library
against that manifest and their individual checksums. Keep component ages
independent of any primary override.

During a temporary publisher outage, an unchanged, already selected Go,
Helm, Node, Python, Terraform or TWG pin can accompany an unrelated update.
Admission still hashes the staged store file, checks the active recipe and
exact provenance, and enforces current age requirements against the saved
publication or screened TWG checksum and registry receipt. Missing evidence,
cold files, changed pins and `--verify-metadata` require live confirmation.
Temporary failures preserve existing records. Contradictory checksums or
invalid publisher responses block replay, including `--offline`, until
the publisher confirms the evidence again.

JSON includes `ok`, `paths` (including the activation derivation, output and
fixed-output edges), `reasons`, `blocked` (unavailable operations, even when
not requested), `traffic` and `tools`. Each selected tool reports `status`
(`stock`, `admitted`, `held`, `pending` or `refused`), `reason` and, when
known for a delay, `eligibleAt`. Once the closure matches, verified tools
keep their individual results even if a different acquisition blocks the
profile. Unstaged recipes remain refused. A tool result alone never authorizes
a profile build. Input or evaluation errors can prevent
selection entirely. Require both exit zero and `ok: true`. Re-admit if the
snapshot, system, trusted policy or profile changes.

Admission is **not** a network sandbox, permission to run unreviewed code,
a blanket approval of arbitrary source paths or a substitute for a trusted
store. The URI restriction, `--offline` and derivation inspection do not
confine builders, a daemon or activation scripts. Use an independently
network-denied build environment and enforce cache and store controls
separately. Host confinement on WSL remains unverified.

## Author audit and applied check

Without `#profile`, admission parses the lock as data and checks declared
release and package inventories in the root and every locked input without
evaluating candidate outputs. `--screen` writes only the root ledger. This
audit can fail on unused catalog entries. It does not stage `tools.lock.json`
or authorize any particular profile. `check` reads the applied record.

The helper computes the standard `source` store path from the recursive
SHA-256 (`narHash`) and checks local store validity. The author audit can
report an already local tree even when Git age is pending. Only for an
eligible revision missing locally does it run `nix flake prefetch --json`
on the exact revision, requiring the returned hash and store path to match.
Linked policy paths and unsupported input subdirectories, submodules and
LFS are refused. Trust the verifier, reviewed inputs, local clock, private
admission state, store and daemon. A hash does not establish screening.

## Evidence by path

| Path | Required controls and evidence | Boundary |
| --- | --- | --- |
| Flake inputs | `source-approved`, `locked` revision and narHash, `age` from a forge event or first observation, or `owner-reviewed` above | Git author/committer dates and `lastModified` never establish eligibility. Local Git must be explicitly approved; first observation checks for the exact commit without lazy fetching. |
| Nix substitutes | `signed-cache` policy: only `https://cache.nixos.org/`, published cache key, `require-sigs=true`. Empty substituters stay empty. | Inspect ambient and explicit client settings; the system administrator must also enforce daemon policy. Content-addressed paths are exempt from Nix signatures. No per-source age or screening claim for nixpkgs and its own transitive sources. |
| Direct releases | `source-approved` HTTPS directory, `locked` SHA-256, `age` from verified publication metadata or an eligible exact observation | See [release declarations](../../nix/policy/releases.json). GitHub release verification checks the release timestamp and asset URL, age and digest. Unknown or unsupported live authorities fail verification. Nix checks bytes when realizing the derivation. No Socket verdict. |
| Git archives | Approved codeload path, content hash, independent evidence for full revisions | Commit dates in old pin descriptions aren't used. A missing observation blocks the path. |
| Office npm and Cargo | `source-approved`, `locked`, `age` from registry publication, `screened` by Socket Firewall at admission for these bytes | [Receipts](../../nix/policy/ledger.json) include transitive lock entries. The Nix fetch of hash-identical bytes isn't a second screening. |
| Compose `up` | Explicit registry, exact `@sha256:` image, sealed trusted ledger, digest confirmation and publication or local age | Checked on the selected definition including held groups and overrides before hooks or engine. Only [closed inline builds](services.md) with admitted bases are supported. Owner-installed local digests with `pull_policy: never` are inspected without acquisition (see services). Includes, extensions and unadmitted pulls are refused. `down` still works. |
| Executor | Setup and checking installed apps are separate from deployment | `apps deploy` refuses before the API, including catalog and server-side dependency installs. |
| Office pre-commit | Only `local` or `meta`, language `system` or `unsupported` (implicit system for built-in meta hooks), no additional dependencies | The dispatcher validates and runs one snapshot. Remote hooks and installing languages are refused before pre-commit runs. Review local commands separately. |
| Workspace | `usage = "workspace"` for editable content only; existing origin checks, no age requirement | For scripts, hooks, plugins, code built, sourced, placed on PATH or delivered to agents use `usage = "executable"` or `usage = "both"` when also reading as content. Require an approved HTTPS GitHub reference ending in `.git`, exact 40-hex `ref`, independent age and clean checkout. Mutable executable repos refused. Prefer an admitted flake input for delivery. |
| Owner-installed applications | `owner-installed`: observe installed Claude, Hex, system Chrome and Deadbolt versions, no Office screening claim | Claude launch disables self-update. Claude, Codex and Hex wrappers scan arguments (Claude continues past `--`; Hex also refuses `check-for-updates`) for installer, update, plugin and download operations, including `--plugin-url`, `--file`, teleport and local model pulls. Only Claude treats a keyword immediately after `-p` or `--print` as prompt text, and only before `--`. Deadbolt installation is blocked. Hex can check an already active model. `office-deadbolt register` can register the bridge when the CLI, browser extension and its native host are already configured; vendor installation stays blocked. No Windows vendor download authorization. |
| Python / user package managers | No Office-owned pip lock. Office's interactive firewall wrappers refuse pip, pip3, uv and uvx except for `--version`. | Arbitrary user processes outside the wrappers are outside this boundary. Interactive wrappers aren't Nix build protection. |

Agent guidance treats the global wait as a preference. An owner can approve a
shorter wait for a specific release or tool, including zero hours. Approval in
chat does not change enforcement or grant a permanent exception. Use the
supported tool settings below and report any remaining block.

`office.policy.minimumReleaseAgeHours` defaults to 72 and cannot be lowered.
For an owner-designated tool, set `office.tools.opencode.minAgeHours = 0;`
(or another nonnegative whole number of hours) in both the trusted controller
and the selected profile. Each side defaults to its global minimum; the longer
wait wins. The tool name and recipe must match, or for a fixed release like
`browse`, the name and reviewed URL must match. Zero still requires independent
time evidence, approved sources, exact hashes and all applicable signature and
Socket Firewall checks. Only the primary release gets the override. Dependencies,
companion archives, Git inputs, images and directory-wide audits keep their floors.
The OpenCode Desktop installer on Windows is the same release, so it follows
`office.tools.opencode.minAgeHours` too.

Moving a tool between its packaged release or nixpkgs and its publisher channel
restarts the global minimum. The one exception is a trusted zero: with
`minAgeHours = 0` applied and also set in the selection, that move needs no wait.
A new URL for a packaged release still waits.

`office.policy.ages` raises the floor for named tool consumers. Profile admission takes the maximum of the trusted and candidate floors for the selected consumers. The directory audit applies the strictest configured consumer age to all package and direct-release pins. Extend the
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
default OCI registry. Extending the release list retains the opt-in recipe
approvals. Replacing it with `lib.mkForce` disables them, even if the
replacement repeats the defaults. The controller and the proposed profile
each enforce their own restrictions. A replacement list must cover every
selected direct release, including locked tools. Installed `policy check`
still uses each applied recipe pin to verify the release evidence for
explicitly allowed publishers. Review the scope of any directory you add.

For images use `images` in `nix/policy/ledger.json` keyed
by the **exact** image string. `releaseDate` and `metadata` are declarations only.
Review the full set separately in the trusted profile (`imageLedger`); an
untrusted candidate cannot authorize its own images. Recompute `sha256sum
nix/policy/ledger.json | cut -d' ' -f1 >nix/policy/ledger.sha256` after a reviewed
edit. Even an image-only ledger needs the seal and the exact trusted records.
Use the same private state directory for admission and runtime.

For an input building its own tool, `{ source = "local"; inherit version; }`
requires a same-name locked flake input and requires ordinary Git age even when the module has an owner review.

## What the clocks prove

| Evidence kind | Verified fact | Limit |
| --- | --- | --- |
| `registry-publish-time` | npm registry `time[version]` and matching `dist` URL/integrity, or crates.io sparse-index `pubtime` and checksum; captured during screening | No claim about the upstream source commit or future safety |
| `github-release-api-time` | GitHub API published release time plus asset creation time, exact asset URL and SHA-256 digest; **both** times must clear the floor | Not a tag date, source archive time or an OCI upload time |
| `forge-event` | GitHub Actions run creation in the approved repository at that head SHA, or GitHub PR merge time for that base repository and merge SHA; separately verified ancestry | The event establishes existence, not how long the commit was on that branch or whether it passed CI |
| `upstream-publication` | Publisher metadata bound to the exact archive or registry digest | Does not confer source approval, screening or integrity |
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

Admission confirms Rust's exact `.sha256` sidecar, Browse's hash-addressed
URL (HEAD), or the registry's manifest HEAD by digest with a matching
`Docker-Content-Digest` (anonymous tokens for GHCR and Docker Hub). Nix still
checks archive bytes. No image layers, signature or screening claim.

For these identities, admission also looks up publication metadata:

- Rust: the versioned Rust distribution manifest must match the release day,
  component, target, XZ URL and SHA-256. Require the storage version ID and
  S3 Last-Modified on that same HTTPS response to corroborate the day.
  Count from the following UTC midnight, never a build or signature date.
- Browse: the stable CLI feed must name the locked version and match the
  target URL and SHA-256 for its `published_at` to count. A newer channel
  version says nothing about this pin.
- Docker Hub: the tag is only a lookup key. Require the same tag name and
  top-level digest in the registry's `tag_last_pushed` response. A child
  platform digest, image creation time or tag alone cannot qualify.
- GHCR: after registry confirmation, the helper uses `gh api` to page through
  GitHub Packages container versions for organization or user owners. Only
  `created_at` on a version whose `name` equals the entire pinned `sha256:…`
  digest counts. Missing versions or unavailable API access leave the existing
  publication or local observation clock in force. For access, use `gh auth login`
  and `gh auth refresh -s read:packages`.

`admit` refreshes publication metadata even for mature observations. A younger
publication overrides an old clock. A mismatch or regressing timestamp blocks
until reconfirmed. Protected `<stateDir>/admission/publications/` records keep
these decisions across outages and offline Compose checks. Without publication
evidence use the real confirmation in `first-seen.json` in that same admission
directory. Never copy or pre-age either record. Applied `check` starts no clock.

The 99 screened archive paths include the TWG Linux npm package. Its extracted
binary must also match the publisher’s SHA-256. Baku’s `style-pack` uses the
[exact revision](../../nix/modules/baku/style-pack.nix) with forge-event age
evidence, not a mutable tag or a Socket verdict.

**35 machine tools are required.** Rust can qualify through its six exact
[distribution manifest entries](acquisition.md#what-the-clocks-prove). AWS CLI
is a separate provider requirement, outside those 35.

### AWS CLI ZIP

Both the catalog and AWS provider use [one Linux x86-64 derivation](../../nix/modules/aws/cli.nix).
The minimum is 2.40.4. Locked `awscli2` is 2.36.31 and its Python
`awscrt` is 0.36.2, below the 0.38.1 required to build 2.40.4.

The default remains the fixed ZIP. To follow Amazon's releases on the usual
[update schedule](updates.md), select:

```nix
office.aws.enable = true; # or include "aws-cli" in office.catalog
office.toolsLock = ./tools.lock.json;
office.tools.aws-cli = {
  source = "upstream";
  # hold = "2.40.4"; # optional exact release
};
```

Generate the [first lock](updates.md#first-lock-or-changed-selection) with a
controller that already knows the recipe. Discovery reads the newest 100 tags
of `aws/aws-cli` (a hold skips the listing), takes the newest stable 2.x.y
whose `.sig` Amazon published at least 72 hours ago (longer if configured),
downloads that ZIP only, and locks its SHA-256 and the signature once the
pinned key verifies them. No release needs an approval, and discovery never
moves to an older version. The release is applied after the other tools and only
if the profile then admits and builds. A failure to select, admit or build it
keeps the installed one, lets other tools update and appears as `skipped: …`.
So do newer tags whose signatures cannot be read. A wrong hold, or a lock
entry that is missing, invalid or different from the applied one, still blocks the
run. `--check` and notify read the
tags and signature only; `--lock` and apply also download and verify the ZIP.

The [AWS CLI installation guide](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html)
publishes the Linux verification key and full primary fingerprint
`FB5DB77FD5C118B80511ADA8A6310ACC4672475C`. The [reviewed binding](../../nix/helper/aws/binding.json)
pairs the exact ZIP SHA-256 with the detached binary signature verified on
those bytes, the signer, versioned official URL and S3 object identity.
The adjacent public key is from that guide; the signature is from the ZIP
URL plus `.sig`. The binding covers the stock ZIP. Every other release is
bound by its lock entry and this one key, which expires on 2027-07-01. Refresh
the key from the guide before then. Until it is, new releases are skipped or
refused; a release already applied with the same lock entry, and a build of
pinned bytes, still accept a good signature made by the expired key. A bad or
revoked signature never passes.

For the stock ZIP, every online `policy admit` requires a redirect-free HEAD
with the bound object version and length, and the exact previously verified
signature from the official endpoint. For other releases it requires the
locked signature bytes at its official URL, and saves the date under that
signature. Use S3's Last-Modified on that response for age, never the ZIP header
or signing time. Only the stock ZIP falls back to local first observation when
the date is absent from the start. If an applied release's `.sig` answers 403 or
404, or a non-stock one serves other bytes, admission reports it and keeps the
release on its saved evidence; new releases and `--verify-metadata` are refused.
Other conflicting evidence blocks admission. `policy check` only reads state.

Nix fixes the ZIP SHA-256. Before extraction a fresh isolated GnuPG home
checks the pinned key, one good binary SHA-512 signature by that exact
fingerprint, and the ZIP digest again. The build uses the signature bytes from
the binding or lock, never a second network lookup. This proves authenticity
and integrity, not malware screening. For upstream selections, profile
admission also verifies the signature before importing the staged ZIP and on
offline replay. The upstream build has no fallback download. The launcher
includes mandoc and less on PATH for help. `update-aws` runs the stock ZIP and the newest
eligible release with `aws --version` and `aws help`, and simulates young,
badly signed and failing releases with a throwaway key. `admission-aws`
exercises negative cases and, with the ZIP already in the test store, verifies
the fixed package.

### Other outstanding releases

The [ROCm verifier](amd.md) covers comgr, hip-runtime-amd,
hsa-rocr, rocm-core, rocminfo and rocprofiler-register. Each requires at least 72 hours from
the signed InRelease Date or, without it, local observation. The stock AWS CLI ZIP and Browse 0.4.0 also need local observation when publication evidence is unavailable.
Pending or unsupported pins block the **whole-collection audit** and affect
profiles that select them. Unsupported URLs
remain blocked even with an old first-seen record. `admission-cli` exports the
real `policy-admit.json` refusal and checks that distinction. `integration-all`
exports an applied `policy-check.txt`, not a passing admission. Functional
fixtures (`tools-compat-full`, `integration-all`, update rehearsals) model
checksum authority for six exact ROCm pins and use isolated fixture observations;
their passes are not real admission evidence. Also blocked:
remote or installing pre-commit hooks, unreviewable Compose builds and
unadmitted images, Executor catalog and deployment, Hex model installation,
vendor installers, Claude native installation/upgrades and runtime pip/uv acquisition.


[Provisioned Claude](agents.md#provision-claude-code) with explicit upstream selection uses the standalone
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
nix/tests/run.sh --plan admission-selected admission-stage
nix/tests/run.sh --jobs 1 admission-selected admission-stage
nix/tests/run.sh admission-boundaries admission-controls admission-publication admission-evaluation admission-cli admission-screen
```
