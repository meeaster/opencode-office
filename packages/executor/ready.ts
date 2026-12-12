import { Effect, Schedule } from "effect";
import type { Duration } from "effect";
import type { ExecutorAccess } from "@office/core/sdk";

/**
 * Waits for Executor while it starts, as after `office up` replaced Executor's container: an unreachable
 * Executor, a slow answer or a server error is tried again, up to `attempts` times `pause` apart;
 * any other answer, such as a refused token, fails at once.
 */
export const ready = Effect.fn("executor.ready")(function* (executor: ExecutorAccess, { attempts = 60, pause = "2 seconds" }: { attempts?: number; pause?: Duration.Input } = {}) {
  yield* executor.request("GET", "/api/context", undefined, { timeout: 5000 }).pipe(Effect.retry({
    schedule: Schedule.spaced(pause),
    times: attempts - 1,
    while: error => error.status === undefined || error.status >= 500,
  }));
});
