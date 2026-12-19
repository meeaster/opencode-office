# Which configuration is OpenCode using?

Trace the launcher, profile and running server separately.

```sh
command -v opencode
m="$HOME/.local/share/office/current.json"
jq '{opencodeConfig, applied, dir}' "$m"
office status --json
```

1. **Launcher.** By default the generation sets `OPENCODE_CONFIG_DIR` to the
   generated directory. With `office.opencode.projectConfig = true` the CLI
   and server clear this override. Inspect the workspace `.opencode/` and the
   user's global OpenCode configuration. Check the actual session directory
   for project-specific instructions.
2. **Contributions.** Follow profile imports to `office.agent` and
   `office.opencode.bundles`. Check `office-skills list` and
   `office-instructions [folder]` when those tools are enabled. A plugin can
   still be reading its own retained settings and assets. Keep private
   overlays out of diagnostic output.
3. **Running server.** Compare approved and running state with the active
   generation. Use `office check --wait` for a managed server. A held process keeps
   its launcher and configuration until an approved upgrade from a separate
   terminal.
4. **Desktop.** Rune plugins have a separate installation. From WSL,
   `office opencode-desktop` manages the Windows client when
   `office.opencode.windowsDesktop` is enabled. `office opencode-desktop sync-plugins`
   replays selected plugin delivery. Check the connected server in Rune.

See [agent delivery](nix/agents.md) and [plugin authoring](opencode-authoring.md).
These checks cover Office-managed sources; OpenCode also applies its own
configuration and discovery rules.
