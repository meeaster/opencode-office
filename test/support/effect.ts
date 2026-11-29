import * as BunServices from "@effect/platform-bun/BunServices";
import { ConfigProvider, Effect, Exit, Option } from "effect";

// The default ConfigProvider copies process.env once per process; tests change it between runs.
const withServices = <A, E>(effect: Effect.Effect<A, E, BunServices.BunServices>) =>
  effect.pipe(Effect.provide(BunServices.layer), Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv()));

/** Runs `effect` with the platform services the CLI provides, reading the environment as it is now. */
export function run<A, E>(effect: Effect.Effect<A, E, BunServices.BunServices>): Promise<A> {
  return Effect.runPromise(withServices(effect));
}

/** Runs `effect` like `run`, for asserting its failure. */
export function runExit<A, E>(effect: Effect.Effect<A, E, BunServices.BunServices>): Promise<Exit.Exit<A, E>> {
  return Effect.runPromiseExit(withServices(effect));
}

/** The typed failure `effect` ends with, run like `run`; throws when it succeeds or dies. */
export async function failureOf<A, E>(effect: Effect.Effect<A, E, BunServices.BunServices>): Promise<E> {
  const exit = await runExit(effect);
  const error = Exit.findErrorOption(exit);

  if (Option.isNone(error)) throw new Error(Exit.isSuccess(exit) ? "the effect succeeded" : "the effect died", { cause: exit });

  return error.value;
}
