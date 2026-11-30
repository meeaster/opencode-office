import { Config, Effect } from "effect";

/** The port the office's Executor publishes on loopback: EXECUTOR_PORT, 41440 when it is unset or empty. */
export const executorPort = Config.String("EXECUTOR_PORT").pipe(Config.withDefault("41440"), Effect.orDie);
