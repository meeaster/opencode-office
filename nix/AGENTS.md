# Nix edition

- Auto-discovery: modules at `modules/<name>/default.nix`, derivations at `pkgs/<name>.nix`, Bash scenarios at `tests/scenarios/<name>.sh`. Reuse runtime assets in place.
- Register module commands through `office.cli.commands.<name>` under the same guard as the feature. Only `helper/usage.json` declares built-in commands. Keep activation and timer entry points in `libexec`.
- Register options on import. Guard contributions with `mkIf`. Keep standalone features and warn when an optional consumer is absent; assert required consumers with the module name and fix.
- Only public values and runtime path strings enter Nix. Keep secrets, identities and private overlays outside the store and flake.
- Home Manager owns job timers and oneshots. Deliver held units as data; only the helper publishes approved definitions and roots.
- Record source, version, release date, URL and hash for every non-nixpkgs pin. A hash does not establish screening.
- Run Nix only via `nix/tests/run.sh` with a dedicated store and output directory (see [tests/AGENTS.md](tests/AGENTS.md)). Don't weaken a test to make it pass. Delete tests whose behaviour is gone. Update `docs/nix/` with behavior.
- Default to locked nixpkgs. Preserve real holds, floors, executable names and functional cases.
- Acquisition follows [admission rules](../docs/nix/acquisition.md): approved sources, independent age (72h default for third parties; explicit `office.tools.<name>.minAgeHours` only for the named primary release, never its dependencies), no hard-coded floor, and evidence matched to each download. Refuse unsupported downloads before launch; observe owner-installed versions only through download-free integration.
- Stage verified updates outside the checkout. Preserve owner edits, service hold/restart choices, five generations by default and required roots. Verify live readiness or restore the previous generation and reconcile services; mutable data is separate. Personal automation is daily; the module defaults to manual.
- Declare every collection release and dependency in `policy/releases.json`; only trusted recipes selected by the evaluated profile may introduce new tools.lock.json releases through profile admission. Label simulated observations at the checks that rely on them.
- Prefer admitted generation-owned tools. Require explicit unfree consent and guard native downloads even after Claude’s `--`. Keep Baku on Linux, including WSL HIP. Classify remaining [manual steps](../docs/nix/README.md#manual-steps) before deployment.
