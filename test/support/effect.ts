import * as BunServices from "@effect/platform-bun/BunServices";
import { Effect, Exit, Option } from "effect";

/** Runs `effect` with the platform services the CLI provides. */
export function run<A, E>(effect: Effect.Effect<A, E, BunServices.BunServices>): Promise<A> {
  return Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));
}

/** Runs `effect` like `run`, for asserting its failure. */
export function runExit<A, E>(effect: Effect.Effect<A, E, BunServices.BunServices>): Promise<Exit.Exit<A, E>> {
  return Effect.runPromiseExit(effect.pipe(Effect.provide(BunServices.layer)));
}

/** The typed failure `effect` ends with, run like `run`; throws when it succeeds or dies. */
export async function failureOf<A, E>(effect: Effect.Effect<A, E, BunServices.BunServices>): Promise<E> {
  const exit = await runExit(effect);
  const error = Exit.findErrorOption(exit);

  if (Option.isNone(error)) throw new Error(Exit.isSuccess(exit) ? "the effect succeeded" : "the effect died", { cause: exit });

  return error.value;
}
