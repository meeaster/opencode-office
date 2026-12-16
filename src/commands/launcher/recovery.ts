import { Console, Effect } from "effect";
import { shutdownCompose } from "../../features/recovery/compose.ts";
import { readCompose } from "../../features/recovery/native.ts";
import { problem } from "../../launcher/records.ts";
import { runProject } from "../../launcher/worker.ts";

/**
 * `office down`: the packages' down hooks in the installed CLI, then the office's Compose project,
 * which the launcher stops from its own record whatever happened to the hooks.
 */
export const down = Effect.fn("launcher.down")(function* (dir: string) {
  const failures: Array<string> = [];
  const attempt = <A, R>(label: string, effect: Effect.Effect<A, { message: string }, R>) =>
    effect.pipe(Effect.catch(error => Effect.sync(() => {
      failures.push(`${label}: ${error.message}`);
    })));

  const status = yield* attempt("package shutdown", runProject(dir, ["applied", "down"]));
  if (typeof status === "number" && status !== 0) {
    failures.push(`package down hooks failed or skipped (exit ${status}); restore the synced installation with office sync and office up, then run office down again`);
  }
  const compose = yield* attempt("Compose record", readCompose(dir));
  if (compose) {
    yield* attempt("Compose", shutdownCompose(compose));
  }
  if (failures.length) {
    return yield* problem(failures.join("\n"));
  }
  yield* Console.log("Stopped recorded office services");
});
