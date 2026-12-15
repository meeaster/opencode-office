import { join } from "node:path";
import type { LifecycleProject } from "../e2e/lifecycle-project.fixture.ts";

// Load the applied dispatcher and its Effect peer from the fixture's installation.
export function appliedInUnit(f: LifecycleProject, unit: string, ...words: Array<string>) {
  const file = "applied-in-unit.ts";
  f.write(file, `// Run an applied command inside a simulated cgroup without touching the host's user manager.
import { Console, Effect, FileSystem } from "effect";
import { spyOn } from "bun:test";
import * as tool from "./node_modules/@office/core/src/tool.ts";
import { cliLayer } from "./node_modules/@office/core/src/lib/services.ts";
import { runApplied } from "./node_modules/@office/core/src/typed-publication/dispatch.ts";

const [launcher, dir, unit, ...words] = process.argv.slice(2);
// Render the same launch profile as the compiled worker that verified this unit.
spyOn(tool, "officeCommand").mockReturnValue(launcher);
await Effect.runPromise(Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  yield* runApplied(dir, ["applied", "command", ...words]).pipe(Effect.provideService(FileSystem.FileSystem, {
    ...fs,
    readFileString: (path, encoding) => path === "/proc/self/cgroup"
      ? Effect.succeed("0::/user.slice/" + unit + "/child\\n")
      : fs.readFileString(path, encoding),
  }));
}).pipe(Effect.scoped, Effect.catch(error => Console.error(error.message).pipe(Effect.tap(() => Effect.sync(() => { process.exitCode = 1; })))), Effect.provide(cliLayer)));
`);
  return Bun.spawnSync([process.execPath, "--no-install", join(f.dir, file), f.exe, f.dir, unit, ...words], { cwd: f.dir, env: f.env });
}
