---
name: office-desktop
description: Add an Office Desktop page or API, style Rune components, or build, debug and test the native Windows app from WSL, including scripted interactions and screenshots.
---

# Office Desktop

Office Desktop is a native per-office application. A package contributes its own interface and operations through an optional integration. Use `opencode-plugin` for a panel inside an OpenCode session instead.

Start in the contributing package. Follow its existing model and access rules. Read the matching references before editing or testing:

- [API](references/api.md) — register the integration, implement an endpoint, handle invalid data.
- [UI](references/ui.md) — add a Rust crate and a navigable page, request data and react to replies.
- [Design system](references/design-system.md) — choose Rune Kit components, theme colors and layout.
- [Windows testing from WSL](references/testing.md) — use Rune's headless runner for screenshots, keyboard and click journeys against the installed backend. No Agent Desktop required. Also covers scratch installs, API checks and live windows.

For a complete example in the Office collection, see `nix/modules/workflows/default.nix` for registration, `nix/modules/workflows/desktop.mjs` for the adapter and `packages/workflows/desktop/` for the handlers and page. Keep the host independent of the contributor's domain.

Verify a feature both with Desktop selected and with it absent. Report what ran against real data, which interactions you saw and any untested platform.
