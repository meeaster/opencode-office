import { Effect, FileSystem, Option, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { join } from "node:path";
import { cron } from "@office/cron";
import { mise } from "@office/mise-integration";
import { Package, PackageError } from "@office/sdk";
import type { Problem } from "@office/sdk";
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

const launcherFolder = "{{ config_root }}/.office/packages/claude/bin";
const formerFolder = "{{ config_root }}/.office/claude/bin";

// mise's `_.path` is one folder or a list; an entry that isn't text adds nothing here.
const MisePath = Schema.Struct({
  env: Schema.Struct({ _: Schema.Struct({ path: Schema.Union([Schema.String, Schema.Array(Schema.Unknown)]) }) }),
});

/** The folders the office's mise.toml adds to `PATH` in its `[env]`, `{{config_root}}` written as above; none when it can't be read. */
const miseFolders = Effect.fn("claude.miseFolders")(function* (dir: string) {
  const text = yield* FileSystem.FileSystem.use(fs => fs.readFileString(join(dir, "mise.toml"))).pipe(Effect.orElseSucceed(() => ""));
  const document = yield* Effect.try(() => Bun.TOML.parse(text)).pipe(Effect.orElseSucceed(() => undefined));
  const path = Option.match(Schema.decodeUnknownOption(MisePath)(document), { onNone: (): Array<unknown> => [], onSome: ({ env }) => [env._.path].flat() });
  const folders = path.filter(item => typeof item === "string");

  return folders.map(folder => folder.replaceAll(/\{\{\s*config_root\s*\}\}/g, "{{ config_root }}").replaceAll(dir, "{{ config_root }}"));
});

/**
 * Whether a terminal here runs the package's launcher. Only the owner's mise.toml puts it on `PATH`,
 * so it reaches the shells that activate the office's mise project and not the OpenCode server;
 * a warning, since an office can want the install and updates alone.
 */
const launcherPath = Effect.fn("claude.launcherPath")(function* (dir: string) {
  const folders = yield* miseFolders(dir);
  const problems: Array<Problem> = [];

  if (folders.includes(formerFolder)) {
    problems.push({ level: "warning", message: `mise.toml's _.path names ${formerFolder}, which office no longer writes; remove it, and the .office/claude/ folder` });
  }

  if (!folders.includes(launcherFolder)) {
    problems.push({ level: "warning", message: `claude in a terminal here runs without the office's settings and session hooks; to run the package's launcher, add to the [env] of the office's mise.toml: _.path = ["${launcherFolder}"]` });
  }

  return problems;
});

export default Package.define({
  setup: ctx => Effect.gen(function* () {
    yield* tools.require(ctx, { name: "bun", minimum: "1.4.4", bin: "bun" });
    yield* mise.installs.add(ctx, { name: "install", destination: "~/.local/bin/claude", ready: "~/.local/bin/claude", executable: true, script: "scripts/install.ts", description: "Claude Code" });
    yield* cron.jobs.add(ctx, { name: "update", schedule: "30 7 * * *", script: "scripts/update.sh", when: "managed-host" });
  }),
  // Claude Code's own background updater; the update job above replaces it where office manages the server.
  host: { env: { DISABLE_AUTOUPDATER: { value: "1", when: "managed-host" } } },
  check: ({ office }) => Effect.map(Effect.all([launcherCheck(office.dir), launcherPath(office.dir)]), problems => problems.flat()),
});
