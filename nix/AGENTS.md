# Nix edition

- Auto-discovery: modules at `modules/<name>/default.nix`, derivations at `pkgs/<name>.nix`, Bash scenarios at `tests/scenarios/<name>.sh`. Reuse runtime assets in place.
- Register module commands through `office.cli.commands.<name>` under the same guard as the feature. Only `helper/usage.json` declares built-in commands. Keep activation and timer entry points in `libexec`.
- Register options on import. Guard contributions with `mkIf`. Keep standalone features and warn when an optional consumer is absent; assert required consumers with the module name and fix.
- Only public values and runtime path strings enter Nix. Keep secrets, identities and private overlays outside the store and flake.
- Home Manager owns job timers and oneshots. Deliver held units as data; only the helper publishes approved definitions and roots.
- Record source, version, release date, URL and hash for every non-nixpkgs pin. A hash does not establish screening.
- Run Nix only via `nix/tests/run.sh` with a dedicated store and output directory (see [tests/AGENTS.md](tests/AGENTS.md)). Don't weaken a test to make it pass. Delete tests for retired behavior.
- Default to locked nixpkgs. Preserve real holds, floors, executable names and functional cases.
- Follow [admission rules](../docs/nix/acquisition.md) for approved sources and evidence per download. Use `office.policy.minimumReleaseAgeHours` for the default wait. Apply `office.tools.<name>.minAgeHours` to the primary release and its exact reviewed source archive. Refuse unsupported downloads before launch; observe owner-installed versions without downloading.
- Stage verified updates outside the checkout. Preserve owner edits, service hold/restart choices, five generations by default and required roots. Verify live readiness or restore the previous generation and reconcile services; mutable data is separate. Personal automation is daily; the module defaults to manual.
- For collection pins, record direct releases (including dependencies) in `policy/releases.json` and npm/Cargo receipts in `policy/ledger.json`. Only trusted recipes selected by the profile may introduce new `tools.lock.json` releases. Label simulated observations where used.
- Prefer admitted generation-owned tools. Require explicit unfree consent and guard native downloads even after Claude’s `--`. Keep Baku on Linux, including WSL HIP. Classify remaining [manual steps](../docs/nix/README.md#manual-steps) before deployment.
