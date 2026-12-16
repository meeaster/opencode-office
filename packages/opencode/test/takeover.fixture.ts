import { BunServices } from "@effect/platform-bun";
import { Effect, FileSystem } from "effect";
import { takeover } from "../takeover.ts";

// The fixture child inherits the test runner's cgroup, which may itself be a managed server.
await Effect.runPromise(takeover.pipe(
  Effect.updateService(FileSystem.FileSystem, fs => ({
    ...fs, readFileString: path => path === `/proc/${process.env.FIXTURE_INCUMBENT}/cgroup`
      ? Effect.succeed("0::/user.slice/session-1.scope") : fs.readFileString(path),
  })),
  Effect.provide(BunServices.layer),
));
