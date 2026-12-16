# Baku

[Anomaly's Baku](https://github.com/anomalyco/baku) includes headless Blender, the `ba` command and a skill for editing scenes with Psychoscript. Each named session keeps its scene in memory between commands.

On Linux x86-64, `office up` installs `zstd` as a shared tool before Baku's installer unpacks its archive. The installer also needs curl, tar, signature verification (OpenSSL 3 or OpenSSH 8.1+) and Blender's X11 and OpenGL client libraries. Baku also supports Apple silicon macOS.

Add `yield* Office.Baku()` after `yield* Office.Standard(...)` in `office.ts`, then run `office sync` and `office up`. The package runs Anomaly's stable installer when `~/.local/bin/ba` is missing. An existing installation should use Baku's default data directory, `${XDG_DATA_HOME:-$HOME/.local/share}/baku`. OpenCode loads `current/skills/baku/SKILL.md` from that directory and watches the file for changes, so the instructions follow the installed version.

The package also provides `style-pack` for building and reviewing reusable visual styles. On `office up`, it reads `ba --version` and extracts the skill and its references from the matching upstream Git tag into `.office/data/baku/style-pack/`. Run `office up` again after upgrading Baku. A matching installation needs no download. `office check` reports missing or mismatched skills. OpenCode watches both skills and offers `style-pack` only for the matching release.

In a fresh session ask OpenCode to load `baku` and render a small scene. To check the CLI directly:

```sh
ba --session check session.ping
ba --session check session.info
ba --session check session.shutdown
```

Use a different session name for each project. Save a `.blend` before shutting down. For GPU rendering check the actual device in the render result: Cycles defaults to CPU even if a GPU is available. On WSL, Windows GPU access does not guarantee Blender can use the device inside Linux.

## Render directly in WSL2 with AMD HIP

Select `yield* Office.Baku({ wsl_hip: true })` on x86-64 WSL2 with a supported Radeon Windows driver, `/dev/dxg`, `dpkg-deb` and `sha256sum`. Run `office sync` and `office up`. The setting defaults to false and is independent of `windows_blender` and its `hip_device` filter.

Office checks the pinned AMD downloads against SHA-256 hashes and unpacks ROCm 7.2.4 and librocdxg 1.2.2 under `.office/data/baku/`, without sudo or system packages. Before switching `~/.local/bin/ba` from the standard installer link to the launcher, it renders a small Cycles frame in a disposable session and requires a `HIP` result. `office check` checks the launcher and GPU discovery without rendering.

The launcher makes the libraries and GPU settings available to `ba` and its children, including outside the office. Start a fresh session after enabling it. For a Cycles scene use `ba --session shot render.frame --device GPU --path "$PWD/frame.png"` and check the result's `device` is `HIP`. Baku respects scenes set to CPU. This setup does not accelerate EEVEE.

After `ba update`, run `office up` again to verify the new version and refresh the skills. To restore the upstream link, set `wsl_hip: false` and run `office sync` and `office up` before removing the package or moving the office. The runtime stays on disk.

## Render on an AMD GPU from WSL

Set `windows_blender: true` for a managed portable Windows install. `hip_device` matches part of the GPU name, ignoring case. Omit it to enable all HIP devices.

```ts
yield* Office.Baku({
  windows_blender: true,
  hip_device: "9070 XT",
});
```

Run `office sync` and `office up`. On the first run, Office reads the Blender major and minor version bundled with Baku, finds the newest stable Windows x64 patch in that series at [download.blender.org](https://download.blender.org/release/), and checks the ZIP against Blender's published SHA-256 before unpacking it. The versioned folders live under `%LOCALAPPDATA%\Programs\Office\<office-name>\Baku`. The task uses the link at `.office/data/baku/blender.exe`, switched only after Windows Blender finds the requested HIP device.

- `office up` reuses a compatible installation and verifies HIP. If Baku moves to a new Blender series, Office installs a matching version.
- `office up --upgrade` also checks for a newer compatible patch. A failed download or HIP probe leaves the previous link in place. Older version folders stay on disk.
- To supply your own Blender instead, set `windows_blender` to its WSL path, for example `"/mnt/c/Program Files/Blender Foundation/Blender 5.3/blender.exe"`. Office skips installation and updates in this mode. `false` (the default) disables Windows rendering.

Managed installs use WSL's `/usr/bin/python3`, Windows PowerShell and Windows `tar.exe`. The `baku` skill explains the render task when enabled. Author in Baku, pack external assets or use Blender-relative paths, and save a `.blend` before rendering. Windows Blender reads the saved scene, not unsaved changes in Baku's session.

```sh
mise run baku:render "$PWD/shot.blend" "$PWD/still.png" 12
mise run baku:render "$PWD/shot.blend" "$PWD/frames" 1 48
```

Omit the frame number for the saved frame. A range includes both ends and writes `frame-0001.png`, `frame-0002.png`, etc., replacing existing frames with the same names. To make a video from the example at 24 fps:

```sh
ffmpeg -framerate 24 -start_number 1 -i frames/frame-%04d.png -frames:v 48 -c:v libx264 -pix_fmt yuv420p shot.mp4
```

The task needs WSL Windows interop, `wslpath`, `jq` and Windows AMD drivers with HIP support. It starts Windows Blender in the background with factory preferences and file auto-execution disabled, selects Cycles GPU rendering for that process and prints the selected HIP devices. A missing device fails the task. The source file and Windows Blender preferences are not saved by the task.
