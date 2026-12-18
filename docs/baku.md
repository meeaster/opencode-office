# Baku on Linux and WSL

Enable the Home Manager module in `office.nix`:

```nix
office.baku.enable = true;
```

The generation supplies Linux Blender through `ba` and the `baku` and
`style-pack` skills. Review the [binary and asset pins](nix/windows.md),
[admit the profile](nix/acquisition.md) and follow the
[build and activation guide](nix/README.md#start-with-no-agents).
Check `ba --version`, `office check` and a small CPU render.

## Optional AMD acceleration under WSL

1. Confirm the host driver and GPU support. Review the [ROCm evidence](nix/amd.md)
   for each dependency. Stop if any pin lacks admission.
2. Close old sessions with `ba session.shutdown`. Add `office.baku.wslHip = true;`
   and repeat admission and build. Activation must pass a Cycles render before
   replacing the profile. The ROCm environment is scoped to `ba`.
3. From the collection checkout, repeat the isolated render with
   `bash nix/modules/baku/probe.sh "$(command -v ba)"`. Success requires a
   nonempty PNG and a HIP result.

To return to CPU operation, close old sessions, set `wslHip = false`, rebuild
and activate the reviewed profile. Verify a CPU render. The retired Windows
Blender and device-selection settings have no native equivalents.
