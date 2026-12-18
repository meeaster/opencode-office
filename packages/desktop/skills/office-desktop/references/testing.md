# Test Office Desktop on Windows from WSL

**Testing an existing install?** Use the headless capture below. It runs a temporary copy of the installed Windows executable against that office's real WSL API. No activation, rebuild, Agent Desktop, foreground window or mouse control required. It tests the installed version, not unpublished source changes.

**Testing changes?** [Build a scratch office](#scratch-install) first. A real `office-desktop build` can replace an installed executable and restart its window. Keep fixture edits, service restarts and uninstall checks in the scratch office.

## Headless capture

Use WSL2 with Windows interop, `wslpath`, Windows PowerShell and Python 3. Set `skill` to the directory containing this skill's `SKILL.md`, and `exe` to the WSL path of the target `office-desktop.exe` under `%LOCALAPPDATA%\\Programs\\Office Desktop - <name> - <id>`. Verify the installation matches the target office and `office-desktop check` passes.

```bash
proof=$(mktemp -d)
capture() { python3 "$skill/scripts/capture.py" "$exe" "$@"; }
capture "$proof/start" --size 1280x840
jq -r '.elements[] | select(.focusable) | .key' "$proof/start/view.json"

cat >"$proof/taps.json" <<'JSON'
[{"t":0.2,"type":"tap","key":"settings"},
 {"t":0.6,"type":"tap","key":"mode:Dark"}]
JSON
capture "$proof/settings" --script "$proof/taps.json" --at 2 \
  --size 1080x720 --expect-key appearance
```

Use a **new output directory per capture**. The helper copies the app, connection, appearance and optional event script into a Windows temp folder. It runs Rune with `--snap`, `--tree`, `--scale 1` and `--fps 60` via PowerShell `Start-Process -Wait -PassThru`. Only the copy's preferences change. The temporary folder is removed on exit. Treat the PNG, tree and any failure log as private; keep them out of Git.

- **Target a page:** `--page github` starts on GitHub when selected in the office. To test actual navigation, tap `nav:github` from another page. Discover keys from the tree or the page's `.key(...)` calls. For keyboard journeys use events such as `{"t":2,"type":"key","name":"Enter"}`.
- **Verify the result:** inspect `view.png` for layout and `view.json` for `accessibility`, `warnings`, and `elements` with `focused: true`. Choose a destination-only key: e.g. `gh:pull` for a loaded PR inspector, not the always-visible sidebar button. Check actual values against the API. A successful process exit, focus change or zero warnings alone doesn't prove that data loaded.
- **Account for time:** `t` and `--at` are simulated seconds. Network and process calls run in wall time. If a tap fails, capture just before it and check the key exists and is enabled. If the tree still says Loading or Updating, move the dependent tap later and increase `--at` (e.g. 30, then 90). A settled error or partial result is evidence to investigate, not a timing failure. Check the endpoint and service before retrying.
- **Keep the boundary clear:** live data can cause real provider reads. Use synthetic data for outage and account-switch tests. Headless runs don't establish OS focus, screen-reader behavior, browser launch or what the user's existing window currently displays. For those, inspect the live window separately; Windows accessibility may expose only the title bar.

## Scratch install

1. Use an isolated WSL user, scratch flake, workspace, state and free API port. Check the contributor with Desktop disabled, then enable `office.desktop.enable` and the contributor. Build the scratch Home Manager activation package and review it before switching only the disposable user.
2. Run `office up && office-desktop check`. Follow `docs/nix/windows.md` for the offline Cargo lock, reviewed cache, MSVC Rust target and licensed `XWIN_MSVC_SYSROOT`. Run `office-desktop build && office-desktop open` explicitly. Capture and exercise the page at compact and wide sizes.
3. For API checks, parse `connection.json` beside it inside the test process. Send `Authorization: Bearer <token>` to `http://127.0.0.1:<port>/api/<package>/…`. Never print or pass the token on the command line. Verify the data, 401 without credentials and 405 for authenticated POST.
4. For live pages change fixture data without pressing Refresh. Verify selection and scroll position, service reconnection, manual Refresh, empty and disconnected states. For lifecycle checks use `office-desktop open` twice: the existing window should come forward. A changed build restarts an open window once with saved appearance; an unchanged build keeps the process.
5. Remove only fixtures you created. Close the scratch window. For a fresh scratch install remove only preferences and themes you created; `office-desktop uninstall` preserves them. Run uninstall while Desktop is selected. Check the scratch installation and shortcut are gone. Stop scratch services with `office down`, restore the scratch generation and verify the personal office stayed unchanged. Report observations, fixture boundaries and any untested behavior.
