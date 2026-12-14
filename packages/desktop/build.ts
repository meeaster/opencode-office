import { Effect, FileSystem, Path, Stream } from "effect";
import { ChildProcess } from "effect/process";
import { PackageError } from "@office/core/sdk";
import type { DownInputs, Lifecycle, PackageServices } from "@office/core/sdk";
import { powershell, target, windowsCommand } from "./build-windows.ts";
import { workspace } from "./build-workspace.ts";
import { desktop } from "./handles.ts";
import type { Settings } from "./settings.ts";
import { machinePath, toolchain } from "./toolchain.ts";

type Inputs = Lifecycle<typeof Settings.Type>;
type Installation = Pick<DownInputs<typeof Settings.Type>, "office" | "machineData" | "settings">;
type Action = Effect.Effect<void, Error, PackageServices>;
const revision = "5f247285e0524a0dce00b1ab65682428e6e19eb3";

const text = <E>(stream: Stream.Stream<Uint8Array, E>) => Stream.mkString(Stream.decodeText(stream));

const run = Effect.fnUntraced(function* (program: string, args: ReadonlyArray<string>, cwd: string, env: Record<string, string> = {}) {
  const child = yield* ChildProcess.make(program, args, { cwd, env, extendEnv: true, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [output, stderr, status] = yield* Effect.all([text(child.stdout), text(child.stderr), child.exitCode], { concurrency: "unbounded" });
  if (status !== 0) {
    return yield* new PackageError({ message: `${program} exited ${status}: ${(stderr.trim() || output.trim()).slice(-2000)}` });
  }

  return output.trimEnd();
}, Effect.scoped);

const rune = Effect.fnUntraced(function* ({ machineData, settings }: Inputs) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const link = path.join(machineData, "rune");
  const source = settings.runeSource ?? path.join(machineData, `rune-${revision}`);

  if (!settings.runeSource && !(yield* fs.exists(source))) {
    const stage = yield* fs.makeTempDirectoryScoped({ directory: machineData, prefix: "fetch-" });
    const checkout = path.join(stage, "rune");
    yield* run("git", ["init", checkout], stage);
    yield* run("git", ["fetch", "--depth=1", "https://github.com/anomalyco/rune", revision], checkout, { GIT_TERMINAL_PROMPT: "0" });
    yield* run("git", ["checkout", "--detach", revision], checkout);
    yield* fs.rename(checkout, source);
  }

  yield* fs.access(path.join(source, "crates/rune/Cargo.toml"));
  const current = yield* fs.readLink(link).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)));
  if (current !== source) {
    if (current !== undefined) {
      yield* fs.remove(link);
    }
    yield* fs.symlink(source, link);
  }
}, Effect.scoped);

const windows = Effect.fnUntraced(function* ({ office, machineData }: Installation, action: "install" | "open" | "uninstall") {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const receipt = path.join(machineData, "windows-exe.txt");
  const data = yield* run("wslpath", ["-w", machineData], office.dir);
  const script = windowsCommand(office, action, data);
  const exe = yield* run(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], office.dir);

  if (action === "install") {
    yield* fs.writeFileString(receipt, `${exe}\n`);
  } else if (action === "uninstall") {
    yield* fs.remove(receipt, { force: true });
  }
});

export const build: (inputs: Inputs, searchPath?: string) => Action = Effect.fn("desktop.build")(function* (inputs: Inputs, searchPath: string = machinePath()) {
  const path = yield* Path.Path;
  const { office, machineData, entries } = inputs;
  const PATH = yield* toolchain(office.dir, searchPath);
  yield* rune(inputs);
  const app = yield* workspace(path.join(office.dir, ".office/packages/desktop/app"), machineData, entries(desktop.pages));
  yield* run("rustup", ["target", "add", target], app, { PATH });

  // Only the GUI executable needs a larger stack for Rune's debug build.
  yield* run("cargo", ["xwin", "rustc", "--target", target, "-j8", "--bin", "office-desktop", "--", "-C", "link-arg=/STACK:16777216"], app, {
    CARGO_TARGET_DIR: path.join(machineData, "target"),
    PATH,
  });
  yield* windows(inputs, "install");
});

export const open = (inputs: Inputs): Action => windows(inputs, "open");
export const uninstall = (inputs: Installation): Action => windows(inputs, "uninstall");
