# Windows and physical-host integrations

These are opt-in Home Manager modules for x86-64 Linux. In the [consumer template](README.md), add, for example:

```nix
office.opencode.enable = true;
office.browser = { enable = true; browse = false; };
office.baku.enable = true;
```

Switch the profile. Run `agent-browser --version`, `ba --version`, `office check`. The default browser is Nix Chromium, separate from the signed-in Windows browser. No Windows host is needed for that example.

For a Windows x64 machine with WSL2, `/mnt/c`, interop, Windows PowerShell, localhost forwarding and a systemd user manager, select the integrations you actually use:

```nix
office.opencode.enable = true;
office.desktop.enable = true;
office.agent-desktop.enable = true;
office.hex = { enable = true; model = "cohere_transcribe_2"; };
office.browser = { enable = true; agentBrowserTools = "all"; browse = true; };
office.baku = { enable = true; wslHip = true; };
```

The MCP commands and skills go through `office.agent`. For `office ready`, also [configure a managed server and password file](README.md#start-with-no-agents). Select Windows-only servers only where they can start: absent interop now produces an explicit failure instead of silently omitting the MCP. After a profile change, restart an interactive agent or approve the changed server generation with `office up --upgrade` from an outside terminal. A running agent no longer watches a mutable tools link. Disable a module and switch to remove its launchers and contributions. This does not undo external app settings, remove Windows files or terminate already running apps.

## Commands and settings

| Previously | Nix edition |
|---|---|
| `Browser({agent_browser_tools, browse, system_chrome, deadbolt})` | `office.browser.{agentBrowserTools,browse,systemChrome,deadbolt}`. Defaults: `"core"`, `true`, `false`, `false`. Empty tools string disables only the headless MCP. `systemChrome` selects an already maintained `/usr/bin/google-chrome-stable` instead of installing apt packages. |
| `mise run browser:install` and automatic Browse updates | Switch installs the pinned Linux Browse **0.4.0** relay; the launcher sets `OPENCODE_BROWSER_AUTO_UPDATE=0` and `OPENCODE_BROWSER_UPDATE_CHECK=0`. Run `browse pair` once. The Chrome extension still updates separately. If the protocol changes the pair can break: review a matching relay release and hash, rebuild, restart the old relay and check pairing. Do not run a second self-updating relay. |
| `office up` for Deadbolt | With the owner's WSL CLI already at `~/.local/bin/deadbolt`, `office-deadbolt install`, then `office-deadbolt check`. Registration uses the existing script, compiles the Windows bridge and tests native messaging. Its extension installation can invoke the external CLI's update. |
| `AgentDesktop({version})` | `office.agent-desktop.version`, default `"1.3.1"`. Both archive and executable are verified. `agent-desktop mcp` starts the Windows binary via WSL with the office root's hashed state key. |
| `Hex({opencode_in_wsl,model,mcp})`, `office up` | `office.hex.{opencodeInWsl,model,mcp}`, then `office-hex apply` and `office-hex check`. The default enables Labs and meetings and leaves the model alone. Setting Labs false leaves that switch alone. Downloads can still be pending after apply. `hex` discovers the external Windows app per call; `executable` may instead name an absolute launcher. |
| `Baku({wsl_hip,windows_blender,hip_device})` | `office.baku.{wslHip,windowsBlender,hipDevice}`. `ba`, `baku` and `style-pack` move together. With `wslHip` enabled, activation renders a Cycles test **before** replacing the profile; failing stops the switch. The ROCm environment applies only to `ba`. Switch with it false to restore standard `ba`. Shut down old sessions with `ba session.shutdown` before testing a changed backend. |
| `mise run baku:render` | Set `windowsBlender` to an absolute WSL path to `blender.exe` or `true`. With `true`, run `office-baku-render install` to extract the pinned portable release and probe HIP before changing the selected executable. Use `office-baku-render scene.blend still.png 1` or `office-baku-render scene.blend frames 1 24`. Independent of WSL HIP. |
| `Desktop({port,system_llvm,runeSource})`, `office desktop …` | `office.desktop.port` defaults to 47831. Nix supplies LLVM, Clang, LLD, cargo-xwin and the pinned Rune source (override `runeSource` only with reviewed public source). Use `office-desktop workspace`, `serve`, `check`, `build`, `open`, `uninstall`. Build and Windows install are explicit, not part of `office up`. Close the window and uninstall before disabling or moving the office. |

## Office Desktop

The held `desktop` service runs the Bun API. For a foreground run use `office-desktop serve` instead. The service binds to IPv4 loopback and creates `${office.stateDir}/desktop/connection.json` (0600) after binding. Only its **path** appears in the manifest. `office-desktop check` compares the health response to the selected generation. The Windows installer copies the connection into the per-user installation. Rebuild after changing port or pages. GET `/health` is public; the other routes require the connection's bearer token. Do not print or put the connection in a flake.

The bundled Packages page shows the serving generation's tool inventory. A module can add a native page crate and a read-only API independently, keyed by package ID (lowercase letters, digits and non-leading hyphens):

```nix
{ config, lib, ... }: {
  config = lib.mkIf config.office.desktop.enable {
    office.desktop.pages.notes = ./ui;
    office.desktop.apis.notes = ./api.mjs;
  };
}
```

The crate exports `pub fn page() -> Box<dyn office_ui::Page>`; see `packages/office/desktop/ui`. The Bun module exports `handle({ office, tools, request, path })` returning a Response or Promise, with `/api/notes` removed from `path`. Use `tools.<id>.bins.<name>` for generation-bound commands. For relative imports use `"${./server}/api.mjs"` to include the directory. Optional `events({ office, tools, invalidate })` starts a watcher and calls `invalidate(key)` when the UI should refresh. Subscribers receive the owners on connect and coalesced key lists over `/events`. Legacy Effect handlers need adapters; they are not auto-discovered.

### Desktop integration gaps

The assembled workspace includes the Office Packages page, plus the GitHub,
Atlassian (with TWG), Cron (with jobs), Knowledge, OpenCode and Workflows crates
when their modules are active. **Only the Office inventory has a built-in API**,
and it lists activated tools rather than the legacy package graph. GitHub
queries, Jira boards, timer scores, knowledge browsing, OpenCode context and
workflow history still require adapters for their legacy handlers and change
events. These pages cannot fetch their data yet. Compare `.desktop.pages`
and `.desktop.apis` in `~/.local/share/office/current.json` after switching;
the full-inventory scenario verifies page assembly, not Windows rendering or
the missing endpoints.

## Acquisition

Nix substitutes and `fetchurl` downloads are **not Socket Firewall screened**. See the source, date and SHA-256 in each module and the tool provenance (including `dependencies` for companion assets). This is a migration blocker. The pins are agent-browser 0.43.0, Browse 0.4.0, [Agent Desktop releases](../../packages/agent-desktop/releases.json), cargo-xwin 0.24.2, Rune `5f247285`, Baku 0.6.1 binary and tag, optional [ROCm 7.2.4 and librocdxg 1.2.2](../../packages/baku/scripts/hip.sha256) and Blender 5.3.1. Review age for **each** dependency, not just the parent tool. External Windows apps, model downloads, Deadbolt/Chrome extensions, system Chrome, GPU drivers, Rust target, Cargo cache and Microsoft SDK/sysroot are outside Nix acquisition and screening. They need separate owner review. No compatibility or release-age guarantee for these external supplies.

## Not verified here

Run on a disposable authorized Windows host with the above settings, never in a live office:

- `office up && office-desktop check` (user manager), then the build below. Requires licensed pre-provisioned `XWIN_MSVC_SYSROOT`, Cargo, the Windows MSVC Rust target and a reviewed local Cargo cache and lock for the chosen page set. To generate a candidate lock **offline**, copy the workspace, run `cargo generate-lockfile --offline` in the copied `app`, review the result and install it as shown. A cold cache is a blocker.

  ```sh
  data=$(dirname "$(jq -r .desktop.connection ~/.local/share/office/current.json)")
  tmp=$(mktemp -d)
  cp -R "$(office-desktop workspace)/." "$tmp/"
  chmod -R u+w "$tmp/app"
  (cd "$tmp/app" && cargo generate-lockfile --offline)
  # After reviewing the lock and sources:
  install -m600 "$tmp/app/Cargo.lock" "$data/Cargo.lock"
  : "${XWIN_MSVC_SYSROOT:?set the reviewed sysroot directory}"
  office-desktop build && office-desktop open
  ```

  Verify the shortcut, page navigation, refresh, theme persistence and window replacement, then close and run `office-desktop uninstall`. The Linux checks cover workspace assembly, API and events. OpenCode, Cron, Workflows, Knowledge, GitHub, Jira and private pages require contributions from their respective modules.
- On an unlocked desktop: `agent-desktop --version && office ready`; in a fresh session call `desktop_status` and snapshot a test window. `hex --version && office-hex apply && office-hex check && office ready`; verify dictation and `list_meetings` with disposable data.
- `browse pair && browse status`; open a disposable tab through the extension, restart the relay and repeat. With `deadbolt` selected run `office-deadbolt install && office-deadbolt check` and load the printed unpacked extension directory in Windows Chrome.
- With `systemChrome` selected, provision the [Ubuntu prerequisites and update policy](../../packages/browser/system/google-chrome.toml) with the host administrator. From the collection checkout run `AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/google-chrome-stable bash packages/browser/scripts/verify-system-chrome.sh` to verify the launched process and a headless page read.
- On supported AMD hardware switch with `wslHip = true`, then run `office check`. From the collection checkout run `bash nix/modules/baku/probe.sh "$(command -v ba)"` to repeat just the isolated HIP render. A zero exit requires a nonempty PNG and the HIP result. Disable the switch, reactivate, then check `ba --version` and a CPU render. Independently, with `windowsBlender = true` and a saved scene, run `office-baku-render install && office-baku-render scene.blend still.png 1 && test -s still.png`.
