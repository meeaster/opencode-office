# Baku on WSL: ROCm admission

`office.baku.wslHip = true` adds six AMD64 Debian packages from ROCm
7.2.4 (Ubuntu noble) and the separate GitHub `librocdxg` bridge. CPU Baku
doesn't select those dependencies. The collection-wide pre-build gate
still checks every declared pin, including unused ones.

The reviewed [policy](../../nix/policy/amd.json) trusts AMD's documented
HTTPS key distribution for this APT repository. It pins the primary key
`CA8BB4727A47B4D09B4EE8969386B48A1A693C5C`. Ownership was not independently
corroborated. A changed source, replacement key or additional primary key
fails verification. Rotation requires a new trust review. The bridge still
requires its own GitHub release evidence.

## Key evidence (2026-12-17)

- [AMD's installation instructions](https://rocm.docs.amd.com/projects/install-on-linux/en/docs-7.2.3/install/install-methods/package-manager/package-manager-debian.html)
  point to [the same-origin key](https://repo.radeon.com/rocm/rocm.gpg.key).
  It identifies AMD MLSE DevOps and has the fingerprint above. No fingerprint
  corroboration was found in the instructions or searched AMD/ROCm GitHub
  documentation. The [ROCm offline installer key](https://github.com/ROCm/rocm-install-on-linux/blob/20a8d7a82ebbd3a490fc78be58dec2f33fcaadb4/src/offline-installer/scripts/deb/installer-package/repo.gpg)
  has a different fingerprint: `0D1D A7B9 F6F0 CA2B 0004 C35E AC34 4D25 5E48 C714`.
- [Ubuntu's keyserver](https://keyserver.ubuntu.com/pks/lookup?op=get&search=0xCA8BB4727A47B4D09B4EE8969386B48A1A693C5C)
  returns the proposed fingerprint. `gpg --list-packets` shows two third-party
  certification packets from `69045B3CAD5EED5C63D21F8584EE5F7418E2D9E4`.
  That issuer was unavailable by full fingerprint from both the Ubuntu
  keyserver and keys.openpgp.org. Neither signature was authenticated.
- [keys.openpgp.org](https://keys.openpgp.org/vks/v1/by-fingerprint/CA8BB4727A47B4D09B4EE8969386B48A1A693C5C)
  returned key material by fingerprint, but its lookup by the AMD MLSE
  DevOps email returned 404. AMD Web Key Directory checks produced no key
  (advanced host unresolved; direct lookup redirected and retrieval failed).
  Keyserver availability alone does not establish AMD ownership.

## Verification and age

The [verifier](../../nix/helper/admission-amd.ts) uses only the trusted
helper's policy and fixed HTTPS paths. GnuPG runs from the locked package in
a temporary, empty home. It must produce authenticated cleartext and one
valid signature under the pinned primary key. The verifier checks release
identity, then SHA-256 and byte length of `main/binary-amd64/Packages` before
parsing. One snapshot serves the process. Each URL must match a unique
package, version, architecture, filename, size and pin digest, plus an exact
redirect-free HEAD with matching length. Nix still checks downloaded bytes.
Use the authenticated InRelease Date as publication evidence only after all
these checks. A young date blocks even a mature observation. An invalid or
changed signature blocks admission; a missing date without prior publication
evidence leaves the local clock in force. Neither check is a malware scan.

The owner trusts the account and all writers of
`<stateDir>/admission/first-seen.json`. This private file is not tamper-evident:
a matching entry retains its local timestamp even when metadata is rechecked.
A writer could fabricate elapsed time.

Start with fresh protected state. Before reusing state from an earlier
policy, stop concurrent writers and remove old `https://repo.radeon.com/`
observations, preserving unrelated records and private permissions. Never
import timestamps from research or fixture runs.

`office policy admit FLAKE-DIR --verify-metadata --json`
rechecks metadata and records each successful observation separately in the
trusted state's `admission/first-seen.json` via `observeExact`. Each key is
`<exact URL>#sha256=<lowercase hex>` and the value is
`{"kind":"first-seen","time":"<UTC observation time>","metadata":"<exact URL>"}`.
Use the same protected state on subsequent admissions. Ordinary `policy admit`
reconfirms the signed metadata even for an existing observation. Fallback requires
the configured policy age (72 hours by default) from the actual observation, or longer under stricter policy.
`policy check` does not write observations. Research captures cannot start this clock.

Run `nix/tests/run.sh --plan admission-amd` then `nix/tests/run.sh admission-amd`
for evaluation and a disposable signed repository with a fixture clock.
No physical GPU or production observation is involved.
