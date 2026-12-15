import { Effect, Result } from "effect";
import { listSpawned, planSweep } from "../compose/package-spawns.ts";
import { runCommand } from "../tools/process.ts";
import { readEnvFile } from "../../office.ts";
import { forgetPrivate, problem } from "../../launcher/records.ts";
import { verifyCompose } from "./native.ts";
import type { Compose } from "./native.ts";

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
    OFFICE_NAME: name, OFFICE_DIR: dir, OFFICE_STATE: state,
    OFFICE_OPENCODE_URL: record.url,
  };
  const argv = ["docker", "compose", "-p", project, "--project-directory", dir, ...files.flatMap(file => ["-f", file.path]), "down"];
  const result = yield* runCommand(argv, { env, cwd: "/" });
  if (result.status !== 0) {
    return yield* problem(`docker compose down failed for ${project} (exit ${result.status}); retained shutdown record`);
  }
});

export const shutdownCompose = Effect.fn("recovery.shutdownCompose")(function* (record: Compose) {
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
