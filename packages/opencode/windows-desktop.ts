import { join } from "node:path";
import { Effect, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { PackageError } from "@office/core/sdk";
import type { Problem } from "@office/core/sdk";

const lastLine = (text: string) => text.split(/[\r\n]+/).map(line => line.trim()).filter(line => line !== "").at(-1);

/** Runs the delivered script with `command` and returns the last line it printed; a failure is the script's own line. */
const script = Effect.fn("opencode.windowsDesktop")(function* (dir: string, command: "version" | "install") {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const file = join(dir, ".office/packages/opencode/scripts/windows-desktop.sh");

  return yield* Effect.scoped(Effect.gen(function* () {
    const child = yield* spawner.spawn(ChildProcess.make("/bin/bash", [file, command], { detached: false, stdin: "ignore", stdout: "pipe", stderr: "pipe" }));
    const [stdout, stderr, code] = yield* Effect.all([
      Stream.mkString(Stream.decodeText(child.stdout)),
      Stream.mkString(Stream.decodeText(child.stderr)),
      child.exitCode,
    ], { concurrency: "unbounded" });

    if (code !== 0) {
      return yield* new PackageError({ message: lastLine(stderr) ?? lastLine(stdout) ?? `windows-desktop.sh ${command} exited ${code}` });
    }

    return lastLine(stdout);
  })).pipe(Effect.catchTag("PlatformError", error => Effect.fail(new PackageError({ message: error.message }))));
});

/** What `office up` does for `windows_desktop`: installs the app when Windows doesn't list it, and says so. */
export const installWindowsDesktop = Effect.fn("opencode.installWindowsDesktop")(function* (dir: string) {
  if ((yield* script(dir, "version")) !== undefined) {
    return [];
  }

  return [(yield* script(dir, "install")) ?? "installed OpenCode's desktop app on Windows"];
});

/** What `office check` says for `windows_desktop`: a warning while the app is missing or Windows can't be asked. */
export const windowsDesktopProblems = (dir: string) => script(dir, "version").pipe(
  Effect.map((version): Array<Problem> => version === undefined ? [{ level: "warning", message: "OpenCode's desktop app isn't installed for this Windows user; office up installs it" }] : []),
  Effect.catchTag("PackageError", error => Effect.succeed<Array<Problem>>([{ level: "warning", message: error.message }])),
);