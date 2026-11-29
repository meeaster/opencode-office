# browser

An `office` package: browser automation for agents, with two tools that do different jobs.

- **[agent-browser](https://github.com/vercel-labs/agent-browser)** drives a headless Chromium of its own, in either mode. Agents use it to verify UI work, for repeatable checks and for anything unattended. The office's container has Debian's Chromium, and `AGENT_BROWSER_EXECUTABLE_PATH` points agent-browser at it. A host-mode office on Ubuntu under WSL can opt into Google Chrome from apt for it instead (see "System Chrome").
- **[Browse](https://opencode.ai/browse)** drives the user's real Chrome, with their logins and extensions, through a relay and the Browse Chrome extension. Only a host-mode office has it.

Sessions get each as an MCP server, `agent-browser` and `browse`, where it applies, and the `browser-automation` skill, which says which to use when (OpenCode's own `browser` skill covers its in-app browser, `tools.browser.*`, present when the desktop app is attached to a session).

## Modes

The office's mode (`opencode:` in `office.yaml`) decides, as declared; the plugin reads it from the package's `.office.json`, which `office sync` writes, and never guesses from where it runs.

- **Host mode:** OpenCode runs on the machine itself, so it has what the machine has: agent-browser, and Browse driving the user's desktop Chrome where there is one.
- **Container mode:** OpenCode runs in the office's container, with no desktop: agent-browser only, and the in-app browser when the desktop app is attached. Browse isn't installed or registered, even for a host session opened in the office.

## Install

It is built into `office`, and `office init` lists it. In `office.yaml`:

```yaml
packages:
  - name: browser
```

Run `office sync`, then commit the changed `office.lock` (host mode) or `machine.packages.toml` (container mode). Sync also manages the package copy in `.office/packages/browser/` and, on a host, the package's mise setup in `.office/mise/browser.toml`.

| Setting | |
|---|---|
| `agent_browser_tools` | The tool profiles the agent-browser MCP server starts with, as `agent-browser mcp --tools` takes them: `core` by default (navigation, snapshots, interaction, screenshots), a comma-separated list such as `core,network,debug`, or `all`. `agent-browser mcp --help` lists the profiles. Empty for no agent-browser server |
| `browse` | `true` by default: a host-mode office installs Browse and sessions get the `browse` server. `false` for neither. No effect in container mode |
| `deadbolt` | `false` by default. In WSL host mode, manage the Deadbolt CLI and Windows Chrome native extension, independently of Browse. No effect in container mode. |
| `system_chrome` | `false` by default. `true` in a host-mode office on Ubuntu 24.04 or 26.04 amd64 under WSL: agent-browser launches Google Chrome Stable from Google's apt repository, which the user installs once (see "System Chrome"). Independent of `browse`. No effect in container mode or on another machine |

A change reaches sessions when `office sync` writes the resolved settings, without restarting OpenCode.

### Deadbolt in Windows Chrome

Set `deadbolt: true` under the browser package settings, then run `office sync` and `office up`.
On Ubuntu WSL with Windows interop, Python 3.11+ and the Windows .NET Framework 4 compiler,
`up` reuses `~/.local/bin/deadbolt` or installs it with Deadbolt's official dev-channel installer.
It registers `%LOCALAPPDATA%\Deadbolt\extension-native` with Deadbolt's updater and connects
Windows Chrome to that WSL user's CLI via a current-user native messaging host.
In `chrome://extensions`, enable Developer mode and **Load unpacked** from the printed folder.
Create or unlock your vault using Deadbolt itself. `office check` checks the registered bridge's
native messaging handshake; a locked or not-yet-created vault is valid. Loading the extension in
Chrome and granting any access to an agent are separate user actions.

Run `deadbolt update --check` to check for releases, then `deadbolt update` and click **Reload**
in Chrome to update the CLI and extension together. `office up` refreshes the bridge when its
package changes. Turning the setting off leaves the installation and vault intact.

## agent-browser

`office.ts` registers `npm:agent-browser` at the version the package was tested with. In host mode, `office.lock` holds the desired release and `office up` installs it. Use `office bump` to select a release or pin an exact version at or above the minimum in `machine.toml`. In container mode, `machine.packages.toml` holds the pin and the container installs it at start. `office upgrade-tools` can update the pin in either mode. Agent-browser needs Node: a project `mise.toml` supplies it in that project's folders; `machine.toml` can supply it everywhere.

The plugin registers only the applied executable on the host, and reloads when the active tools change. Inside the office's container it uses the container's `agent-browser`.

## Browse

In a host-mode office with `browse` on, Browser requires Bun to run the install script. Sync writes `.office/mise/browser.toml` with a `[hooks]` `postinstall` and a `browser:install` task. Both put the office's applied tools on PATH, as in this example with the PATH prefix omitted:

```toml
[hooks]
postinstall = "test -x \"$HOME/.local/bin/browse\" || bun \"{{ config_source | canonicalize | dirname }}/../../.office/packages/browser/scripts/install-browse.ts\""

[tasks."browser:install"]
env = { OFFICE_ROOT = "{{ config_source | canonicalize | dirname }}/../.." }
run = "bun \"$OFFICE_ROOT/.office/packages/browser/scripts/install-browse.ts\""
```

mise reads the fragment only through the link sync makes in its global conf.d, and both find the script from the fragment's own path, so they work from any folder. So the first `mise install` (`office up` runs it in host mode) installs Browse, and later ones leave it alone. `mise run browser:install` reinstalls it, from any folder, to repair a broken binary. `scripts/install-browse.ts` does what Browse's own installer does without its setup step: it reads the stable channel's manifest from Anomaly's release service, picks this machine's build (Linux or macOS, x64 or arm64, the baseline build without AVX2, musl), checks the download's size and SHA-256 against the manifest, and renames `package/bin/browse` over `~/.local/bin/browse`. It runs no `browse install`, edits no agent configs and pairs nothing. Then pair Chrome once:

```sh
~/.local/bin/browse pair
```

**Browse is installed once and never pinned**, unlike everything else an office runs: it updates itself, as its Chrome extension does from the same publisher, and the two negotiate a protocol, so a pinned relay would drift out of compatibility with the extension; and it releases too often to pass a minimum release age.

The plugin registers `~/.local/bin/browse mcp` (or under `$XDG_BIN_HOME`, or `$OPENCODE_BROWSER_HOME/bin`) when the office is in host mode, `browse` is on and the file exists. It never looks on the PATH, where xdg-utils' unrelated `/usr/bin/browse` can come first. `office check` fails the package's line in host mode while Browse is missing, naming `mise install` and the task, and notes, without failing, that `browse` has no effect in a container-mode office.

When the office moves to container mode or `browse` is turned off, sync removes the hook and the task from the fragment. Browser no longer requires Bun. The installed binary, its relay and the pairing stay with the machine: `~/.local/bin/browse uninstall` removes them.

## System Chrome

By default agent-browser on a host launches the Chrome for Testing it downloads itself (`agent-browser install`) into `~/.agent-browser/browsers/`, which nothing updates. With `system_chrome: true`, in a host-mode office on Ubuntu 24.04 or 26.04 amd64 under WSL, it launches `/usr/bin/google-chrome-stable` instead: Google Chrome Stable from Google's apt repository, the same binary WSLg runs when the user opens Chrome, patched by apt with the distribution's updates. Each agent-browser launch is headless, with a temporary profile of its own, so it never shares the user's Chrome profile, logins or windows. Browse, a separate setting, keeps driving the user's everyday Windows Chrome. The container is unchanged: Debian's Chromium, refreshed with the image (`office up --refresh`).

Browser registers a system recipe for it (see the office README's "Tools"). `office sync` writes the setup to `.office/mise/browser.toml` and `AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/google-chrome-stable` to the office's environment file, which terminals and the managed OpenCode server source. To turn it on, set `system_chrome: true` and run `office setup`, on a new machine or one whose office already runs. Setup lists what the machine lacks and, on your yes in a terminal, has mise install it from that terminal, asking for your sudo password; with everything in place it asks nothing. Without a terminal it installs nothing and says to rerun it in one.

- **The repository.** `scripts/google-chrome-apt-source.sh` runs first, as the setup's `pre-packages` hook. When the source is missing it installs `ca-certificates`, `curl` and `gnupg` from the distribution, fetches Google's signing key over HTTPS checked against the distribution's CA certificates, accepts it only when its primary key is `EB4C 1BFD 4F04 2F6D DDCC EC91 7721 F63B D38B 4796` (Google's Linux package signing key), and writes the source exactly where and as Chrome's package does: `/etc/apt/sources.list.d/google-chrome.sources` (`https://dl.google.com/linux/chrome-stable/deb/ stable main`, amd64), `Signed-By: /usr/share/keyrings/google-chrome.gpg`. Chrome's postinst and its daily cron job take both over and keep Google's keys current, so there is one source and no second keyring. A `google-chrome.list` for Google's older address (Chrome's own from earlier releases, or one added by hand) is retired as Chrome's postinst retires it, with an `/etc/apt/keyrings/google-chrome.gpg` no source names any more. With the source in place it changes nothing and asks for no sudo; `--check` only says what a run would change, which is how setup asks.
- **The packages.** apt installs `google-chrome-stable` with its own dependencies, and `system/google-chrome.toml` adds what agent-browser 0.43.0's `install --with-deps` list has that they don't bring on either release: `libnss3-tools` (certutil, for `--ca-cert`), `fonts-noto-color-emoji` and `fonts-noto-cjk`. agent-browser itself needs nothing installed: no `agent-browser install`, and never `--with-deps`.
- **Updates.** It installs `unattended-upgrades` (Ubuntu has it already) and writes `/etc/apt/apt.conf.d/51office-google-chrome`, which adds `origin=Google LLC,label=Google,codename=stable,site=dl.google.com` (the Origin, Label and Codename of the repository's signed Release file) to `Unattended-Upgrade::Origins-Pattern`. An apt list adds to the others, so the distribution's origins and the administrator's stay; whether and when unattended-upgrades runs stays as `/etc/apt/apt.conf.d/20auto-upgrades` says.

- **The proof.** Once `office up` has installed agent-browser, setup runs `scripts/verify-system-chrome.sh` in a fresh shell holding only the office's environment file: in a session of its own (so a new agent-browser daemon, which takes that environment) it opens a page headless and reads it back, and finds the browser by the temporary profile agent-browser made under the script's own `TMPDIR`, which must have been started as `/usr/bin/google-chrome-stable` with `--headless`. Setup fails if it doesn't.
- **The server.** The managed OpenCode server takes the variable when it starts. When it is already running, setup offers to restart it (see the office README's "Tools"); deferred, it keeps serving, its sessions' agent-browser launches its own Chrome until then, and the browser-automation skill says so in each session.

`office check` fails the package's line until Chrome, the source, certutil, both fonts, unattended-upgrades and the apt.conf.d file are on the machine, and notes a `system_chrome` that is on where it doesn't apply; it shows a pending restart as a warning. Seeing Chrome itself in a WSLg window is a separate check, at the desktop. Turning `system_chrome` off removes the setup and the variable; Chrome, its source and the apt.conf.d file stay (`sudo apt-get remove google-chrome-stable`, and delete `/etc/apt/apt.conf.d/51office-google-chrome`).
