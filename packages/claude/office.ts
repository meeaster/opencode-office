import { Effect, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { join } from "node:path";
import { cron } from "@office/cron";
import { mise } from "@office/mise-integration";
import { Package, PackageError } from "@office/sdk";
import { tools } from "@office/tools";

const text = <E>(stream: Stream.Stream<Uint8Array, E>) => Stream.mkString(Stream.decodeText(stream));

/**
 * What `office check` misses and the update needs: a launcher that is there but isn't the native
 * one. `scripts/launcher.sh` holds the rule the update job runs too; its status 2 is no launcher at
 * all, which the install's readiness line already reports.
 */
const launcherCheck = Effect.fn("claude.launcherCheck")(function* (dir: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const script = join(dir, ".office/packages/claude/scripts/launcher.sh");

  return yield* Effect.scoped(Effect.gen(function* () {
    const child = yield* spawner.spawn(ChildProcess.make("/bin/sh", [script], { detached: false, stdin: "ignore", stdout: "pipe", stderr: "pipe" }));
    const [, stderr, status] = yield* Effect.all([text(child.stdout), text(child.stderr), child.exitCode], { concurrency: "unbounded" });

    return status === 0 || status === 2 ? [] : [{ level: "failed" as const, message: stderr.trim() || `launcher.sh exited ${status}` }];
  })).pipe(Effect.catchTag("PlatformError", error => Effect.fail(new PackageError({ message: error.message }))));
});

export default Package.define({
  setup: ctx => Effect.gen(function* () {
    yield* tools.require(ctx, { name: "bun", minimum: "1.4.4", bin: "bun" });
    yield* mise.installs.add(ctx, { name: "install", destination: "~/.local/bin/claude", ready: "~/.local/bin/claude", executable: true, script: "scripts/install.ts", description: "Claude Code" });
    yield* cron.jobs.add(ctx, { name: "update", schedule: "30 7 * * *", script: "scripts/update.sh", when: "managed-host" });
  }),
  // Claude Code's own background updater; the update job above replaces it where office manages the server.
  host: { env: { DISABLE_AUTOUPDATER: { value: "1", when: "managed-host" } } },
  check: ({ office }) => launcherCheck(office.dir),
});
