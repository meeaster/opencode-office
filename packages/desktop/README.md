# Office Desktop

Desktop builds one native Windows application per office. The selected packages
supply pages in its sidebar and operations on its WSL service. Open the application
without a chat session. The client and service are read-only: only GET is supported.

**Packages** shows the office's inventory, including packages without a page.
**OpenCode** reports server status, activity and configured automations. Its [Context tab](../opencode/README.md#office-desktop--opencode) inspects a session’s token usage and prompt contributions.
Select **Cron** to inspect schedules and overlapping jobs, **Knowledge** to
follow articles to their evidence, and **Workflows** to inspect procedures
and their run history. Each page comes from its contributing package.

Follow a resource link to open it in the same window when exactly one
selected page recognizes it. Use **Back** in the header to retrace those
links. Choosing a page in the sidebar or opening Settings clears that
history. Other HTTPS links open in the default browser.

## Install

Use Windows x64 with WSL2, Windows interop, localhost forwarding, Windows
PowerShell and a systemd user manager. Build in WSL with Git, Rust (tested with
1.100.1), the `x86_64-pc-windows-msvc` Rust target, `cargo-xwin` (tested with
0.24.2), Clang and LLVM including `llvm-ar` and `llvm-rc` (tested with 18). Provision these
on the machine before syncing. `cargo xwin` needs the Microsoft SDK and CRT;
prepare its cache and review its license terms before the first unattended
build. First use also downloads Rune and Rust dependencies.

Cargo renders [Bookend](app/bookend.svg) for the sidebar and embeds an icon
with sizes from 16 to 256 pixels in the Windows executable. Explorer, the Start
shortcut, the taskbar and the window title bar use that same resource.

In `office.ts`, add `import { Systemd } from "@office/core/systemd"` and `import { Desktop } from "@office/core/desktop"` and `import { Workflows } from "@office/core/workflows"` at module scope. Inside the generator after `Standard`, add or edit these calls:

```ts
yield* Systemd();
yield* Desktop();
yield* Workflows();
```

Run `office sync` for the build and installation, then `office up` for the user
service. Run `office check` and `office desktop open`, or find **Office Desktop**
in Start. Additional offices use a shortcut with the office name and a unique
suffix when the plain name is taken. Windows needs WSL running for live data.
Opening the same office again brings its existing window forward. Different
offices can run side by side. If API contributors or
their code or settings change, sync the new client and run `office up --upgrade` to
apply the changed service definition. Plain `office up` reports the pending
change. The running process loads handlers once at startup.

`desktop` accepts these optional settings:

- `port`: WSL loopback port (default `47831`); choose a distinct port for
  another running office. After a change sync and apply the service update
  with `office up --upgrade`.
- `runeSource`: absolute WSL path to a local Rune checkout for development.
  Otherwise the builder fetches its pinned revision. A moving checkout may
  require corresponding source or dependency changes.

## Appearance

Settings offers System, Light and Dark. The built-in themes are
OpenCode (default) and Dracula. Choose **Settings → Theme → Dracula** and
**Dark** for the classic purple-on-charcoal palette, or **Light** for its
light counterpart. An imported theme with ID `dracula` overrides the bundled one.
Put OpenCode **desktop** theme JSON files in `themes/` next to the Windows
executable and relaunch. Choose the theme in Settings. The importer maps the
light and dark palettes (or legacy seeds) to Rune colors with OpenCode typography.
Rune derives semantic colors and adjusts contrast. CSS overrides, secondary
accents and interactive/diff overrides are not reproduced. Preferences are local
to this installation.

## Lifecycle

- `office desktop build` rebuilds and installs the selected pages from the
  installed project. Sync after changing selection or updating installed collections.
  Cargo reuses the workspace lock and target cache under `<state>/data/desktop`.
  `windows-exe.txt` there contains the installed path.
- Leave Desktop open during development. Both build and sync automatically
  restart an open window when the executable changes. The selected package
  and theme persist; navigation within a page starts over. An unchanged build
  or compilation error leaves the window alone. A closed app stays closed.
  For core edits, point the consuming project at a reviewed Git commit,
  run `office install --resolve`, review the lock and run `office sync`.
  Rebuilding the launcher alone does not update the installed collection.
- The application and shortcut are per Windows user. The connection file beside
  the executable contains a bearer token; keep it private. The WSL service
  binds only `127.0.0.1`. `GET /health` identifies the running office; requests
  under `/api/<package>/` and `GET /events` require authentication.
- Live pages share one background connection to `/events` (server-sent
  events). The app reads a snapshot on connection and after reconnecting.
  Only the visible page requests changes. **Refresh** requests a fresh
  snapshot manually. No OpenCode session needs to be open.
- `office desktop serve` runs the server in the foreground for development.
  Use it instead of the managed service on the same port. Restart it after
  changing API code. `office down` stops the managed service with the other
  office services. The Windows installation survives.
- To remove the app and shortcut (preserving preferences and imported themes), close it and run `office desktop uninstall` **before**
  removing `desktop` from `office.ts`. Remove the selection, sync and run
  `office up` to reconcile the service. Running sync with Desktop still
  selected installs the app again.

## Add a page

Use the [office-desktop skill](skills/office-desktop/SKILL.md) and the
[Workflows integration](../workflows/desktop.ts). A package can register
one native page and one API handler with an optional event source through `integrations` in `Package.declare`. Only
selected contributors are compiled. The shell owns navigation, appearance
and authenticated requests; a package owns its page state and business logic.
See [native pages](skills/office-desktop/references/ui.md) for routing,
bookmarks and reading another package's API.
Package code runs as the user on the respective machine. A broken page
crate can prevent the whole client from building.
