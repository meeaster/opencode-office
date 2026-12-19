# Deliver an OpenCode plugin

Write against OpenCode's plugin API. Choose delivery based on the source:

- For a runnable plugin set `office.agent.plugins."example.notes".opencode.source`
  to its directory. Match the key to the exported runtime ID. Use `options`
  for public configuration.
- For TypeScript with settings and assets, declare a bundle in a Home Manager
  module. This example expects `notes/plugin/index.ts`, `notes/skills/` and
  `notes/templates/` beside the module.

```nix
office.opencode.bundles.notes = {
  origin = "local";
  source = ./notes;
  settings = { format = "short"; };
  assets = [ "skills" "templates" ];
};
```

Use `readAppliedSettings` and `packageFolderOf` with the bundle key. Keep IDs
stable: the local server ID is `office.<office-name>.notes`. Bun bundles
offline. Review dependency pins and screening before supplying a resolved
dependency tree. See [agent delivery](nix/agents.md) for origins, patches,
private overlays and asset retention.

## Rune desktop

Set `office.opencode.desktopPlugins.notes` to a directory with `plugin.toml`
(ID `office-notes`), `init.js` and optional `icons/`. Check delivery after
activation with `office status` under `providers.windows` for WSL. Review permissions in
Rune and exercise the plugin against the intended server. Check held server
state with `office status` and `office check --wait` before diagnosing a stale plugin.

Use the [integration harness](nix/README.md#integration-harness) to test the
generated bundle and a running fixture. Verify settings, assets and withdrawal.
