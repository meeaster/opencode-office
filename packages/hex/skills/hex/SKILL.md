---
name: hex
description: Use Hex, the owner's voice dictation app on Windows, from WSL. Use to transcribe an audio or video file, read dictation history or recorded meetings, read a Hex Annotate capture, or change a Hex setting or Labs switch.
---

# Hex from WSL

Hex runs on Windows. `hex` in this WSL session is a launcher that runs the owner's installed, self-updating Hex CLI through WSL interop; always call `hex`, never a path under `/mnt/c`. Look commands up with `hex --help` and `hex <command> --help`.

- **Running app.** Exit 3 means Hex isn't running. Control commands (status, dictation, settings, model, window) need it; `transcribe`, `history`, `meetings list|show|search`, `labs` and `mcp` read files and work without it. Ask the owner before `hex start`.
- **Transcribe** a file with `hex transcribe <file>`: a Linux path works, and it prints the text.
- **History** of dictations: `hex history` (`--since 3d`, `--grep`, `--json`).
- **Meetings**: the `hex` MCP server's tools when this session has them, otherwise `hex meetings`.
- **Paths Hex prints** are Windows paths (`C:\…`); read them with `wslpath -u '<path>'`.
- **Hex's `~/.config/hex`** (personal transformations, `hex commands`) is in the Windows profile, not this home. Its folder: `"$(wslpath -u "$(cd /mnt/c && /mnt/c/Windows/System32/cmd.exe /d /c 'echo %USERPROFILE%' | tr -d '\r')")/.config/hex"`. Read `~/.config/hex` in Hex's docs and skills as that folder.
- **Labs switches** change the owner's app: `hex labs list` shows them; ask before `hex labs on|off <name>`. Annotate's agent tools (`hex annotate inspect|zoom|frames`) need `annotate-agent-tools` on. `opencode-in-wsl` is how Hex reaches this office's OpenCode server, and the office manages it.