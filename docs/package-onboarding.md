# Add an Office module

Start in the consuming flake. Keep account choices in `office.nix` and put
reusable behavior in a Home Manager module. For example, save this as
`modules/notes/default.nix`:

```nix
{ config, lib, pkgs, ... }: {
  options.office.notes.enable = lib.mkEnableOption "notes tools";
  config = lib.mkIf config.office.notes.enable {
    home.packages = [ pkgs.ripgrep ];
    office.agent.instructions.notes = "Search notes with rg.";
  };
}
```

Add `imports = [ ./modules/notes ];` and `office.notes.enable = true;` to the
profile module. Track the new file in Git. The tool works without an agent.
For a required agent, assert the dependency and explain the fix.

- Use `office.tools` for named executables that need version floors or
  generation-bound paths. See the [complete example](../nix/tests/fixtures/third-party/module.nix).
- For a shared collection module, use `nix/modules/<name>/default.nix`.
  Discovery registers its options. Guard all contributions with `mkIf`.
- Review [acquisition](nix/acquisition.md) and [tool locks](nix/updates.md)
  before building. Keep private values outside the flake.

Test enabled and disabled profiles with the [harness](nix/README.md#integration-harness).
Check the generated files and executable paths, then verify `office check`
after authorized activation. To withdraw a local module remove its settings
and import together; inspect any persistent data separately.
