import { join } from "node:path";
import { Console, Effect, FileSystem, Option, Result } from "effect";
import { listSpawned, planSweep } from "../../features/compose/package-spawns.ts";
import { runCommand } from "../../features/tools/process.ts";
import { readEnvFile } from "../../office.ts";
import { regularText } from "../../project/policy.ts";
import { readCompose, readTimers, verifyCompose } from "../../features/recovery/native.ts";
import type { Compose } from "../../features/recovery/native.ts";
import { application, filesystemError, forgetPrivate, problem } from "../../launcher/records.ts";
import { removeRecordedUnits, removeTimers, stopServer } from "./units.ts";
import { runProject } from "../../launcher/worker.ts";

const stopCompose = Effect.fnUntraced(function* (record: Compose) {
  yield* verifyCompose(record);
  const { dir, name, state, project, files } = record;
  const settings: Record<string, string> = {};
  for (const input of record.inputs) {
    if (input.path.endsWith("/settings.env")) {
      for (const [key, value] of Object.entries(yield* readEnvFile(input.path))) {
        settings[key] = value.slice(1, -1);
      }
    }
  }
  const env = {
    ...process.env, ...settings, COMPOSE_PROFILES: "", COMPOSE_DISABLE_ENV_FILE: "1",
    OFFICE_NAME: name, OFFICE_DIR: dir, OFFICE_STATE: state, OFFICE_EXECUTOR_IMAGE: record.image,
    OFFICE_OPENCODE_URL: record.url, EXECUTOR_PORT: record.port,
  };
  const argv = ["docker", "compose", "-p", project, ...files.flatMap(file => ["-f", file.path]), "down"];
  const result = yield* runCommand(argv, { env, cwd: "/" });
  if (result.status !== 0) {
    return yield* problem(`docker compose down failed for ${project} (exit ${result.status}); retained shutdown record`);
  }
  const address = join(dir, ".opencode/office-executor.url");
  const text = yield* regularText(address);
  if (text !== undefined && text.trim() === `http://localhost:${record.port ?? "41440"}`) {
    yield* (yield* FileSystem.FileSystem).remove(address);
  }
}, Effect.catchTag("PlatformError", filesystemError));

const shutdownCompose = Effect.fnUntraced(function* (record: Compose) {
  const labels = [...record.labels];
  const { found, errors } = yield* listSpawned(labels);
  const { containers, networks } = planSweep(labels, found);
  const remove = Effect.fnUntraced(function* (names: Array<string>, args: Array<string>) {
    for (const name of names) {
      const result = yield* runCommand(["docker", ...args, "--", name]);
      if (result.status !== 0) {
        errors.push(`could not remove ${name}`);
      }
    }
  });
  yield* remove(containers, ["rm", "--force"]);
  const stopped = yield* Effect.result(stopCompose(record));
  yield* remove(networks, ["network", "rm"]);
  if (Result.isFailure(stopped)) {
    errors.push(stopped.failure.message);
  }
  if (errors.length) {
    return yield* problem(errors.join("; "));
  }
  yield* forgetPrivate(record.dir, "compose");
});

export const down = Effect.fn("launcher.down")(function* (dir: string) {
  const failures: Array<string> = [];
  const attempt = <A, R>(label: string, effect: Effect.Effect<A, { message: string }, R>) =>
    effect.pipe(Effect.catch(error => Effect.sync(() => {
      failures.push(`${label}: ${error.message}`);
    })));

  const status = yield* attempt("package shutdown", runProject(dir, ["applied", "down"]));
  if (typeof status === "number" && status !== 0) {
    failures.push(`package down hooks failed or skipped (exit ${status}); restore the synced installation and retry office down`);
  }
  const compose = yield* attempt("Compose record", readCompose(dir));
  const timers = yield* attempt("timer record", readTimers(dir));
  const synced = yield* Effect.option(application(dir, false));
  const office = compose || timers || Option.getOrUndefined(synced);
  if (timers) {
    yield* attempt("timers", removeTimers(dir));
  }
  if (office) {
    const fs = yield* FileSystem.FileSystem;
    yield* attempt("package units", removeRecordedUnits(office));
    yield* attempt("server intent", fs.remove(join(office.state, "managed-opencode.wanted"), { force: true }));
  } else {
    failures.push("no recorded office identity for native service cleanup");
  }
  yield* attempt("managed server", stopServer(dir));
  if (compose) {
    yield* attempt("Compose", shutdownCompose(compose));
  }
  if (failures.length) {
    return yield* problem(failures.join("\n"));
  }
  yield* Console.log("Stopped recorded office services");
});
