---
name: office-package-creator
description: Create, extend, test or distribute an Office Home Manager module, including optional agent integrations.
---

# Add a package

1. In the configuration flake, create a Home Manager module declaring typed options under `office.<name>`. Gate contributions with `lib.mkIf config.office.<name>.enable`. Import it in the target profile. For sharing, export it as a flake homeModule and pin the input in the consumer.
2. Prefer native program configuration. Use `office.agent.skills.<id>.source`, `office.agent.instructions.<id>` and `office.agent.mcp.<id>.command` for portable contributions. For a local OpenCode plugin set `office.opencode.bundles.<name> = { origin = "local"; source = ./package; };` with plugin/index.ts exporting the original short ID. Guard optional consumers and assert required ones. Store paths and Nix settings are public.
3. **OpenCode Rune 2.6.3 desktop:** ship `rune/plugin.toml`, CommonJS Psychoscript `rune/init.js` and local icons. Use `plugin.defineWindow`, `ctx.AddPanel` or `ctx.AddSlot` at `session.header`, and declarative `@opencode/ui` nodes. Server RPCs require `server-write` approval even for reads. Select `office.opencode.desktopPlugins.<name> = ./rune;`. Home Manager installs the folder on Linux and Windows under WSL. Run `office opencode-desktop sync-plugins` to retry. Follow `opencode-plugin` for scoped RPCs and headless Windows verification.
4. Give the agent a short description naming the task that should trigger a skill. Put procedures in SKILL.md and reserve session instructions for information needed before discovering the skill.
5. Build enabled and disabled profiles. In an isolated user, activate, verify actual consumption and withdraw. Check owner files survive. Use the office skill for frozen builds and activation.
