import * as BunServices from "@effect/platform-bun/BunServices";
import { ConfigProvider, Effect, Exit, Layer, Option } from "effect";
import type * as HttpClient from "effect/http/HttpClient";

import { httpClient } from "../../src/lib/http.ts";

/** What the CLI provides every command: the platform services and its HTTP client. */
type CliServices = BunServices.BunServices | HttpClient.HttpClient;

// The default ConfigProvider copies process.env once per process; tests change it between runs.
const withServices = <A, E>(effect: Effect.Effect<A, E, CliServices>) =>
  effect.pipe(Effect.provide(Layer.merge(BunServices.layer, httpClient)), Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv()));

/** Runs `effect` with the services the CLI provides, reading the environment as it is now. */
export function run<A, E>(effect: Effect.Effect<A, E, CliServices>): Promise<A> {
  return Effect.runPromise(withServices(effect));
}

/** Runs `effect` like `run`, for asserting its failure. */
export function runExit<A, E>(effect: Effect.Effect<A, E, CliServices>): Promise<Exit.Exit<A, E>> {
  return Effect.runPromiseExit(withServices(effect));
}

/** The typed failure `effect` ends with, run like `run`; throws when it succeeds or dies. */
export async function failureOf<A, E>(effect: Effect.Effect<A, E, CliServices>): Promise<E> {
  const exit = await runExit(effect);
  const error = Exit.findErrorOption(exit);

  if (Option.isNone(error)) throw new Error(Exit.isSuccess(exit) ? "the effect succeeded" : "the effect died", { cause: exit });

  return error.value;
}
