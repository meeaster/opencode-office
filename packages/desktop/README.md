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
PowerShell and a systemd user manager. The build runs in WSL with
`cargo xwin rustc --target x86_64-pc-windows-msvc`. What it needs:

- **cargo-xwin** (tested with 0.24.2) is a shared tool the package requires,
  `github:rust-cross/cargo-xwin`, the upstream release binary. `office up`
  installs it, and the build runs that copy, whatever else is on PATH.
- **The `x86_64-pc-windows-msvc` Rust target** is added by the build itself
  (`rustup target add`, which does nothing once it is there).
- **Rust** (tested with 1.100.1) stays the machine's: add a line such as
  `rust = "1.100.1"` under `[tools]` in the office's `machine.mise.toml`, which
  `office up` installs with rustup and cargo.
- **Clang and LLVM 18**: `clang` (which cargo-xwin runs as `clang-cl`),
  `llvm-ar` and `llvm-rc`, found on PATH or in `/usr/lib/llvm-18/bin`. On
  Ubuntu 24.04 under WSL, set `system_llvm: true` and run `office setup`,
  which offers to install `clang-18`, `lld-18` and `llvm-18` from apt once
  (mise asks for your sudo password). Elsewhere, install them yourself.
- Git, to fetch Rune.

Before it fetches or compiles anything, the build checks these and stops with
one line naming everything missing and how to add it; `office check` reports
the same on the package's line. The build runs in `office up`, after the shared
tools (cargo-xwin among them) are installed, so a missing toolchain stops
`office up` with that line rather than `office sync`.

`cargo xwin` downloads the Microsoft CRT and Windows SDK on the first build into
its cache (`~/.cache/cargo-xwin`, or `XWIN_CACHE_DIR`) and reuses it after. It
asks no question first: by using it you accept
[Microsoft's license terms](https://go.microsoft.com/fwlink/?LinkId=2086102),
as cargo-xwin's README says, so review them before the first build. First use
also downloads Rune and Rust dependencies.

Cargo renders [Bookend](app/bookend.svg) for the sidebar and embeds an icon
with sizes from 16 to 256 pixels in the Windows executable. Explorer, the Start
shortcut, the taskbar and the window title bar use that same resource.

Desktop requires Mise Integration, Systemd and Tools, all included in `Standard()`. OpenCode is optional; selecting it adds the `office-desktop` skill to sessions.

In `office.ts`, add `import { Desktop } from "@office/core/desktop"` at module scope. Inside the generator after `Standard`, select Desktop:

```ts
yield* Desktop();
```

Run `office sync`, which writes the service's connection file, then `office up`,
which starts the user service, then builds the application and installs it for
the current Windows user. Run `office check` and `office desktop open`, or find **Office Desktop**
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
- `system_llvm`: `false` by default. `true` in an office on Ubuntu 24.04 amd64
  under WSL: `office setup` offers to install Clang, LLD and LLVM 18 from
  Ubuntu's apt repository for the build, once, asking for your sudo password.
  No effect on another machine.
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

- Every `office up`, plain or `--upgrade`, builds and installs the selected
  pages from the installed project; Cargo does nothing when nothing changed.
  After changing selection or a page, or updating installed collections, run
  `office sync` then `office up` (`office refresh` does both), or
  `office sync` then `office desktop build`, which builds and installs
  without the rest of `office up`.
  Cargo reuses the workspace lock and target cache under `<state>/data/desktop`.
  `windows-exe.txt` there contains the installed path.
- Leave Desktop open during development. `office up` and `office desktop build`
  automatically restart an open window when the executable changes. The selected package
  and theme persist; navigation within a page starts over. An unchanged build
  or compilation error leaves the window alone. A closed app stays closed.
  For core edits, point the consuming project at a reviewed Git commit,
  run `office install --resolve`, review the lock and run `office sync` and
  `office up`.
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
  `office up` to reconcile the service. Running `office up` or
  `office desktop build` with Desktop still selected installs the app again.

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
