---
name: office-package-creator
description: Create, extend, test or distribute an Office Home Manager module, including optional agent integrations.
---

# Add an Office module

1. In the configuration flake, create a Home Manager module declaring typed options under `office.<name>`. Gate contributions with `lib.mkIf config.office.<name>.enable`. Import it in the target profile. For sharing, export it as a flake homeModule and pin the input in the consumer.
2. Prefer native program configuration. Use `office.agent.skills.<id>.source`, `office.agent.instructions.<id>` and `office.agent.mcp.<id>.command` for portable contributions. For a local OpenCode plugin set `office.opencode.bundles.<name> = { origin = "local"; source = ./server; };` with `server/plugin/index.ts` exporting the original short ID. Guard optional consumers and assert required ones. Store paths and Nix settings are public.
3. **OpenCode Rune 2.6.3 desktop:** ship `rune/plugin.toml`, CommonJS Psychoscript `rune/init.js` and local icons. Use `plugin.defineWindow`, `ctx.AddPanel` or `ctx.AddSlot` at `session.header`, and declarative `@opencode/ui` nodes. Server RPCs require `server-write` approval even for reads. Select `office.opencode.desktopPlugins.<name> = ./rune;`. Home Manager installs the folder on Linux and Windows under WSL. Run `office opencode-desktop sync-plugins` to retry. Follow `opencode-plugin` for scoped RPCs and headless Windows verification.
4. Give the agent a short description naming the task that should trigger a skill. Put procedures in SKILL.md and reserve session instructions for information needed before discovering the skill.
5. Build enabled and disabled profiles. In an isolated user, activate, verify actual consumption and withdraw. Check owner files survive. Use the office skill for frozen builds and activation.

## Decide what agents need to know

Start with a request that doesn't name the module. What must the agent know to recognize a match and take the right first step? Use only the layers that help:

- **Session guidance:** If the agent would otherwise miss a resource or choose the wrong approach, say when to use it and how to start. Include names and short descriptions when recognition depends on them. Keep simple lookup instructions here; skip a separate introduction when the skill description suffices.
- **Advertised skill:** Name the tasks that need the procedure in its description. Put specialized steps in the skill and link longer references where needed. For example, Knowledge lists articles for immediate lookup but requires `knowledge-base` before changes.
- **Local `AGENTS.md`:** Reserve it for the owner's conventions. Keep shared procedures in the module. If local rules must apply before an action, explicitly direct the agent to read them first. Shell reads and sessions in another checkout can miss nested instructions.
