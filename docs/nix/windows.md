# Windows and physical-host integrations

These are opt-in Home Manager modules for x86-64 Linux. In the [consumer template](README.md), add, for example:

```nix
office.toolsLock = ./tools.lock.json;
office.opencode.enable = true;
office.browser = { enable = true; browse = false; };
office.baku.enable = true;
```

[Generate the tool lock](updates.md#first-lock-or-changed-selection), admit and switch the profile. Run `agent-browser --version`, `ba --version`, `office check`. The default browser is Nix Chromium, separate from the signed-in Windows browser. No Windows host is needed for that example.

For a Windows x64 machine with WSL2, `/mnt/c`, interop, Windows PowerShell, localhost forwarding and a systemd user manager, select the integrations you actually use:

```nix
office.toolsLock = ./tools.lock.json;
office.opencode.enable = true;
office.desktop.enable = true;
office.agent-desktop.enable = true;
office.hex = { enable = true; model = "cohere_transcribe_2"; };
office.browser = { enable = true; agentBrowserTools = "all"; browse = true; };
office.baku = { enable = true; wslHip = true; };
```

The MCP commands and skills go through `office.agent`. For `office check --wait`, also [configure a managed server and password file](README.md#start-with-no-agents). Select Windows-only servers only where they can start: absent interop now produces an explicit failure instead of silently omitting the MCP. After a profile change, restart an interactive agent or approve the changed server generation with `office up --upgrade` from an outside terminal. A running agent no longer watches a mutable tools link. Disable a module and switch to remove its launchers and contributions. This does not undo external app settings, remove Windows files or terminate already running apps.

## Commands and settings

| Previously | Nix edition |
|---|---|
| `Browser({agent_browser_tools, browse, system_chrome, deadbolt})` | `office.browser.{agentBrowserTools,browse,systemChrome,deadbolt}`. Defaults: `"core"`, `true`, `false`, `false`. Empty tools string disables only the headless MCP. `systemChrome = false` selects generation-owned Chromium (signed-cache policy, no apt or vendor update); `true` selects an already maintained `/usr/bin/google-chrome-stable` instead of installing apt packages. |
| `mise run browser:install` and automatic Browse updates | Switch installs the pinned Linux Browse **0.4.0** relay; the launcher sets `OPENCODE_BROWSER_AUTO_UPDATE=0` and `OPENCODE_BROWSER_UPDATE_CHECK=0`. Run `browse pair` once. The Chrome extension still updates separately. If the protocol changes the pair can break: review a matching relay release and hash, rebuild, restart the old relay and check pairing. Do not run a second self-updating relay. |
| `office up` for Deadbolt | With the owner's WSL CLI already at `~/.local/bin/deadbolt`, `office-deadbolt register`, then `office-deadbolt check`. Registration uses the existing script, compiles the Windows bridge and tests native messaging. The extension and native host must already be registered with the CLI. Office refuses the vendor installer. |
| `AgentDesktop({version})` | `office.agent-desktop.version`, default `"1.3.1"`, sets the packaged version and the upstream floor. `agent-desktop mcp` starts the Windows binary via WSL with the office root's hashed state key. |
| `Hex({opencode_in_wsl,model,mcp})`, `office up` | `office.hex.{opencodeInWsl,model,mcp}`, then `office-hex apply` and `office-hex check`. The default enables Labs and meetings and leaves the model alone. Setting Labs false leaves that switch alone. Select an already installed model. Office refuses a model download before invoking the installer. `hex` discovers the external Windows app per call; `executable` may instead name an absolute launcher. |
| `Baku({wsl_hip})` | `office.baku.wslHip`. Nix Office supports Linux Blender only; the legacy `windows_blender` and `hip_device` settings are withdrawn. `ba`, `baku` and `style-pack` move together. With `wslHip` enabled, activation renders a Cycles test **before** replacing the profile; failing stops the switch. The ROCm environment applies only to `ba`. Switch with it false to restore standard `ba`. Shut down old sessions with `ba session.shutdown` before testing a changed backend. |
| `Desktop({port,system_llvm,runeSource})`, `office desktop …` | `office.desktop.port` defaults to 47831. Nix supplies LLVM, Clang, LLD, cargo-xwin and the pinned Rune source (override `runeSource` only with reviewed public source). Use `office-desktop workspace`, `serve`, `check`, `build`, `open`, `uninstall`. Build and Windows install are explicit, not part of `office up`. Close the window and uninstall before disabling or moving the office. |

## Windows profile delivery

`office.windows.enable` defaults to `false`. Enable it before contributing
`office.windows.installs.<name>`. For OpenCode, select:

```nix
office.windows.enable = true;
office.opencode = { enable = true; windowsDesktop = true; };
```

Switch the profile. Activation syncs [Rune plugins](agents.md) after the machine
claim. Run `office status | jq .providers.windows` and `office check` to inspect
the result. From an outside terminal run `office up --upgrade` to install or
update executables and installers **and approve pending service upgrades**.
Plain `office up` leaves Windows apps alone. Close a `held` app and retry;
Office never kills it. Missing, held and drifted installations fail `office check`.
Without a Windows host the provider reports `unavailable` and skips the work.

Targets have `root = "roaming"` or `"local"` and a relative, slash-separated
`path`. Windows PowerShell and `wslpath` locate the profile. To sync via an
existing mounted directory without interop, set `office.windows.appData`
(Roaming, replacing `office.opencode.windowsAppData`) or `office.windows.localAppData`
(Local). Missing mounts are skipped. Use separate, non-overlapping destinations.

```nix
office.windows.installs = {
  templates = {
    kind = "sync";
    source = ./templates;
    target = { root = "roaming"; path = "Example/Templates"; };
  };
  viewer = {
    kind = "executable";
    source = ./reviewed/viewer.exe;
    version = "1.2.0";
    target = { root = "local"; path = "Programs/Viewer/viewer.exe"; };
  };
};
```

A sync source is a directory of ordinary files. Activation replaces and
withdraws only directories marked `.office-owner` for this office. The `rune`
adapter manages individual plugin directories under a shared parent. Reactivate
with the mount available to retry sync. Keep credentials outside these sources.
An executable source is an already built, reviewed artifact. Office checks
its SHA-256 against the selected file, stages replacements alongside it and
keeps an adjacent ownership marker. Removal is manual. This does not build
Office Desktop or manage its connection, shortcuts or launcher.

## OpenCode Windows client

`office.opencode.windowsDesktop` contributes the supported `installer` adapter,
`opencode`. It compares the HKCU uninstall entry's `DisplayVersion` exactly
with the activated CLI version. The vendor updater remains enabled; a newer
registered version also counts as drift. Review the selection before retrying.

For a missing or mismatched version the explicit upgrade selects the x64 or
ARM64 Windows asset from the allowlisted
[official release](https://github.com/anomalyco/opencode/releases).
Both release and asset must meet the policy age
(72 hours by default). Windows verifies the GitHub SHA-256 and Anomaly Innovations
Authenticode signature before running `/S /currentuser`. The helper removes
the temporary download and checks the registered version. Manage removal in
Windows; a generation rollback does not uninstall the app. This is separate
from Office Desktop.

## Office Desktop

The held `desktop` service runs the Bun API. For a foreground run use `office-desktop serve` instead. The service binds to IPv4 loopback and creates `${office.stateDir}/desktop/connection.json` (0600) after binding. Only its **path** appears in the manifest. `office-desktop check` compares the health response to the selected generation. The Windows installer copies the connection into the per-user installation. Rebuild after changing port or pages. GET `/health` is public; the other routes require the connection's bearer token. Do not print or put the connection in a flake.

The bundled Packages page shows the serving generation's tool inventory. A module can add a native page crate and a read-only API independently, keyed by contributor ID (lowercase letters, digits and non-leading hyphens):

```nix
{ config, lib, ... }: {
  config = lib.mkIf config.office.desktop.enable {
    office.desktop.pages.notes = ./ui;
    office.desktop.apis.notes = ./api.mjs;
  };
}
```

The crate exports `pub fn page() -> Box<dyn office_ui::Page>`; see `packages/office/desktop/ui`. The Bun module exports `handle({ office, tools, request, path })` returning a Response or Promise, with `/api/notes` removed from `path`. Use `tools.<id>.bins.<name>` for generation-bound commands. For relative imports use `"${./server}/api.mjs"` to include the directory. Optional `events({ office, tools, invalidate })` starts a watcher and calls `invalidate(key)` when the UI should refresh. Subscribers receive the owners on connect and coalesced key lists over `/events`. Legacy Effect handlers need adapters; they are not auto-discovered.

### Built-in read-only APIs

With Desktop enabled, each page below registers its API under `/api/<owner>`.
Compare `.desktop.pages` and `.desktop.apis` in the activated manifest. Switch
and approve the Desktop service with `office up --upgrade` to change its
settings, handlers or tool versions. The Office page lists activated tools.

| Owner | Selection and data |
| --- | --- |
| github | Enable GitHub. The service user's `gh` login supplies pull lists, detail, Jira links and contributions, independently of MCP. |
| atlassian | Enable Atlassian with TWG. Set `jira.site` and `jira.boards` and log in with `twg` for active sprints, backlog and issue detail. |
| cron | Enable at least one job. Score uses the service generation's schedules, Home Manager unit files, live user manager and today's journal. |
| knowledge | Enable Knowledge. Library, source/evidence records and local review history follow workspace and database changes. |
| workflows | Enable Workflows. Read the catalog, documents and run history. Keep private values outside documents: config redaction recognizes sensitive key names, not secret text. |
| opencode | Enable OpenCode. For activity, automations and context inspection configure its managed server. The user unit PID, executable, local listener and authenticated API must agree. Context detail can include prompt text. |

The four local pages subscribe to `/events` and refresh on reconnect. GitHub
and Jira use explicit refresh and the package readers' caches. API delivery
reuses package decoders and projections with a locked Bun/Effect runtime.
The seven [npm artifacts](../../nix/modules/desktop/runtime/package-lock.json)
have registry publication times and a [Socket Firewall admission record](../../nix/policy/ledger.json)
for those exact bytes; Nix fetches by integrity hash. Runtime auto-install is disabled.
`nix/tests/run.sh windows-desktop-api` starts the real Linux API with fixture
GH, TWG, user manager, journal and loopback OpenCode responses; it checks
access failures, malformed and unavailable data, and live reconnection.

## Acquisition

With the default selection, Agent Desktop 1.3.1 still ships its launcher
inside the packaged tool. Both the archive and extracted executable must
match their reviewed digests. Installing a new controller alone keeps that
selection and its executable path.

To track Agent Desktop, keep `office.agent-desktop.enable = true`, set
`office.tools.agent-desktop-windows.source = "upstream"` and follow the
[lock migration](updates.md#first-lock-or-changed-selection). Linux admission
verifies release and asset ages and the publisher archive digest. Packaging
checks for an x86-64 PE. For known versions the launcher build also checks the
reviewed executable hash. For a new version its executable digest is derived
from the verified archive and embedded in the immutable wrapper. Every
launch checks that digest before passing the same state key and arguments
to the Windows process. The MCP command still uses `agent-desktop mcp`.

Before the first switch, run the candidate generation's
`home-path/bin/agent-desktop --version` under WSL on the target Windows
host and compare it with the lock. The updater runs this preflight outside
the Linux build before activation and stops on missing interop or a version
mismatch. WSL interop can fail a single call, so it tries a failing command up to
three times; a wrong version stops at once. Verify the MCP connection on a disposable window. Keep the old
generation for rollback; Windows app state lives outside the generation.
`agent-browser`, `browse`, `baku` and `cargo-xwin` can also opt into the
[publisher channels](tools.md#opt-in-to-scheduled-tool-updates). Their
packaged versions below remain the defaults.

Nix substitutes and `fetchurl` downloads are **not Socket Firewall screened**. See the source, date and SHA-256 in each module and the tool provenance (including `dependencies` for companion assets). See [acquisition controls](acquisition.md) for their required evidence. The pins are agent-browser 0.43.0, Browse 0.4.0, [Agent Desktop releases](../../packages/agent-desktop/releases.json), cargo-xwin 0.24.2, Rune `5f247285`, Baku 0.6.1 binary and `style-pack` from the corresponding [revision with forge-event evidence](../../nix/policy/git.json) `6f66abc372071d192bc8875b97ec1c2caf73a1df` and optional [ROCm 7.2.4 and librocdxg 1.2.2](../../packages/baku/scripts/hip.sha256). The six [ROCm pins](amd.md) require signed repository verification and individual policy-age observations. Review age for **each** dependency, not just the parent tool. External Windows apps, model downloads, Deadbolt/Chrome extensions, system Chrome, GPU drivers, Cargo cache and Microsoft SDK/sysroot are outside Nix acquisition and screening. They need separate owner review. No compatibility or release-age guarantee for these external supplies.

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

  Verify the shortcut, page navigation, refresh, theme persistence and window replacement, then close and run `office-desktop uninstall`. The Linux checks cover workspace assembly, API and events. Check the six built-in pages with real data, especially context detail and review/run history. Native rendering, real logins and live provider data are unverified.
- On an unlocked desktop: `agent-desktop --version && office check --wait`; in a fresh session call `desktop_status` and snapshot a test window. `hex --version && office-hex apply && office-hex check && office check --wait`; verify dictation and `list_meetings` with disposable data.
- `browse pair && browse status`; open a disposable tab through the extension, restart the relay and repeat. With `deadbolt` selected run `office-deadbolt register && office-deadbolt check` and load the printed unpacked extension directory in Windows Chrome.
- With `systemChrome` selected, provision the [Ubuntu prerequisites and update policy](../../packages/browser/system/google-chrome.toml) with the host administrator. From the collection checkout run `AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/google-chrome-stable bash packages/browser/scripts/verify-system-chrome.sh` to verify the launched process and a headless page read.
- On supported AMD hardware switch with `wslHip = true`, then run `office check`. From the collection checkout run `bash nix/modules/baku/probe.sh "$(command -v ba)"` to repeat just the isolated HIP render. A zero exit requires a nonempty PNG and the HIP result. Disable the switch, reactivate, then check `ba --version` and a CPU render.
