# Agent Desktop on Windows

[Vercel Labs’ agent-desktop](https://github.com/vercel-labs/agent-desktop) lets OpenCode operate native apps in the signed-in Windows session. Use a Windows x64 machine with WSL interop enabled, the Windows system drive mounted at `/mnt/c`, and Windows PowerShell available. Staging uses Bash, Python 3, curl, sha256sum and tar in WSL.

Add this after `yield* Office.Standard(...)` in `office.ts`:

```ts
yield* Office.AgentDesktop();
```

The same declaration is available as `import { AgentDesktop } from "@office/core/agent-desktop"`. Run `office sync` and `office up`. Office downloads the Windows archive, verifies its SHA-256 and checks the extracted executable against [the release list](releases.json) before activation.

Keep Windows unlocked. In a fresh OpenCode session, call the local `agent-desktop` MCP server’s `desktop_status` tool and check that `platform` is `windows`. Snapshot a window, act on a ref and take a new snapshot. If a control is missing, bring the window forward and snapshot again. Browse has its own browser pairing.

The plugin registers the server only with WSL interop and a verified applied executable meeting the selected version. The launcher isolates state under `%LOCALAPPDATA%\OpenCodeOffice\agent-desktop\<office-key>\state`, with the key derived from the office root.

## Versions

`Office.AgentDesktop({ version: "1.3.1" })` makes the default explicit. To move to a newer listed release, change `version`, run `office sync`, then `office up --upgrade`. The plugin follows the active tool generation and reloads MCP servers when it switches.

To support another release, add its upstream publication time, Windows x64 archive SHA-256 and extracted `agent-desktop.exe` SHA-256 to `releases.json` in the core package.
