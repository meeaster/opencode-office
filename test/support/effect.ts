import * as BunServices from "@effect/platform-bun/BunServices";
import { Effect, type Exit } from "effect";

/** Runs `effect` with the platform services the CLI provides. */
export function run<A, E>(effect: Effect.Effect<A, E, BunServices.BunServices>): Promise<A> {
  return Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));
}

/** Runs `effect` like `run`, for asserting its failure. */
export function runExit<A, E>(effect: Effect.Effect<A, E, BunServices.BunServices>): Promise<Exit.Exit<A, E>> {
  return Effect.runPromiseExit(effect.pipe(Effect.provide(BunServices.layer)));
}
