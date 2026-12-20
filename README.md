# OpenCode Office

Build a Linux workspace from a Home Manager configuration. Start with a few
tools, add repositories and scheduled jobs, or run an OpenCode server with
shared skills and plugins. Agents are optional.

**[Install on x86-64 Linux or WSL2](INSTALL.md)** · [Configuration guide](docs/nix/README.md) · [Vision](VISION.md)

## What goes where

- **Configuration repository:** `flake.nix` selects inputs and profiles,
  `flake.lock` pins them, and `office.nix` composes Home Manager modules.
  Selected upstream tools have a separate `tools.lock.json`.
- **Generation:** Nix builds executables, agent configuration and units.
  Home Manager activates the reviewed result. Office records the applied
  paths and keeps held services on their approved definitions.
- **Workspace:** repositories, notes and editable files stay writable.
  Keep this tree and private data outside the flake. Tracked flake files
  can become readable in the Nix store.

## Everyday commands

| Task | Command |
| --- | --- |
| Inspect the active configuration and services | `office status --json` |
| Check the installation or probe a managed server | `office check` · `office check --wait` |
| Inspect eligible updates | `office update --check` |
| Stage, admit, build, switch and verify | `office update` |
| Adopt held changes from an independent terminal | `office up --upgrade` |
| Reconcile working checkouts | `office repos sync` |
| Install the selected Windows OpenCode client from WSL | `office up --upgrade` ([Windows setup](docs/nix/windows.md#windows-profile-delivery)) |
| Restore selected Rune plugins | Reactivate the Home Manager profile |

Interactive commands use Clack-style progress on stderr. For automation use
supported JSON modes such as `office update --check --json`. Set
`OFFICE_VERBOSE=1` for detailed build diagnostics.

## Learn more

- [Admission policy](docs/nix/acquisition.md) · [Tools](docs/nix/tools.md) · [Updates and rollback](docs/nix/updates.md)
- [Workspace](docs/nix/workspace.md) · [Services and secrets](docs/nix/services.md) · [Jobs and held services](docs/nix/lifecycle.md)
- [Agent delivery](docs/nix/agents.md) · [OpenCode configuration](docs/opencode-sources.md) · [Desktop and WSL](docs/nix/windows.md)
- [Write a module](docs/package-onboarding.md) · [Test in isolation](docs/nix/README.md#integration-harness)

Migrating an older office? See the [command map](docs/nix/README.md#command-map).
The `packages/` READMEs describe the legacy implementation. Some assets there
still ship in generations; see the [retirement ledger](docs/nix/retirement.md).
