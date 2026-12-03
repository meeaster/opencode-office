import type { BunServices } from "@effect/platform-bun";
import { expect } from "bun:test";
import { ConfigProvider, Console, Effect, Exit, Option } from "effect";
import type { HttpClient } from "effect/http";
import { TestClock } from "effect/testing";

import { OfficeError } from "../../src/office-error.ts";
import type { UserSystemd } from "../../src/features/systemd/user-systemd.ts";
import type { GitHubReleases } from "../../src/features/tools/github-releases.ts";
import type { Mise } from "../../src/features/tools/mise/mise.ts";
import { cliLayer } from "../../src/lib/services.ts";

/** What the CLI provides every command (`cliLayer`). */
type CliServices = BunServices.BunServices | HttpClient.HttpClient | GitHubReleases | UserSystemd | Mise;

// The default ConfigProvider copies process.env once per process; tests change it between runs.
const withServices = <A, E>(effect: Effect.Effect<A, E, CliServices>) =>
  effect.pipe(Effect.provide(cliLayer), Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv()));

const ignore = () => {};

/** A Console whose `log` is `log`, and whose other methods do nothing. */
function onlyLog(log: (...parts: ReadonlyArray<unknown>) => void): Console.Console {
  return { assert: ignore, clear: ignore, count: ignore, countReset: ignore, debug: ignore, dir: ignore, dirxml: ignore, error: ignore, group: ignore, groupCollapsed: ignore, groupEnd: ignore, info: ignore, log, table: ignore, time: ignore, timeEnd: ignore, timeLog: ignore, trace: ignore, warn: ignore };
}

/** `effect` with a Console that keeps each line it logs in `lines`, its parts joined by spaces, and drops all else. */
export function capturingLog<A, E, R>(effect: Effect.Effect<A, E, R>, lines: Array<string>): Effect.Effect<A, E, R> {
  return Effect.provideService(effect, Console.Console, onlyLog((...parts) => {
    lines.push(parts.map(String).join(" "));
  }));
}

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

  if (Option.isNone(error)) {
    throw new Error(Exit.isSuccess(exit) ? "the effect succeeded" : "the effect died", { cause: exit });
  }

  return error.value;
}

/** Runs `effect` on a test clock that reads `time` (milliseconds since the epoch) until a test moves it. */
export function atTime<A, E, R>(time: number, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  return TestClock.setTime(time).pipe(Effect.andThen(effect), Effect.provide(TestClock.layer()));
}

/** Asserts `error` is an OfficeError whose message contains `text`. */
export function expectOfficeError(error: unknown, text: string): void {
  expect(error).toBeInstanceOf(OfficeError);
  expect(error).toHaveProperty("message", expect.stringContaining(text));
}
