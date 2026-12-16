import { Effect, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { mise } from "@office/core/mise-integration/handles";
import { opencode } from "@office/core/opencode/handles";
import { Package, PackageError } from "@office/core/sdk";
import { tools } from "@office/core/tools/handles";
import { settingsSchema } from "./settings.ts";

const run = Effect.fn("baku.run")(function* (dir: string, command: string, args: Array<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(ChildProcess.make(command, args, {
    cwd: dir, detached: false, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  }));
  const [stdout, stderr, code] = yield* Effect.all([
    Stream.mkString(Stream.decodeText(child.stdout)),
    Stream.mkString(Stream.decodeText(child.stderr)),
    child.exitCode,
  ], { concurrency: "unbounded" });
  if (code !== 0) {
    return yield* new PackageError({ message: stderr.trim() || `${command} exited ${code}` });
  }
  return stdout.trim();
});

const bakuSkills = (dir: string, action: "install" | "check") =>
  Effect.scoped(run(dir, "/bin/bash", [".office/packages/baku/scripts/skills.sh", action]));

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
  up: ({ office, settings, upgrade }) => Effect.gen(function* () {
    const skills = yield* bakuSkills(office.dir, "install");
    if (settings.windows_blender !== true) {
      return [skills];
    }
    const blender = yield* Effect.scoped(run(office.dir, "/usr/bin/python3", [
      "-I", ".office/packages/baku/scripts/windows.py", office.name, settings.hip_device, upgrade ? "upgrade" : "install",
    ]));
    return [skills, blender];
  }),
  check: ({ office }) => bakuSkills(office.dir, "check").pipe(
    Effect.map(message => [{ level: "passed" as const, message }]),
    Effect.catch(error => Effect.succeed([{ level: "failed" as const, message: error.message }])),
  ),
});
