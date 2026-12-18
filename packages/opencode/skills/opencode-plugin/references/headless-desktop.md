# Headless Windows Rune (OpenCode 2.6.3)

Use the matching Windows OpenCode desktop executable in a disposable Windows profile with a fresh working directory. Copy only reviewed plugin folders into `plugins\` there. Use a test server reachable from Windows and an existing test session. Keep screenshots, trees and logs private.

From PowerShell set `$exe` to the absolute executable path, `$server` to the test URL and `$session` to the session ID. Use paths without spaces for the arguments below.

```powershell
$flags = "--plugin-dir plugins --server $server --session $session"
$p = Start-Process $exe -WorkingDirectory $PWD.Path -Wait -PassThru `
  -ArgumentList "$flags --plugin-index --snap header.png --tree header.json --size 1280x840 --at 12" `
  -RedirectStandardError rune.log -RedirectStandardOutput rune.out
if ($p.ExitCode) { throw "Rune exited $($p.ExitCode)" }
Select-String -Path rune.log,rune.out -Pattern 'office-|session.header|error'
```

1. Check the index for the expected ID, version, source, `Dev, On` and contribution (e.g. `office-warming.warming session.header`). This proves registration.
2. Inspect the PNG and tree for the active session, control and expected RPC-backed value. Check the test server received the intended scope. `--at` uses simulated time; increase it for pending network work. A settled error needs diagnosis.
3. Use `--script actions.json` with timed Rune input events targeting the observed control. Capture the changed state, confirm the test server received the action once, then switch sessions and check isolation. Repeat after a visible source edit with fresh output files.
4. Report the desktop version, server or mock, observed behavior and any missing checks. `--plugin-dir` skips installed-plugin approval. Verify the installed folder and permission prompt separately in the stable app with the owner.
