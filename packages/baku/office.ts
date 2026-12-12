import { Effect, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { mise } from "@office/core/mise-integration/handles";
import { opencode } from "@office/core/opencode/handles";
import { Package, PackageError } from "@office/core/sdk";
import { tools } from "@office/core/tools/handles";
import { settingsSchema } from "./settings.ts";

const windowsBlender = Effect.fn("baku.windowsBlender")(function* (dir: string, name: string, device: string, upgrade: boolean) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const script = ".office/packages/baku/scripts/windows.py";
  const child = yield* spawner.spawn(ChildProcess.make("/usr/bin/python3", ["-I", script, name, device, upgrade ? "upgrade" : "install"], {
    cwd: dir, detached: false, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  }));
  const [stdout, stderr, code] = yield* Effect.all([
    Stream.mkString(Stream.decodeText(child.stdout)),
    Stream.mkString(Stream.decodeText(child.stderr)),
    child.exitCode,
  ], { concurrency: "unbounded" });
  if (code !== 0) {
    return yield* new PackageError({ message: stderr.trim() || `Windows Blender installer exited ${code}` });
  }
  return [stdout.trim()];
});

export default Package.define({
  settings: settingsSchema,
  setup: ctx => Effect.gen(function* () {
    if (ctx.settings.windows_blender) {
      yield* mise.tasks.add(ctx, { name: "render", description: "Render a Baku scene on Windows with Cycles HIP", script: "scripts/render.sh" });
    }
    yield* tools.require(ctx, { name: "bun", minimum: "1.4.4", bin: "bun" });
    if (process.platform === "linux") {
      yield* tools.require(ctx, { name: "conda:zstd", minimum: "1.5.5", bin: "zstd" });
    }
    yield* mise.installs.add(ctx, {
      name: "install",
      description: "Baku (headless Blender)",
      destination: "~/.local/bin/ba",
      ready: "~/.local/bin/ba",
      executable: true,
      script: "scripts/install.ts",
    });
    yield* opencode.plugins.add(ctx, { directory: "plugin" });
  }),
  up: ({ office, settings, upgrade }) => settings.windows_blender === true
    ? Effect.scoped(windowsBlender(office.dir, office.name, settings.hip_device, upgrade === true))
    : Effect.void,
});
