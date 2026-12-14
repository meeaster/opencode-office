# Hex from a WSL office

[Hex](https://anoma.ly/hex) is Anomaly's local voice dictation app. This package connects an office whose OpenCode server runs in WSL to Hex installed on Windows, in both directions:

- **Sessions use Hex.** `~/.local/bin/hex` in WSL runs the Windows Hex CLI through interop, so people, scripts and Hex's own skills call `hex`. On WSL, the package's plugin registers Hex's read-only meetings MCP server (`hex mcp`) as `hex` and a `hex` skill with what a WSL session needs to know: Windows paths, where Hex's `~/.config/hex` is, and which commands need the running app.
- **Hex uses the office.** `office up` turns on Hex's Labs switch `opencode-in-wsl`, so Hex on Windows finds the OpenCode server registered in the default WSL distribution's `~/.local/state/opencode/service.json` and calls it over loopback, for Modes rewriting and Annotate's sends. Run the office's server in that distribution.

Install Hex for the Windows user first; Hex updates itself, so the package never pins or downloads a version. The launcher finds `%APPDATA%\hex\bin\hex.com` on every run and needs WSL interop with the Windows drive at `/mnt/c`.

Add this after `yield* Office.Standard(...)` in `office.ts`:

```ts
yield* Office.Hex();
```

The same declaration is available as `import { Hex } from "@office/core/hex"`. Run `office sync` and `office up`.

## Settings

| Setting | Default | Does |
|---|---|---|
| `opencode_in_wsl` | `true` | `office up` runs `hex labs on opencode-in-wsl`, and `office check` warns while the switch is off. `false` leaves the switch as it is. |
| `model` | unset | A speech model id from `hex model list`, such as `cohere_transcribe_2`. `office up` runs `hex model install <id>` unless Hex already selects it, which downloads the model when needed and then selects it; with Hex running the download finishes in the background, and `office check` warns until Hex selects it. Hex refuses an unknown id, and `office up` fails with its message. Unset leaves Hex's model alone. |
| `mcp` | `true` | Registers the `hex` MCP server in OpenCode sessions on WSL. |

Hex streams audio into the model while you talk only with Parakeet Unified English on a GPU ([Hex's Windows notes](https://github.com/anomalyco/hex/blob/dev/docs/windows.md#streaming-dictation)); another model transcribes the whole clip after you release the shortcut.

`office up` fails, in one line, when this isn't WSL with Windows interop or Hex isn't installed for the Windows user; `office check` reports the same as a warning. Neither starts, stops or installs Hex.

The launcher is copied to `~/.local/bin/hex` when it is missing there. After a package update changes it, `mise run hex:install` copies it again.

## Hex's own skills

Hex ships the `hex-annotate` and `hex-personal-commands` skills. They call `hex`, which this package puts on PATH; read their `~/.config/hex` as the Windows profile's, which the package's `hex` skill locates. To offer them, select the `skills` package with Hex's repository as a Git source and enable them by ID (see [Standalone skills](../../README.md#standalone-skills)):

```ts
yield* Office.Skills({
  sources: [{
    id: "hex", repo: "https://github.com/anomalyco/hex.git", track: "dev",
    skills: [{ name: "hex-annotate", path: "skills/hex-annotate" }, { name: "hex-personal-commands", path: "skills/hex-personal-commands" }],
  }],
  enabled: ["hex-annotate", "hex-personal-commands"],
});
```

Then run `office skills update`, review and commit `skills.lock`, and run `office sync`. `dev` is Hex's default branch; the skills there follow the newest Hex.