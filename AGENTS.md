# opencode-office

## Design and ownership

- Add a rule here only when agents can't work it out themselves, or to protect something that can't be undone. If code can enforce it, put it there instead.
- Read [VISION.md](VISION.md) before design or architecture work. For brainstorming, explain the user-visible tradeoff, recommend an option and wait for a choice before building. Delegate only with approval for that work.
- Prefer deep modules with narrow interfaces. Give each shared rule one owner. Use native APIs for OpenCode plugins, Executor apps and other integrations.
- Before adding a configuration option, compare how the owner configures the same choice elsewhere. Reuse its path, type, units and defaults. Add a setting only for a decision the owner can make independently.
- For each new guard, state file or abstraction, say what it deletes or replaces. Protect data, running sessions and secrets. Block execution of unreviewed code. Remove other guards when they cost more than they save.
- During exploration, test the main path. Stop on failures and name the cause. Identify deferred hardening. Keep migrations outside the CLI.
- Build owner-specific integrations in the consuming flake. Keep modules opt-in, including agents, working repositories and Executor. Put reusable defaults in modules and presets. The template is copied once; document any adoption steps for existing consumers.
- This repository is public. Use portable paths and examples. Keep personal identities, credentials and private overlays out of source and the Nix store. Bind published ports to loopback. Add agent permission rules only on request.

## Testing

Run the few scenarios that cover your change; the [test guide](nix/tests/AGENTS.md) has the commands. Save the full run for risky changes to admission, rollback or how updates are applied.

## Native implementation

- Read [nix/AGENTS.md](nix/AGENTS.md) for module, acquisition, service and test rules. Work in `nix/modules/`, `nix/pkgs/` and `nix/helper/`. Home Manager owns generations and timers. The helper manages approved service definitions, readiness and holds. Keep the OpenCode server optional; running sessions may span a switch.
- For initial installation follow [bootstrap](docs/nix/bootstrap.md). Review trust roots before evaluation. For acquisition and `office update`, enforce [admission](docs/nix/acquisition.md) before building and preserve owner edits and rollback roots. Never substitute a hash for screening or age evidence.
- Use `nix/helper/ui.ts` for Clack-style progress on stderr. Keep JSON stdout clean and noninteractive paths usable by timers. For Windows OpenCode installation and Rune delivery see [Windows profile delivery](docs/nix/windows.md#windows-profile-delivery).
- For native tests use only the [isolated harness](docs/nix/README.md#integration-harness). Give each worker a dedicated store and output directory.

## Documentation

- `docs/` describes the tool as it is now, for someone learning it: how to use it and its features, and how it is built. Update docs and any affected `AGENTS.md` in the same change as the behavior they describe. Designs, plans, handoffs and research live outside the repository; carry a lasting rule they produce into the nearest `AGENTS.md`.
