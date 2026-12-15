import { join } from "node:path";
import { Console, Effect, FileSystem, Option } from "effect";
import { shutdownCompose } from "../../features/recovery/compose.ts";
import { readCompose, readTimers } from "../../features/recovery/native.ts";
import { application, problem } from "../../launcher/records.ts";
import { removeRecordedUnits, removeTimers, stopServer } from "./units.ts";
import { runProject } from "../../launcher/worker.ts";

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
