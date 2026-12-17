# Nix edition

- Auto-discovery: one module per package at `modules/<name>/default.nix`, derivations at `pkgs/<name>.nix`, helper verbs at `helper/commands/<verb>.ts`, Bash scenarios at `tests/scenarios/<name>.sh`. Reuse runtime assets in place.
- Register options on import. Guard contributions with `mkIf`. Keep standalone features and warn when an optional consumer is absent; assert required consumers with the module name and fix.
- Only public values and runtime path strings enter Nix. Keep secrets, identities and private overlays outside the store and flake.
- Home Manager owns job timers and oneshots. Deliver held units as data; only the helper publishes approved definitions and roots.
- Record source, version, release date, URL and hash for every non-nixpkgs pin. A hash does not establish screening.
- Run Nix only via `nix/tests/run.sh` with a dedicated store and output directory (see `docs/nix/README.md`). Fail fast; never weaken or skip assertions. Update `docs/nix/` with behavior.
