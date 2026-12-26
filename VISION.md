# Vision

An office gives its owner a reproducible working environment for software,
notes or operations. An empty profile is useful. Adding an agent should be
as deliberate as adding a service.

Change this direction only with the owner's agreement. Flag conflicting
proposals before implementation.

## Design goals

1. **Compose native modules.** Built-in, local and shared Home Manager modules
   use the same options and contributions. Presets supply overridable defaults.
   A new integration should rarely require a change to the CLI.
2. **Keep ownership visible.** Git records configuration and locks. Nix builds
   immutable outputs. Home Manager manages profiles, files and timers. The owner
   controls working trees, editable settings and persistent data.
3. **Earn trust before execution.** Review sources and require evidence suited
   to each download. Explain refusals and keep exceptions narrow. Supply private
   values at runtime, outside the store. Prefer guarantees Nix already gives. A
   new check must name the failure it prevents and what it replaces.
4. **Respect running work.** Separate a selected generation from a service's
   approved version. Show pending changes, verify readiness and keep a way back.
   Recovery plans must account for data written since the switch.
5. **Enable the tools people chose.** Use native APIs and configuration.
   Share skills, instructions and MCP definitions where they translate; keep
   runtime-specific plugins native. Avoid a second framework for each tool.
6. **Make operations legible.** A small CLI should explain what changed, what
   is running and what needs attention. Preserve structured results for scripts.

The [collection](docs/nix/README.md) implements these goals in stages.
