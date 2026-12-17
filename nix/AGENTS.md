# Nix edition

- Auto-discovery: one module per package at `modules/<name>/default.nix`, derivations at `pkgs/<name>.nix`, helper verbs at `helper/commands/<verb>.ts`, Bash scenarios at `tests/scenarios/<name>.sh`. Reuse runtime assets in place.
- Register options on import. Guard contributions with `mkIf`. Keep standalone features and warn when an optional consumer is absent; assert required consumers with the module name and fix.
- Only public values and runtime path strings enter Nix. Keep secrets, identities and private overlays outside the store and flake.
- Home Manager owns job timers and oneshots. Deliver held units as data; only the helper publishes approved definitions and roots.
- Record source, version, release date, URL and hash for every non-nixpkgs pin. A hash does not establish screening.
- Run Nix only via `nix/tests/run.sh` with a dedicated store and output directory (see `docs/nix/README.md`). Fail fast; never weaken or skip assertions. Update `docs/nix/` with behavior.
- Preflight selectors with `--plan`, then use the [change table](../docs/nix/README.md#integration-harness) for focused checks. Keep development tiers in the repository; `fast` never replaces final cold `all`.
- Default to locked nixpkgs. Historical versions are comparison data; preserve real holds, floors, executable names and functional cases. The 35-tool set intentionally excludes terminal-control and openwiki.
- Before acquisition require approved sources and independent age (at least 72 hours). Declared times and fork-network presence are not evidence. Verify reachability from an approved ref. Git dates never count: use a forge event or first observation of the exact revision. Workspace-only checkouts are exempt; any execution, bundling, hook, PATH or agent delivery requires admission.
- Keep evidence distinct: signed substitutes, verified release hashes, cold Socket Firewall receipts for every package-manager archive, digest-pinned admitted OCI images. Refuse unsupported downloads before launch. Observe owner-installed versions only through download-free integration.
- Stage verified updates outside the checkout. Preserve owner edits, service hold/restart choices, five generations by default and required roots. Verify live readiness or restore the previous generation and reconcile services; mutable data is separate. Personal automation is daily; the module defaults to manual.
- Declare every collection release and dependency in `policy/releases.json`; only trusted recipes selected by the evaluated profile may introduce new tools.lock.json releases through profile admission. Label simulated observations at the checks that rely on them.
- Prefer admitted generation-owned tools. Require explicit unfree consent and guard native downloads even after Claude’s `--`. Keep Baku on Linux, including WSL HIP. Classify remaining [manual steps](../docs/nix/README.md#manual-steps) before deployment.
