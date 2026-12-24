# opencode-office

## Design and ownership

- Read [VISION.md](VISION.md) before design or architecture work. For brainstorming, explain the user-visible tradeoff, recommend an option and wait for a choice before building. Delegate only with approval for that work.
- Prefer deep modules with narrow interfaces. Give each shared rule one owner. Use native APIs for OpenCode plugins, Executor apps and other integrations. Before adding an Office abstraction, name what it saves beyond a few repeated lines.
- During exploration, prove the useful main path with tests. Stop on failures and name the cause. Identify deferred hardening explicitly. Preserve existing safety and recovery guarantees. Keep migrations outside the CLI.
- Build owner-specific integrations in the consuming flake. Keep modules opt-in, including agents, working repositories and Executor. Put reusable defaults in modules and presets. The template is copied once; document any adoption steps for existing consumers.
- This repository is public. Use portable paths and examples. Keep personal identities, credentials and private overlays out of source and the Nix store. Bind published ports to loopback. Add agent permission rules only on request.

## Testing

Match testing to the change; the [test guide](nix/tests/AGENTS.md) has the commands.

- Run the one to three scenarios that cover what you changed. Docs, comments and wording need none.
- For a publisher tool's recipe, build that tool with the Nix sandbox on, as hosts do, and run it.
- Use the wider `affected` set for updater, admission, rollback, timer or shared code, compared with the last tested commit rather than `main`.
- Run the full set once, on the combined revision before adoption, after the consumer rehearsal passes.
- A pass stands until something it covers changes.

## Native implementation

- Read [nix/AGENTS.md](nix/AGENTS.md) for module, acquisition, service and test rules. Work in `nix/modules/`, `nix/pkgs/` and `nix/helper/`. Home Manager owns generations and timers. The helper manages approved service definitions, readiness and holds. Keep the OpenCode server optional; running sessions may span a switch.
- For initial installation follow [bootstrap](docs/nix/bootstrap.md). Review trust roots before evaluation. For acquisition and `office update`, enforce [admission](docs/nix/acquisition.md) before building and preserve owner edits and rollback roots. Never substitute a hash for screening or age evidence.
- Use `nix/helper/ui.ts` for Clack-style progress on stderr. Keep JSON stdout clean and noninteractive paths usable by timers. For Windows OpenCode installation and Rune delivery see [Windows profile delivery](docs/nix/windows.md#windows-profile-delivery).
- For native tests use only the [isolated harness](docs/nix/README.md#integration-harness). Plan selectors first; give each worker a dedicated store and output directory. Inspect a built generation before any authorized switch. Keep adoption in a consumer separate and commit it only on request.
- Check the [retirement ledger](docs/nix/retirement.md) before removing legacy assets. Some plugin sources, settings readers, skills and build inputs still ship. Edit their sources, never generated deliveries.

## Documentation

- `docs/` describes the tool as it is now, for someone learning it: how to use it and its features, and how it is built. Update a doc in the same change as the behavior it describes. The same holds for every `AGENTS.md` (root, `src/`, `packages/`, `.github/workflows/`): when a change makes a line stale, fix or remove it in that change. Designs, plans, handoffs and research live outside the repository; carry a lasting rule they produce into the nearest `AGENTS.md`, as `src/AGENTS.md` does for terminal rendering.

## Legacy TypeScript

Before changing the retained TypeScript in `src/`, `packages/`, `sdk/`, `test/` or `bin/`, read its [development and test rules](src/AGENTS.md#legacy-typescript-development-and-verification).
